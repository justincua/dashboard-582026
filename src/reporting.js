import fs from 'node:fs/promises';
import path from 'node:path';
import { pool, withTransaction } from './db.js';

const dataDir = process.env.DATA_DIR || '/data';
const includeRaw = String(process.env.DAILY_JSON_INCLUDE_RAW || 'true').toLowerCase() === 'true';

function n(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number : 0;
}

function maxDrawdown(snapshots) {
  let peak = -Infinity;
  let worst = 0;
  for (const row of snapshots) {
    const equity = n(row.equity);
    if (equity > peak) peak = equity;
    if (peak > 0) worst = Math.max(worst, ((peak - equity) / peak) * 100);
  }
  return worst;
}

async function utcBounds(client, date, timezone) {
  const { rows } = await client.query(`
    SELECT
      ($1::date::timestamp AT TIME ZONE $2) AS start_utc,
      (($1::date + 1)::timestamp AT TIME ZONE $2) AS end_utc
  `, [date, timezone]);
  return rows[0];
}

export async function generateDailyReport(terminalId, reportDate, options = {}) {
  return withTransaction(async (client) => {
    const terminalResult = await client.query('SELECT * FROM terminals WHERE terminal_id=$1', [terminalId]);
    if (!terminalResult.rowCount) throw new Error(`Không tìm thấy terminal ${terminalId}`);
    const terminal = terminalResult.rows[0];
    const timezone = options.timezone || terminal.timezone || process.env.APP_TIMEZONE || 'Asia/Taipei';
    const { start_utc, end_utc } = await utcBounds(client, reportDate, timezone);

    const snapshotsResult = await client.query(`
      SELECT captured_at,balance,equity,margin,free_margin,margin_level,floating_pnl,
             active_baskets,active_positions,drawdown_pct,raw
      FROM snapshots
      WHERE terminal_id=$1 AND captured_at >= $2 AND captured_at < $3
      ORDER BY captured_at ASC
    `, [terminalId, start_utc, end_utc]);

    const dealsResult = await client.query(`
      SELECT * FROM deals
      WHERE terminal_id=$1 AND deal_time >= $2 AND deal_time < $3
      ORDER BY deal_time ASC, deal_ticket ASC
    `, [terminalId, start_utc, end_utc]);

    const snapshots = snapshotsResult.rows;
    const deals = dealsResult.rows;
    const tradingDeals = deals.filter((d) => ['BUY', 'SELL'].includes(String(d.deal_type || '').toUpperCase()));
    const closingDeals = tradingDeals.filter((d) => ['OUT', 'INOUT', 'OUT_BY'].includes(String(d.entry_type || '').toUpperCase()));
    const cashDeals = deals.filter((d) => !['BUY', 'SELL'].includes(String(d.deal_type || '').toUpperCase()));

    const tradingProfit = tradingDeals.reduce((s, d) => s + n(d.profit), 0);
    const commission = tradingDeals.reduce((s, d) => s + n(d.commission), 0);
    const swap = tradingDeals.reduce((s, d) => s + n(d.swap), 0);
    const fee = tradingDeals.reduce((s, d) => s + n(d.fee), 0);
    const netProfit = tradingProfit + commission + swap + fee;
    const grossProfit = closingDeals.reduce((s, d) => s + Math.max(0, n(d.net_profit)), 0);
    const grossLoss = closingDeals.reduce((s, d) => s + Math.min(0, n(d.net_profit)), 0);
    const winners = closingDeals.filter((d) => n(d.net_profit) > 0).length;
    const losers = closingDeals.filter((d) => n(d.net_profit) < 0).length;
    const cashflow = cashDeals.reduce((s, d) => s + n(d.net_profit), 0);
    const first = snapshots[0] || null;
    const last = snapshots.at(-1) || null;
    const equities = snapshots.map((s) => n(s.equity));
    const basketIds = [...new Set(tradingDeals.map((d) => d.basket_id).filter(Boolean))];

    const summary = {
      terminal_id: terminalId,
      report_date: reportDate,
      timezone,
      currency: terminal.currency,
      start_utc,
      end_utc,
      start_balance: first ? n(first.balance) : null,
      end_balance: last ? n(last.balance) : null,
      start_equity: first ? n(first.equity) : null,
      end_equity: last ? n(last.equity) : null,
      max_equity: equities.length ? Math.max(...equities) : null,
      min_equity: equities.length ? Math.min(...equities) : null,
      max_drawdown_pct: maxDrawdown(snapshots),
      gross_profit: grossProfit,
      gross_loss: grossLoss,
      trading_profit: tradingProfit,
      commission,
      swap,
      fee,
      net_profit: netProfit,
      cashflow,
      closing_deals: closingDeals.length,
      winning_deals: winners,
      losing_deals: losers,
      win_rate: closingDeals.length ? (winners / closingDeals.length) * 100 : 0,
      baskets_traded: basketIds.length,
      snapshot_count: snapshots.length,
      generated_at: new Date().toISOString(),
    };

    const report = {
      schema_version: 1,
      application: process.env.APP_NAME || 'JustinCuaX XAUUSD',
      terminal: {
        terminal_id: terminal.terminal_id,
        account_login: terminal.account_login,
        account_name: terminal.account_name,
        broker: terminal.broker,
        server_name: terminal.server_name,
        currency: terminal.currency,
        leverage: terminal.leverage,
        symbol: terminal.symbol,
        magic: terminal.magic,
        ea_name: terminal.ea_name,
        ea_version: terminal.ea_version,
      },
      summary,
      deals,
      snapshots: snapshots.map((row) => includeRaw || options.includeRaw ? row : ({
        captured_at: row.captured_at,
        balance: row.balance,
        equity: row.equity,
        margin: row.margin,
        free_margin: row.free_margin,
        margin_level: row.margin_level,
        floating_pnl: row.floating_pnl,
        active_baskets: row.active_baskets,
        active_positions: row.active_positions,
        drawdown_pct: row.drawdown_pct,
      })),
    };

    const safeTerminal = terminalId.replace(/[^a-zA-Z0-9_.-]/g, '_');
    const [year, month] = reportDate.split('-');
    const dir = path.join(dataDir, 'daily', safeTerminal, year, month);
    await fs.mkdir(dir, { recursive: true });
    const finalPath = path.join(dir, `${reportDate}.json`);
    const tempPath = `${finalPath}.${process.pid}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(report, null, 2), 'utf8');
    await fs.rename(tempPath, finalPath);

    await client.query(`
      INSERT INTO daily_reports(
        terminal_id,report_date,timezone,start_balance,end_balance,start_equity,end_equity,
        max_equity,min_equity,max_drawdown_pct,gross_profit,gross_loss,trading_profit,
        commission,swap,fee,net_profit,cashflow,closing_deals,winning_deals,losing_deals,
        win_rate,baskets_traded,json_path,report,generated_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,now()
      )
      ON CONFLICT(terminal_id,report_date) DO UPDATE SET
        timezone=excluded.timezone,start_balance=excluded.start_balance,end_balance=excluded.end_balance,
        start_equity=excluded.start_equity,end_equity=excluded.end_equity,max_equity=excluded.max_equity,
        min_equity=excluded.min_equity,max_drawdown_pct=excluded.max_drawdown_pct,
        gross_profit=excluded.gross_profit,gross_loss=excluded.gross_loss,trading_profit=excluded.trading_profit,
        commission=excluded.commission,swap=excluded.swap,fee=excluded.fee,net_profit=excluded.net_profit,
        cashflow=excluded.cashflow,closing_deals=excluded.closing_deals,winning_deals=excluded.winning_deals,
        losing_deals=excluded.losing_deals,win_rate=excluded.win_rate,baskets_traded=excluded.baskets_traded,
        json_path=excluded.json_path,report=excluded.report,generated_at=now()
    `, [
      terminalId, reportDate, timezone, summary.start_balance, summary.end_balance,
      summary.start_equity, summary.end_equity, summary.max_equity, summary.min_equity,
      summary.max_drawdown_pct, grossProfit, grossLoss, tradingProfit, commission, swap, fee,
      netProfit, cashflow, closingDeals.length, winners, losers, summary.win_rate,
      basketIds.length, finalPath, report,
    ]);

    return { finalPath, report };
  });
}

export async function localDateForTerminal(terminalId, offsetDays = 0) {
  const { rows } = await pool.query(`
    SELECT ((now() AT TIME ZONE COALESCE(timezone, $2))::date + $3::int)::text AS local_date
    FROM terminals WHERE terminal_id=$1
  `, [terminalId, process.env.APP_TIMEZONE || 'Asia/Taipei', offsetDays]);
  return rows[0]?.local_date || null;
}

export async function refreshCurrentReports() {
  const { rows } = await pool.query('SELECT terminal_id FROM terminals ORDER BY terminal_id');
  for (const row of rows) {
    try {
      const today = await localDateForTerminal(row.terminal_id, 0);
      const yesterday = await localDateForTerminal(row.terminal_id, -1);
      if (yesterday) await generateDailyReport(row.terminal_id, yesterday);
      if (today) await generateDailyReport(row.terminal_id, today);
    } catch (error) {
      console.error('[report] refresh failed', row.terminal_id, error.message);
    }
  }
}

export async function cleanupOldJsonFiles() {
  const keepDays = Number(process.env.DAILY_JSON_KEEP_DAYS || 0);
  if (!keepDays || keepDays < 1) return;
  const cutoff = Date.now() - keepDays * 86400_000;
  async function walk(dir) {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.json')) {
        const stat = await fs.stat(full);
        if (stat.mtimeMs < cutoff) await fs.unlink(full);
      }
    }
  }
  await walk(path.join(dataDir, 'daily'));
}

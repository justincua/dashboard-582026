import express from 'express';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { migrate, pool, withTransaction } from './db.js';
import { issueSession, requireAdmin, requireEaKey, safeEqual } from './security.js';
import { generateDailyReport, localDateForTerminal, refreshCurrentReports, cleanupOldJsonFiles } from './reporting.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');
const app = express();
const port = Number(process.env.PORT || 3000);
const staleSeconds = Number(process.env.TELEMETRY_STALE_SECONDS || 45);
const snapshotMinIntervalMs = Number(process.env.SNAPSHOT_MIN_INTERVAL_MS || 4000);
const sseClients = new Map();
const lastSnapshotAt = new Map();
const lastReportKickAt = new Map();
let databaseReady = false;
let databaseStatus = 'STARTING';
let lastDatabaseError = '';
let databaseAttempt = 0;

if (String(process.env.TRUST_PROXY || '1') === '1') app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  req.cookies = Object.fromEntries(String(req.headers.cookie || '').split(';').map((part) => {
    const index = part.indexOf('=');
    if (index < 0) return ['', ''];
    return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
  next();
});
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false }));

function makeRateLimiter(windowMs, limit) {
  const buckets = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, value] of buckets) if (value.resetAt <= now) buckets.delete(key);
  }, Math.min(windowMs, 60_000)).unref();
  return (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let item = buckets.get(key);
    if (!item || item.resetAt <= now) item = { count: 0, resetAt: now + windowMs };
    item.count += 1;
    buckets.set(key, item);
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - item.count)));
    if (item.count > limit) return res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
    next();
  };
}
const authLimiter = makeRateLimiter(15 * 60_000, 20);
const ingestLimiter = makeRateLimiter(60_000, 240);

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function text(value, max = 300) {
  return String(value ?? '').slice(0, max);
}
function iso(value, fallback = new Date()) {
  const date = value ? new Date(value) : fallback;
  return Number.isNaN(date.getTime()) ? fallback.toISOString() : date.toISOString();
}
function bool(value) { return value === true || value === 1 || value === 'true'; }
function csvCell(value) {
  const raw = value == null ? '' : String(value);
  return /[",\n]/.test(raw) ? `"${raw.replaceAll('"', '""')}"` : raw;
}
function emit(terminalId, event, payload) {
  const clients = sseClients.get(terminalId);
  if (!clients) return;
  const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const response of clients) response.write(line);
}

// Liveness: Railway chỉ cần biết tiến trình web đã mở đúng PORT.
// Không phụ thuộc PostgreSQL để tránh deploy thất bại khi DB khởi động chậm.
app.get('/healthz', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'JustinCuaX XAUUSD Dashboard',
    time: new Date().toISOString(),
    database_ready: databaseReady,
    database_status: databaseStatus,
    database_attempt: databaseAttempt,
  });
});

// Readiness: dùng để kiểm tra riêng PostgreSQL và migration.
app.get('/readyz', async (_req, res) => {
  if (!databaseReady) {
    return res.status(503).json({
      ok: false,
      database_ready: false,
      database_status: databaseStatus,
      database_attempt: databaseAttempt,
      error: lastDatabaseError || 'DATABASE_NOT_READY',
    });
  }
  try {
    await pool.query('SELECT 1');
    return res.json({ ok: true, database_ready: true, time: new Date().toISOString() });
  } catch (error) {
    databaseReady = false;
    databaseStatus = 'DISCONNECTED';
    lastDatabaseError = String(error?.message || error).slice(0, 500);
    return res.status(503).json({ ok: false, database_ready: false, error: lastDatabaseError });
  }
});

app.post('/api/v1/auth/login', authLimiter, (req, res) => {
  const username = text(req.body?.username, 100);
  const password = String(req.body?.password || '');
  const expectedUser = process.env.ADMIN_USERNAME || 'admin';
  const expectedPass = process.env.ADMIN_PASSWORD || '';
  if (!expectedPass || !safeEqual(username, expectedUser) || !safeEqual(password, expectedPass)) {
    return res.status(401).json({ ok: false, error: 'Sai tài khoản hoặc mật khẩu' });
  }
  const secure = String(process.env.COOKIE_SECURE || 'true').toLowerCase() === 'true';
  res.cookie('jcx_session', issueSession(username), {
    httpOnly: true, sameSite: 'strict', secure, maxAge: Number(process.env.SESSION_HOURS || 24) * 3600_000,
  });
  res.json({ ok: true, username });
});
app.post('/api/v1/auth/logout', (_req, res) => {
  res.clearCookie('jcx_session');
  res.json({ ok: true });
});
app.get('/api/v1/auth/me', requireAdmin, (req, res) => res.json({ ok: true, username: req.admin.username }));

// Các API dữ liệu chỉ hoạt động sau khi PostgreSQL sẵn sàng.
app.use('/api/v1', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  if (!databaseReady) {
    return res.status(503).json({
      ok: false,
      error: 'DATABASE_NOT_READY',
      database_status: databaseStatus,
      database_attempt: databaseAttempt,
    });
  }
  next();
});

app.post('/api/v1/ingest/snapshot', ingestLimiter, requireEaKey, async (req, res) => {
  const payload = req.body || {};
  const terminal = payload.terminal || {};
  const account = payload.account || {};
  const market = payload.market || {};
  const signals = payload.signals || {};
  const risk = payload.risk || {};
  const strategy = payload.strategy || {};
  const positions = Array.isArray(payload.positions) ? payload.positions.slice(0, 500) : [];
  const baskets = Array.isArray(payload.baskets) ? payload.baskets.slice(0, 200) : [];
  const deals = Array.isArray(payload.deals) ? payload.deals.slice(0, 2000) : [];
  const terminalId = text(terminal.terminal_id, 160);
  const eventId = text(payload.event_id || `${terminalId}-${Date.now()}`, 220);
  const capturedAt = iso(payload.captured_at);

  if (!terminalId || !terminal.account_login) {
    return res.status(400).json({ ok: false, error: 'terminal_id và account_login là bắt buộc' });
  }

  const last = lastSnapshotAt.get(terminalId) || 0;
  const now = Date.now();
  const skipSnapshot = now - last < snapshotMinIntervalMs;

  try {
    const result = await withTransaction(async (client) => {
      await client.query(`
        INSERT INTO terminals(terminal_id,account_login,account_name,broker,server_name,currency,leverage,
          symbol,magic,ea_name,ea_version,timezone,metadata,last_seen_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
        ON CONFLICT(terminal_id) DO UPDATE SET
          account_login=excluded.account_login,account_name=excluded.account_name,broker=excluded.broker,
          server_name=excluded.server_name,currency=excluded.currency,leverage=excluded.leverage,
          symbol=excluded.symbol,magic=excluded.magic,ea_name=excluded.ea_name,ea_version=excluded.ea_version,
          timezone=excluded.timezone,metadata=excluded.metadata,last_seen_at=now()
      `, [
        terminalId, num(terminal.account_login), text(terminal.account_name), text(terminal.broker),
        text(terminal.server_name), text(account.currency || terminal.currency, 20), num(account.leverage || terminal.leverage),
        text(terminal.symbol, 60), num(terminal.magic), text(terminal.ea_name || 'JustinCuaX XAUUSD'),
        text(terminal.ea_version || '4.00'), text(terminal.timezone || process.env.APP_TIMEZONE || 'Asia/Taipei', 80), terminal.metadata || {},
      ]);

      let insertedSnapshot = false;
      if (!skipSnapshot) {
        const snapshotResult = await client.query(`
          INSERT INTO snapshots(event_id,terminal_id,captured_at,server_time,balance,equity,margin,free_margin,
            margin_level,floating_pnl,realized_today,bid,ask,spread,combined_signal,active_baskets,
            active_positions,drawdown_pct,account,market,signals,risk,strategy,raw)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
          ON CONFLICT(terminal_id,event_id) DO NOTHING RETURNING id
        `, [
          eventId, terminalId, capturedAt, iso(payload.server_time || capturedAt),
          num(account.balance), num(account.equity), num(account.margin), num(account.free_margin),
          num(account.margin_level), num(account.floating_pnl), num(account.realized_today),
          num(market.bid), num(market.ask), num(market.spread), text(signals.combined || 'CHỜ', 20),
          baskets.length, positions.length, num(risk.drawdown_pct), account, market, signals, risk, strategy, payload,
        ]);
        insertedSnapshot = snapshotResult.rowCount > 0;
      }

      await client.query('DELETE FROM current_positions WHERE terminal_id=$1', [terminalId]);
      for (const p of positions) {
        await client.query(`
          INSERT INTO current_positions(terminal_id,ticket,basket_id,layer,symbol,direction,volume,open_price,
            current_price,stop_loss,take_profit,profit,swap,comment,opened_at,raw,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,now())
          ON CONFLICT(terminal_id,ticket) DO UPDATE SET
            basket_id=excluded.basket_id,layer=excluded.layer,symbol=excluded.symbol,direction=excluded.direction,
            volume=excluded.volume,open_price=excluded.open_price,current_price=excluded.current_price,
            stop_loss=excluded.stop_loss,take_profit=excluded.take_profit,profit=excluded.profit,swap=excluded.swap,
            comment=excluded.comment,opened_at=excluded.opened_at,raw=excluded.raw,updated_at=now()
        `, [terminalId, num(p.ticket), num(p.basket_id) || null, num(p.layer) || null, text(p.symbol, 60),
          text(p.direction, 20), num(p.volume), num(p.open_price), num(p.current_price), num(p.stop_loss),
          num(p.take_profit), num(p.profit), num(p.swap), text(p.comment, 300), iso(p.opened_at || capturedAt), p]);
      }

      await client.query('DELETE FROM current_baskets WHERE terminal_id=$1', [terminalId]);
      for (const b of baskets) {
        await client.query(`
          INSERT INTO current_baskets(terminal_id,basket_id,direction,layers,total_volume,profit,swap,target_money,
            target_price,next_layer,next_lot,next_trigger_price,opened_at,raw,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now())
          ON CONFLICT(terminal_id,basket_id) DO UPDATE SET
            direction=excluded.direction,layers=excluded.layers,total_volume=excluded.total_volume,
            profit=excluded.profit,swap=excluded.swap,target_money=excluded.target_money,
            target_price=excluded.target_price,next_layer=excluded.next_layer,next_lot=excluded.next_lot,
            next_trigger_price=excluded.next_trigger_price,opened_at=excluded.opened_at,raw=excluded.raw,updated_at=now()
        `, [terminalId, num(b.basket_id), text(b.direction, 20), num(b.layers), num(b.total_volume), num(b.profit),
          num(b.swap), num(b.target_money), num(b.target_price), num(b.next_layer) || null, num(b.next_lot),
          num(b.next_trigger_price), iso(b.opened_at || capturedAt), b]);
      }

      let insertedDeals = 0;
      let maxDealTimeMsc = 0;
      for (const d of deals) {
        const dealTime = iso(d.deal_time || d.time || capturedAt);
        const netProfit = num(d.net_profit, num(d.profit) + num(d.commission) + num(d.swap) + num(d.fee));
        const dealResult = await client.query(`
          INSERT INTO deals(terminal_id,deal_ticket,order_ticket,position_id,basket_id,layer,symbol,deal_type,
            entry_type,reason,volume,price,profit,commission,swap,fee,net_profit,magic,comment,deal_time,raw)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
          ON CONFLICT(terminal_id,deal_ticket) DO UPDATE SET
            order_ticket=excluded.order_ticket,position_id=excluded.position_id,basket_id=excluded.basket_id,
            layer=excluded.layer,symbol=excluded.symbol,deal_type=excluded.deal_type,entry_type=excluded.entry_type,
            reason=excluded.reason,volume=excluded.volume,price=excluded.price,profit=excluded.profit,
            commission=excluded.commission,swap=excluded.swap,fee=excluded.fee,net_profit=excluded.net_profit,
            magic=excluded.magic,comment=excluded.comment,deal_time=excluded.deal_time,raw=excluded.raw
          RETURNING (xmax = 0) AS inserted
        `, [terminalId, num(d.deal_ticket), num(d.order_ticket) || null, num(d.position_id) || null,
          num(d.basket_id) || null, num(d.layer) || null, text(d.symbol, 60), text(d.deal_type, 40),
          text(d.entry_type, 40), text(d.reason, 60), num(d.volume), num(d.price), num(d.profit),
          num(d.commission), num(d.swap), num(d.fee), netProfit, num(d.magic), text(d.comment, 300), dealTime, d]);
        if (dealResult.rows[0]?.inserted) insertedDeals++;
        maxDealTimeMsc = Math.max(maxDealTimeMsc, num(d.deal_time_msc));
      }

      await client.query(`INSERT INTO ingest_audit(terminal_id,event_id,status,detail,remote_ip)
        VALUES($1,$2,'OK',$3,$4)`, [terminalId, eventId, `positions=${positions.length}; baskets=${baskets.length}; deals=${deals.length}`, req.ip]);
      return { insertedSnapshot, insertedDeals, maxDealTimeMsc };
    });

    if (!skipSnapshot) lastSnapshotAt.set(terminalId, now);
    emit(terminalId, 'snapshot', { terminal_id: terminalId, captured_at: capturedAt });
    const lastReportKick = lastReportKickAt.get(terminalId) || 0;
    if (Date.now() - lastReportKick > 5 * 60_000) {
      lastReportKickAt.set(terminalId, Date.now());
      setImmediate(async () => {
        try {
          const localDate = await localDateForTerminal(terminalId, 0);
          if (localDate) await generateDailyReport(terminalId, localDate);
        } catch (error) {
          console.error('[report] ingest refresh failed', terminalId, error.message);
        }
      });
    }
    res.json({ ok: true, server_time: new Date().toISOString(), ...result });
  } catch (error) {
    console.error('[ingest]', error);
    try {
      await pool.query(`INSERT INTO ingest_audit(terminal_id,event_id,status,detail,remote_ip)
        VALUES($1,$2,'ERROR',$3,$4)`, [terminalId || null, eventId || null, String(error.message).slice(0, 1000), req.ip]);
    } catch {}
    res.status(500).json({ ok: false, error: 'INGEST_FAILED', detail: error.message });
  }
});

app.get('/api/v1/terminals', requireAdmin, async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT t.*,
      EXTRACT(EPOCH FROM (now()-t.last_seen_at))::int AS stale_seconds,
      s.balance,s.equity,s.margin,s.free_margin,s.margin_level,s.floating_pnl,s.drawdown_pct,
      s.active_baskets,s.active_positions,s.combined_signal,s.captured_at
    FROM terminals t
    LEFT JOIN LATERAL (
      SELECT * FROM snapshots WHERE terminal_id=t.terminal_id ORDER BY captured_at DESC LIMIT 1
    ) s ON true
    ORDER BY t.last_seen_at DESC
  `);
  res.json({ ok: true, terminals: rows.map((r) => ({ ...r, online: num(r.stale_seconds) <= staleSeconds })) });
});

app.get('/api/v1/overview', requireAdmin, async (req, res) => {
  const terminalId = text(req.query.terminal_id, 160);
  const days = Math.max(1, Math.min(3650, num(req.query.days, 30)));
  if (!terminalId) return res.status(400).json({ ok: false, error: 'terminal_id required' });
  const terminalResult = await pool.query('SELECT * FROM terminals WHERE terminal_id=$1', [terminalId]);
  if (!terminalResult.rowCount) return res.status(404).json({ ok: false, error: 'TERMINAL_NOT_FOUND' });
  const latestResult = await pool.query('SELECT * FROM snapshots WHERE terminal_id=$1 ORDER BY captured_at DESC LIMIT 1', [terminalId]);
  const dailyResult = await pool.query(`SELECT * FROM daily_reports WHERE terminal_id=$1 AND report_date >= CURRENT_DATE-$2::int ORDER BY report_date`, [terminalId, days]);
  const monthResult = await pool.query(`
    SELECT to_char(date_trunc('month',report_date),'YYYY-MM') AS month,
      SUM(net_profit) AS net_profit,SUM(cashflow) AS cashflow,SUM(closing_deals) AS closing_deals,
      SUM(winning_deals) AS winning_deals,SUM(losing_deals) AS losing_deals,
      MAX(max_drawdown_pct) AS max_drawdown_pct
    FROM daily_reports WHERE terminal_id=$1
    GROUP BY 1 ORDER BY 1 DESC LIMIT 24
  `, [terminalId]);
  const totalResult = await pool.query(`
    SELECT COALESCE(SUM(net_profit),0) net_profit,COALESCE(SUM(cashflow),0) cashflow,
      COALESCE(SUM(closing_deals),0) closing_deals,COALESCE(SUM(winning_deals),0) winning_deals,
      COALESCE(SUM(losing_deals),0) losing_deals
    FROM daily_reports WHERE terminal_id=$1
  `, [terminalId]);
  res.json({ ok: true, terminal: terminalResult.rows[0], latest: latestResult.rows[0] || null,
    daily: dailyResult.rows, monthly: monthResult.rows.reverse(), lifetime: totalResult.rows[0] });
});

app.get('/api/v1/equity', requireAdmin, async (req, res) => {
  const terminalId = text(req.query.terminal_id, 160);
  const hours = Math.max(1, Math.min(24 * 365, num(req.query.hours, 24 * 7)));
  const bucket = Math.max(1, Math.min(1440, num(req.query.bucket_minutes, 5)));
  const { rows } = await pool.query(`
    SELECT date_bin(($3 || ' minutes')::interval,captured_at,'2000-01-01'::timestamptz) AS time,
      AVG(balance) balance,AVG(equity) equity,AVG(floating_pnl) floating_pnl,MAX(drawdown_pct) drawdown_pct
    FROM snapshots
    WHERE terminal_id=$1 AND captured_at >= now()-($2 || ' hours')::interval
    GROUP BY 1 ORDER BY 1
  `, [terminalId, hours, bucket]);
  res.json({ ok: true, points: rows });
});

app.get('/api/v1/baskets', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM current_baskets WHERE terminal_id=$1 ORDER BY opened_at DESC NULLS LAST,basket_id DESC', [text(req.query.terminal_id, 160)]);
  res.json({ ok: true, baskets: rows });
});
app.get('/api/v1/positions', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM current_positions WHERE terminal_id=$1 ORDER BY basket_id DESC,layer ASC,ticket ASC', [text(req.query.terminal_id, 160)]);
  res.json({ ok: true, positions: rows });
});
app.get('/api/v1/deals', requireAdmin, async (req, res) => {
  const limit = Math.max(1, Math.min(5000, num(req.query.limit, 300)));
  const { rows } = await pool.query('SELECT * FROM deals WHERE terminal_id=$1 ORDER BY deal_time DESC,deal_ticket DESC LIMIT $2', [text(req.query.terminal_id, 160), limit]);
  res.json({ ok: true, deals: rows });
});
app.get('/api/v1/daily', requireAdmin, async (req, res) => {
  const terminalId = text(req.query.terminal_id, 160);
  const limit = Math.max(1, Math.min(2000, num(req.query.limit, 365)));
  const { rows } = await pool.query('SELECT * FROM daily_reports WHERE terminal_id=$1 ORDER BY report_date DESC LIMIT $2', [terminalId, limit]);
  res.json({ ok: true, reports: rows });
});
app.get('/api/v1/raw/latest', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT raw FROM snapshots WHERE terminal_id=$1 ORDER BY captured_at DESC LIMIT 1', [text(req.query.terminal_id, 160)]);
  res.json({ ok: true, data: rows[0]?.raw || null });
});

app.post('/api/v1/reports/generate', requireAdmin, async (req, res) => {
  const terminalId = text(req.body?.terminal_id, 160);
  const date = text(req.body?.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: 'Ngày phải có dạng YYYY-MM-DD' });
  const result = await generateDailyReport(terminalId, date, { includeRaw: bool(req.body?.include_raw) });
  res.json({ ok: true, summary: result.report.summary });
});

app.get('/api/v1/reports/:terminalId/:date.json', requireAdmin, async (req, res) => {
  const terminalId = text(req.params.terminalId, 160);
  const date = text(req.params.date, 10);
  let reportResult = await pool.query('SELECT json_path FROM daily_reports WHERE terminal_id=$1 AND report_date=$2', [terminalId, date]);
  let filePath = reportResult.rows[0]?.json_path;
  try { if (!filePath) throw new Error('missing'); await fs.access(filePath); }
  catch { filePath = (await generateDailyReport(terminalId, date, { includeRaw: bool(req.query.raw) })).finalPath; }
  res.download(filePath, `JustinCuaX_${terminalId}_${date}.json`);
});

app.get('/api/v1/export/deals.csv', requireAdmin, async (req, res) => {
  const terminalId = text(req.query.terminal_id, 160);
  const { rows } = await pool.query('SELECT * FROM deals WHERE terminal_id=$1 ORDER BY deal_time DESC LIMIT 20000', [terminalId]);
  const columns = ['deal_time','deal_ticket','order_ticket','position_id','basket_id','layer','symbol','deal_type','entry_type','volume','price','profit','commission','swap','fee','net_profit','comment'];
  const csv = [columns.join(','), ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="JustinCuaX_${terminalId}_deals.csv"`);
  res.send(`\uFEFF${csv}`);
});

app.get('/api/v1/stream', requireAdmin, (req, res) => {
  const terminalId = text(req.query.terminal_id, 160);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  if (!sseClients.has(terminalId)) sseClients.set(terminalId, new Set());
  sseClients.get(terminalId).add(res);
  res.write(`event: connected\ndata: ${JSON.stringify({ terminal_id: terminalId })}\n\n`);
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000);
  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.get(terminalId)?.delete(res);
  });
});

app.use(express.static(publicDir, { maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.use((req, res, next) => {
  if (req.method === 'GET') return res.sendFile(path.join(publicDir, 'index.html'));
  next();
});

app.use((error, _req, res, _next) => {
  console.error('[http]', error);
  res.status(500).json({ ok: false, error: 'INTERNAL_SERVER_ERROR' });
});

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`[server] listening on 0.0.0.0:${port}`);
  console.log('[health] liveness endpoint: /healthz');
  console.log('[health] database readiness endpoint: /readyz');
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function initializeDatabaseWithRetry() {
  if (!process.env.DATABASE_URL) {
    databaseStatus = 'MISSING_DATABASE_URL';
    lastDatabaseError = 'Biến DATABASE_URL chưa được khai báo trong service web.';
    console.error('[database] DATABASE_URL is missing. Add a reference variable from the PostgreSQL service.');
  }

  while (!databaseReady) {
    databaseAttempt += 1;
    databaseStatus = 'CONNECTING';
    try {
      await migrate();
      await pool.query('SELECT 1');
      databaseReady = true;
      databaseStatus = 'READY';
      lastDatabaseError = '';
      console.log(`[database] ready after attempt ${databaseAttempt}`);
      break;
    } catch (error) {
      databaseReady = false;
      databaseStatus = 'RETRYING';
      lastDatabaseError = String(error?.message || error).slice(0, 500);
      const delayMs = Math.min(30_000, 1_000 * (2 ** Math.min(databaseAttempt - 1, 5)));
      console.error(`[database] attempt ${databaseAttempt} failed: ${lastDatabaseError}`);
      console.error(`[database] retrying in ${Math.round(delayMs / 1000)}s`);
      await wait(delayMs);
    }
  }
}

initializeDatabaseWithRetry().catch((error) => {
  databaseStatus = 'FAILED';
  lastDatabaseError = String(error?.message || error).slice(0, 500);
  console.error('[database] fatal initialization error', error);
});

setTimeout(() => {
  if (databaseReady) refreshCurrentReports().catch(console.error);
}, 5000);
const reportMinutes = Math.max(5, Number(process.env.REPORT_REFRESH_MINUTES || 15));
setInterval(() => {
  if (databaseReady) refreshCurrentReports().catch(console.error);
}, reportMinutes * 60_000).unref();
setInterval(() => {
  if (databaseReady) cleanupOldJsonFiles().catch(console.error);
}, 12 * 3600_000).unref();

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    console.log(`[server] ${signal}, shutting down`);
    server.close();
    await pool.end();
    process.exit(0);
  });
}

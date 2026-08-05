import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveSslConfig() {
  const mode = String(process.env.PG_SSL_MODE || 'auto').toLowerCase();
  if (['disable', 'false', 'off', '0'].includes(mode)) return false;
  if (['require', 'true', 'on', '1'].includes(mode)) return { rejectUnauthorized: false };

  try {
    const url = new URL(process.env.DATABASE_URL || '');
    const sslMode = String(url.searchParams.get('sslmode') || '').toLowerCase();
    if (['require', 'verify-ca', 'verify-full'].includes(sslMode)) return { rejectUnauthorized: false };
    if (sslMode === 'disable') return false;
    // Railway private network không cần ép SSL; public URL nên dùng SSL.
    if (url.hostname.endsWith('.railway.internal')) return false;
    if (url.hostname) return { rejectUnauthorized: false };
  } catch {
    // DATABASE_URL thiếu/sai sẽ được vòng retry trong server.js ghi rõ vào log.
  }
  return false;
}

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: resolveSslConfig(),
  max: Number(process.env.PG_POOL_MAX || 12),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 10_000),
});

pool.on('error', (error) => {
  console.error('[database] pool error', error);
});

export async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const dir = path.join(__dirname, 'migrations');
    const names = (await fs.readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
    for (const name of names) {
      const version = name.replace(/\.sql$/, '');
      const exists = await client.query('SELECT 1 FROM schema_migrations WHERE version=$1', [version]);
      if (exists.rowCount) continue;
      const sql = await fs.readFile(path.join(dir, name), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(version) VALUES($1)', [version]);
      console.log(`[database] applied migration ${version}`);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

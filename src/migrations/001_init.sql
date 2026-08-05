CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS terminals (
  terminal_id TEXT PRIMARY KEY,
  account_login BIGINT,
  account_name TEXT,
  broker TEXT,
  server_name TEXT,
  currency TEXT,
  leverage INTEGER,
  symbol TEXT,
  magic BIGINT,
  ea_name TEXT,
  ea_version TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Taipei',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS snapshots (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL,
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id) ON DELETE CASCADE,
  captured_at TIMESTAMPTZ NOT NULL,
  server_time TIMESTAMPTZ,
  balance DOUBLE PRECISION,
  equity DOUBLE PRECISION,
  margin DOUBLE PRECISION,
  free_margin DOUBLE PRECISION,
  margin_level DOUBLE PRECISION,
  floating_pnl DOUBLE PRECISION,
  realized_today DOUBLE PRECISION,
  bid DOUBLE PRECISION,
  ask DOUBLE PRECISION,
  spread DOUBLE PRECISION,
  combined_signal TEXT,
  active_baskets INTEGER,
  active_positions INTEGER,
  drawdown_pct DOUBLE PRECISION,
  account JSONB NOT NULL DEFAULT '{}'::jsonb,
  market JSONB NOT NULL DEFAULT '{}'::jsonb,
  signals JSONB NOT NULL DEFAULT '{}'::jsonb,
  risk JSONB NOT NULL DEFAULT '{}'::jsonb,
  strategy JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (terminal_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_snapshots_terminal_time ON snapshots (terminal_id, captured_at DESC);

CREATE TABLE IF NOT EXISTS current_baskets (
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id) ON DELETE CASCADE,
  basket_id BIGINT NOT NULL,
  direction TEXT,
  layers INTEGER,
  total_volume DOUBLE PRECISION,
  profit DOUBLE PRECISION,
  swap DOUBLE PRECISION,
  target_money DOUBLE PRECISION,
  target_price DOUBLE PRECISION,
  next_layer INTEGER,
  next_lot DOUBLE PRECISION,
  next_trigger_price DOUBLE PRECISION,
  opened_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (terminal_id, basket_id)
);

CREATE TABLE IF NOT EXISTS current_positions (
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id) ON DELETE CASCADE,
  ticket BIGINT NOT NULL,
  basket_id BIGINT,
  layer INTEGER,
  symbol TEXT,
  direction TEXT,
  volume DOUBLE PRECISION,
  open_price DOUBLE PRECISION,
  current_price DOUBLE PRECISION,
  stop_loss DOUBLE PRECISION,
  take_profit DOUBLE PRECISION,
  profit DOUBLE PRECISION,
  swap DOUBLE PRECISION,
  comment TEXT,
  opened_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (terminal_id, ticket)
);

CREATE TABLE IF NOT EXISTS deals (
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id) ON DELETE CASCADE,
  deal_ticket BIGINT NOT NULL,
  order_ticket BIGINT,
  position_id BIGINT,
  basket_id BIGINT,
  layer INTEGER,
  symbol TEXT,
  deal_type TEXT,
  entry_type TEXT,
  reason TEXT,
  volume DOUBLE PRECISION,
  price DOUBLE PRECISION,
  profit DOUBLE PRECISION NOT NULL DEFAULT 0,
  commission DOUBLE PRECISION NOT NULL DEFAULT 0,
  swap DOUBLE PRECISION NOT NULL DEFAULT 0,
  fee DOUBLE PRECISION NOT NULL DEFAULT 0,
  net_profit DOUBLE PRECISION NOT NULL DEFAULT 0,
  magic BIGINT,
  comment TEXT,
  deal_time TIMESTAMPTZ NOT NULL,
  raw JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (terminal_id, deal_ticket)
);
CREATE INDEX IF NOT EXISTS idx_deals_terminal_time ON deals (terminal_id, deal_time DESC);
CREATE INDEX IF NOT EXISTS idx_deals_terminal_basket ON deals (terminal_id, basket_id);

CREATE TABLE IF NOT EXISTS daily_reports (
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id) ON DELETE CASCADE,
  report_date DATE NOT NULL,
  timezone TEXT NOT NULL,
  start_balance DOUBLE PRECISION,
  end_balance DOUBLE PRECISION,
  start_equity DOUBLE PRECISION,
  end_equity DOUBLE PRECISION,
  max_equity DOUBLE PRECISION,
  min_equity DOUBLE PRECISION,
  max_drawdown_pct DOUBLE PRECISION,
  gross_profit DOUBLE PRECISION NOT NULL DEFAULT 0,
  gross_loss DOUBLE PRECISION NOT NULL DEFAULT 0,
  trading_profit DOUBLE PRECISION NOT NULL DEFAULT 0,
  commission DOUBLE PRECISION NOT NULL DEFAULT 0,
  swap DOUBLE PRECISION NOT NULL DEFAULT 0,
  fee DOUBLE PRECISION NOT NULL DEFAULT 0,
  net_profit DOUBLE PRECISION NOT NULL DEFAULT 0,
  cashflow DOUBLE PRECISION NOT NULL DEFAULT 0,
  closing_deals INTEGER NOT NULL DEFAULT 0,
  winning_deals INTEGER NOT NULL DEFAULT 0,
  losing_deals INTEGER NOT NULL DEFAULT 0,
  win_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
  baskets_traded INTEGER NOT NULL DEFAULT 0,
  json_path TEXT,
  report JSONB NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (terminal_id, report_date)
);
CREATE INDEX IF NOT EXISTS idx_daily_reports_date ON daily_reports (terminal_id, report_date DESC);

CREATE TABLE IF NOT EXISTS ingest_audit (
  id BIGSERIAL PRIMARY KEY,
  terminal_id TEXT,
  event_id TEXT,
  status TEXT NOT NULL,
  detail TEXT,
  remote_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ingest_audit_time ON ingest_audit (created_at DESC);

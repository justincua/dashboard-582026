# API JSON JustinCuaX XAUUSD

## EA gửi dữ liệu

`POST /api/v1/ingest/snapshot`

Headers:

```text
Content-Type: application/json
X-JCX-API-Key: <EA_API_KEY>
```

Payload chính:

```json
{
  "schema_version": 1,
  "event_id": "26080101-123456-1722860000000",
  "captured_at": "2026-08-05T13:00:00Z",
  "terminal": {},
  "account": {},
  "market": {},
  "signals": {},
  "risk": {},
  "strategy": {},
  "baskets": [],
  "positions": [],
  "deals": []
}
```

## API quản trị

Các API dưới đây dùng cookie đăng nhập:

- `GET /api/v1/terminals`
- `GET /api/v1/overview?terminal_id=...&days=30`
- `GET /api/v1/equity?terminal_id=...&hours=168&bucket_minutes=15`
- `GET /api/v1/baskets?terminal_id=...`
- `GET /api/v1/positions?terminal_id=...`
- `GET /api/v1/deals?terminal_id=...&limit=300`
- `GET /api/v1/daily?terminal_id=...`
- `GET /api/v1/raw/latest?terminal_id=...`
- `GET /api/v1/reports/<terminal_id>/<YYYY-MM-DD>.json`
- `GET /api/v1/export/deals.csv?terminal_id=...`

Dữ liệu gốc luôn được lưu trong cột `raw JSONB`. File ngày nằm trong Railway Volume theo đường dẫn:

```text
/data/daily/<terminal_id>/<YYYY>/<MM>/<YYYY-MM-DD>.json
```

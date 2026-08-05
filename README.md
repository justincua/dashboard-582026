# JustinCuaX XAUUSD v4.00 — Railway Dashboard

Bộ này gồm:

- EA MT5 `JustinCuaX XAUUSD v4.00 WEB` gửi toàn bộ trạng thái lên web.
- Dashboard responsive cho máy tính và điện thoại.
- PostgreSQL lưu dữ liệu chuẩn để tính PNL ngày, tháng, toàn kỳ.
- Railway Volume lưu file JSON từng ngày.
- API JSON, lịch sử deals, current positions, current baskets, equity curve.
- Đăng nhập quản trị, API key riêng cho EA, rate limit và health check.
- Migration chỉ thêm/sửa cấu trúc, không xóa dữ liệu cũ khi cập nhật code.

## Kiến trúc lưu dữ liệu

1. **PostgreSQL Railway** là nguồn dữ liệu chính: snapshots, deal history, PNL và báo cáo.
2. **Railway Volume gắn tại `/data`** lưu file JSON hằng ngày.
3. Code nằm ở deployment filesystem, không dùng để lưu lịch sử.
4. Khi cập nhật GitHub hoặc redeploy, PostgreSQL và `/data` vẫn giữ nguyên.

## Deploy Railway

### 1. Tạo project

- Tạo project trống trên Railway.
- Thêm PostgreSQL.
- Deploy thư mục này từ GitHub hoặc Railway CLI.

### 2. Gắn Volume

Trong service web:

- Volumes → Add Volume.
- Mount path: `/data`.
- Nên bật backup tự động Daily cho cả PostgreSQL và Volume.

### 3. Variables

Sao chép `.env.example`, tối thiểu cần:

```text
DATABASE_URL=${{Postgres.DATABASE_URL}}
DATA_DIR=/data
APP_TIMEZONE=Asia/Taipei
ADMIN_USERNAME=admin
ADMIN_PASSWORD=<mật khẩu web thật mạnh>
AUTH_SECRET=<chuỗi ngẫu nhiên dài>
EA_API_KEY=<chuỗi API key ngẫu nhiên khác>
COOKIE_SECURE=true
```

Railway tự cung cấp `PORT`. Sau deploy, tạo Public Domain.

### 4. Cài EA MT5

- Compile `MT5/JustinCuaX_XAUUSD_v4.00_WEB.mq5` trong MetaEditor.
- MT5 → Tools → Options → Expert Advisors.
- Thêm domain Railway, ví dụ `https://your-app.up.railway.app`, vào **Allow WebRequest for listed URL**.
- Trong Inputs của EA:

```text
InpEnableWebDashboard = true
InpWebBaseUrl = https://your-app.up.railway.app
InpWebApiKey = đúng EA_API_KEY trên Railway
InpWebTimezone = Asia/Taipei
InpWebSendIntervalSeconds = 10
```

`WebRequest` không hoạt động trong Strategy Tester; dashboard web nhận dữ liệu khi EA chạy trên chart demo/live.

## Cách tính PNL

- Mọi deal MT5 được upsert bằng `deal_ticket`, nên gửi lại không bị nhân đôi.
- PNL ròng = `profit + commission + swap + fee`.
- Báo cáo ngày dùng múi giờ cài trong EA/terminal, mặc định `Asia/Taipei`.
- PNL tháng là tổng PNL ròng của các báo cáo ngày.
- Tiền nạp/rút và balance operation được tách thành `cashflow`, không trộn vào trading PNL.
- Max drawdown ngày được tính theo chuỗi equity thực tế đã lưu.

## File JSON hằng ngày

Đường dẫn Volume:

```text
/data/daily/<terminal_id>/<YYYY>/<MM>/<YYYY-MM-DD>.json
```

Server cập nhật file ngày hiện tại định kỳ và chốt lại ngày hôm trước. Mặc định file gồm cả raw snapshot; có thể đặt `DAILY_JSON_INCLUDE_RAW=false` nếu muốn giảm dung lượng. Ghi file theo kiểu atomic (`.tmp` rồi rename), tránh file nửa chừng khi deploy/restart.

## Cập nhật code không mất dữ liệu

- Không xóa PostgreSQL service.
- Không xóa hoặc detach Volume `/data`.
- Không đổi `terminal_id` nếu muốn nối tiếp cùng lịch sử.
- Migration trong `src/migrations` không có lệnh `DROP`.
- Trước cập nhật lớn, tạo Railway backup cho Postgres và Volume.

## Chạy local

```bash
npm install
cp .env.example .env
npm start
```

Cần PostgreSQL và biến `DATABASE_URL` hợp lệ.

## Thư mục quan trọng

- `src/server.js`: API, realtime SSE, ingest và dashboard.
- `src/reporting.js`: tổng hợp PNL và tạo JSON ngày.
- `src/migrations`: cấu trúc database có version.
- `public`: giao diện responsive.
- `MT5`: EA đã tích hợp WebRequest.
- `docs/API_JSON.md`: mô tả API JSON.

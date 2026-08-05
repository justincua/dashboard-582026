# Sửa lỗi Railway Healthcheck – JustinCuaX v4.01

## Vì sao bản v4.00 có thể fail

Bản v4.00 chờ PostgreSQL migration hoàn tất rồi mới mở cổng web, đồng thời `/healthz` cũng truy vấn PostgreSQL. Nếu database chưa sẵn sàng hoặc `DATABASE_URL` sai, Railway không nhận được HTTP 200 trong thời gian healthcheck và đánh dấu deployment thất bại.

## Bản v4.01 đã sửa

- Web mở ngay trên `0.0.0.0:$PORT`.
- `/healthz` chỉ kiểm tra tiến trình web và luôn trả HTTP 200 khi server đang chạy.
- `/readyz` kiểm tra PostgreSQL/migration riêng.
- Database tự kết nối lại theo cấp số nhân, tối đa 30 giây/lần.
- API dữ liệu trả `DATABASE_NOT_READY` cho đến khi PostgreSQL sẵn sàng.
- SSL PostgreSQL tự nhận biết URL private/public.
- Healthcheck timeout tăng lên 60 giây.

## Biến bắt buộc trên service web

```env
DATABASE_URL=${{Postgres.DATABASE_URL}}
ADMIN_USERNAME=admin
ADMIN_PASSWORD=doi_mat_khau_manh
AUTH_SECRET=chuoi_ngau_nhien_dai
EA_API_KEY=api_key_rieng
DATA_DIR=/data
APP_TIMEZONE=Asia/Taipei
PG_SSL_MODE=auto
```

Tên `Postgres` phải khớp tên service database trên Railway. Sau khi sửa Variables, nhấn Deploy/Redeploy.

## Đọc log

Thành công:

```text
[server] listening on 0.0.0.0:xxxx
[database] applied migration 001_init
[database] ready after attempt 1
```

Thiếu biến:

```text
[database] DATABASE_URL is missing
```

Sai kết nối sẽ hiện nguyên nhân ở dòng:

```text
[database] attempt 1 failed: ...
```

## Kiểm tra

- `/healthz`: web đang chạy.
- `/readyz`: PostgreSQL đã sẵn sàng.

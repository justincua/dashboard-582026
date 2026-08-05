# Checklist Railway production

1. PostgreSQL là service riêng trong cùng project.
2. Web service có Volume mount `/data`.
3. Set `DATABASE_URL` bằng reference variable từ Postgres.
4. Tạo `ADMIN_PASSWORD`, `AUTH_SECRET`, `EA_API_KEY` khác nhau và đủ dài.
5. Generate Public Domain và bật HTTPS mặc định.
6. Bật backup tự động Daily cho PostgreSQL và Volume.
7. Healthcheck path `/healthz`.
8. Chỉ chạy một replica web khi dùng một Volume duy nhất.
9. Không lưu secret trong GitHub.
10. Khi đổi code, chỉ redeploy web service; không recreate database/volume.

Railway cron không bắt buộc vì web service tự tạo và cập nhật file JSON. Có thể tạo thêm Cron service chạy:

```text
npm run daily-report
```

vào `5 16 * * *` UTC để chốt ngày Taiwan lúc 00:05, nhưng không nên chạy đồng thời nhiều cron giống nhau.

# Bot Telegram + Dashboard cho Vercel (miễn phí)

Bản này chạy bằng webhook (Telegram gọi vào Vercel khi có tin nhắn), nên không cần bật máy hay thuê VPS.
Dữ liệu lưu trên Upstash Redis (gói miễn phí, không cần thẻ).

## Các bước
1. Đưa thư mục này lên GitHub (riêng một repo).
2. Vercel: Add New, Project, chọn repo, Deploy.
3. Trong project vào tab Storage, thêm Upstash Redis (Marketplace). Vercel tự thêm biến `KV_REST_API_URL` và `KV_REST_API_TOKEN`.
4. Vào Settings, Environment Variables, thêm:
   - `BOT_TOKEN`: token từ @BotFather
   - `ADMIN_PASSWORD`: mật khẩu đăng nhập Dashboard
   - `CRON_SECRET`: một chuỗi ngẫu nhiên dài (dùng cho bước 7)
5. Bấm Redeploy để nhận biến mới.
6. Mở địa chỉ chính thức của project (dạng `ten-project.vercel.app`) và đăng nhập một lần. Lúc đó bot được kết nối với Telegram. Không đăng nhập bằng địa chỉ preview của từng lần deploy.
7. Muốn tin hẹn giờ gửi đúng giờ: vào cron-job.org (miễn phí), tạo job gọi mỗi phút:
   `https://ten-project.vercel.app/api/cron?key=<CRON_SECRET>`

## Lưu ý
- Không chạy bản local (bản có polling) cùng lúc, vì nó sẽ gỡ webhook. Nếu lỡ chạy, hãy đăng nhập lại Dashboard để kết nối lại.
- Tự xoá tin của bot: từ 1 đến 45 giây thì xoá đúng giờ. Trên 45 giây thì xoá khi có hoạt động tiếp theo hoặc khi cron chạy.
- Gửi hàng loạt: mỗi lần tối đa khoảng 1000 người (giới hạn 60 giây của hàm).
- Upstash miễn phí có 500.000 lệnh mỗi tháng. Mỗi tin nhắn trong nhóm dùng khoảng 6 lệnh, tức khoảng 80.000 tin mỗi tháng.
- Gói Hobby của Vercel dành cho dự án cá nhân, phi thương mại.

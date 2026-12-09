# MISA meInvoice – trạng thái tạm dừng và kế hoạch chuyển giao cho Ốc 11

## Tạm dừng HĐĐT trong OC11 (cập nhật 09/12/2026)

- Tạm ẩn **Bán hàng > Hóa đơn điện tử**, **Cài đặt > Kết nối MISA meInvoice** và lựa chọn **HĐĐT** khi thanh toán POS.
- Backend từ chối tạo yêu cầu HĐĐT qua API riêng hoặc khi thanh toán với `request_einvoice=true`, trả HTTP `409` kèm thông báo tạm dừng. Yêu cầu thanh toán bị từ chối trước khi thay đổi đơn, khách hàng, kho hoặc quỹ; có thể gửi lại thanh toán không kèm yêu cầu HĐĐT.
- Tạm khóa cập nhật cấu hình MISA. Giữ nguyên schema, bản nháp, hóa đơn cũ và metadata đã lưu; API đọc lịch sử, cấu hình và xem trước vẫn hoạt động. Bản nháp cũ được ghi rõ là tạm dừng trên giao diện đơn bán hàng.
- Thanh toán tiền mặt/chuyển khoản, ghi nợ, thu nợ và in phiếu tạm tính/thanh toán/gửi bếp tiếp tục hoạt động. Quy tắc khóa sửa/xóa đơn đã phát hành HĐĐT được giữ nguyên.

Trạng thái được đặt bằng `EINVOICE_ENABLED = False` trong `backend/app/einvoice_policy.py` và `EINVOICE_ENABLED = false` trong `manager-web/src/features.ts`. Khi cần mở lại, cập nhật đồng bộ hai cờ, chạy kiểm thử và build lại. Bật lại các cờ chỉ khôi phục luồng chuẩn bị bản nháp và cấu hình; không kích hoạt phát hành thật hay sandbox.

Thay đổi có hiệu lực trên máy sử dụng sau khi cập nhật bản Portable chứa thay đổi này và khởi động lại ứng dụng. Giữ nguyên thư mục `data/` khi nâng cấp.

## Hiện trạng và ranh giới phát hành

- **CUKCUK tiếp tục phát hành HĐĐT thật** bằng MISA meInvoice. Nhánh này KHÔNG chuyển nguồn phát hành, KHÔNG đăng nhập MISA, KHÔNG gọi API phát hành.
- Mã nguồn giữ lại luồng tạo `electronic_invoices.status=DRAFT`, màn hình yêu cầu/xem trước và cấu hình MST người bán, ký hiệu, môi trường để có thể mở lại. Các thao tác tạo mới và cập nhật cấu hình đang bị khóa theo trạng thái tạm dừng ở trên.
- Dữ liệu cấu hình **không** chứa token, mật khẩu, AppID bí mật; tuyệt đối không gửi thông tin xác thực qua API nội bộ chưa được bảo vệ.
- Phát hành thủ công/đối chiếu HĐĐT hiện vẫn thực hiện qua CUKCUK. `DRAFT` trên POS **không có nghĩa đã phát hành**.

## API nội bộ trong thời gian tạm dừng

| Endpoint | Hành vi hiện tại |
|---|---|
| `GET /api/einvoice/settings` | Đọc metadata, `enabled=false`, thông báo tạm dừng và nguồn phát hành CUKCUK |
| `PUT /api/einvoice/settings` | Từ chối cập nhật với HTTP `409`; cấu hình cũ được giữ nguyên |
| `GET /api/einvoice/orders` | Các đơn đã chốt, trạng thái yêu cầu HĐĐT trong SQLite |
| `GET /api/einvoice/orders/{id}/preview` | Xem khách, món, phụ thu, tổng tiền; cảnh báo tạm dừng và điều kiện còn thiếu |
| `POST /api/einvoice/orders/{id}/request` | Từ chối tạo bản nháp với HTTP `409` |
| `POST /api/sales/orders/{id}/pay` | Thanh toán bình thường khi bỏ qua hoặc đặt `request_einvoice=false`; từ chối với HTTP `409` khi đặt `true` |

Không có endpoint phát hành. Nguồn phát hành `CUKCUK`, `live_enabled=false` và `sandbox_publish_enabled=false` là giá trị bất biến phía server, kể cả khi metadata đã lưu môi trường `PRODUCTION`.

## Tài liệu MISA liên quan

- Cổng API chính: https://developer.misa.vn/products-openapi/MEINVOICE
- Hóa đơn khởi tạo từ máy tính tiền: https://doc.meinvoice.vn/api/Document/InvoicePublishCalculatingMachine.html
- API MISA tính tiền có nội dung `OrgInvoiceData`, `OriginalInvoiceDetail`, `TaxRateInfo`, và `RefID`. Chưa thể sinh bộ dữ liệu pháp lý chuẩn khi thực đơn chưa có quy tắc thuế theo từng món/phụ thu.

## Checklist trước khi triển khai phát hành trực tiếp (phải nghiệm thu riêng)

- [ ] MISA xác nhận API/tenant, mô hình HĐĐT của Ốc 11 (máy tính tiền hay hóa đơn thường), tài khoản sandbox và phương thức xác thực.
- [ ] Kiểm tra mẫu số, ký hiệu, MST người bán, thuế suất *từng mặt hàng/phụ thu*, tiền trước/sau thuế và làm tròn VND.
- [ ] Xây dựng adapter server-side với khóa bí mật được bảo vệ và quyền riêng; không lộ token cho trình duyệt/POS/LAN.
- [ ] Sinh `RefID` ổn định, ghi trạng thái **trước khi gửi**; timeout/mất phản hồi -> `UNKNOWN` và phải tra cứu nhà cung cấp, không gửi lại mù.
- [ ] Kiểm tra chống tạo trùng và xử lý đồng thời; theo dõi mã tra cứu, số hóa đơn, mã CQT, lỗi phát hành.
- [ ] Đối chiếu toàn bộ hóa đơn đã phát hành qua CUKCUK với đơn bán POS; tránh phát hành một đơn hai lần qua hai nguồn.
- [ ] Test mock + sandbox, test Windows portable và nghiệm thu đầu cuối trên dữ liệu giả lập, không dùng hóa đơn thật.
- [ ] Chủ quán xác nhận thời điểm cắt chuyển; bật cơ chế phát hành OC11 theo một thay đổi/PR riêng, có phương án rollback không phát hành trùng.

## Kiểm thử

```bash
python -m pytest backend/tests/test_einvoice.py backend/tests/test_pos.py
python -m pytest backend/tests
cd manager-web
npm install
npm run build
```

Kiểm thử mặc định xác nhận trạng thái tạm dừng, chặn cả hai đường tạo nháp mà không thay đổi dữ liệu và cho phép thanh toán lại không kèm HĐĐT. Các kiểm thử luồng bản nháp cũ bật cờ riêng trong phạm vi test để duy trì khả năng mở lại.

**Chưa nghiệm thu phát hành thật; không merge để thay thế CUKCUK.**

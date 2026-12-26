# Hóa đơn điện tử V2, bản nháp và mô phỏng ngoại tuyến

OC11 lưu hồ sơ yêu cầu để quán xử lý thủ công. Trạng thái **Chờ phát hành** chỉ xác nhận đã lưu bản nháp. OC11 chưa gửi dữ liệu, tra cứu hay xác nhận phát hành với bất kỳ nhà cung cấp nào. Trước khi xuất bên ngoài, cần đối chiếu với hệ thống đang phát hành để tránh xuất trùng.

## Thử hóa đơn máy tính tiền trên máy thu ngân

1. Trong Web quản lý, chọn **Cài đặt → Kết nối HĐĐT → Thử eHoaDon Online**. Không cần bật tiếp nhận HĐĐT, thêm nhà cung cấp hay nhập thông tin thật.
2. Chọn **Thành công → Kiểm tra kết nối mẫu**. Lần đầu thành công, OC11 tạo hồ sơ mô phỏng riêng có MST `MST-MAU`. Không thể sửa hoặc chọn hồ sơ này cho đơn bán.
3. Chọn một trong hai ký hiệu, khách lẻ hoặc công ty mẫu rồi **Tạo hóa đơn mẫu**. Đối chiếu 145.455 đ trước thuế + 14.545 đ thuế = 160.000 đ. Giá và thuế suất 10% chỉ là dữ liệu kiểm thử.
4. Chọn **Gửi thử một hóa đơn**, đối chiếu ID `TEST-…` rồi xác nhận. Bấm **Tra trạng thái**. Khi mô phỏng tiếp nhận thành công, tải PDF hoặc XML mẫu. Các tệp không có giá trị pháp lý.
5. Chọn **Lượt mới** để đổi tình huống. Đóng rồi mở lại cửa sổ để tiếp tục một trong 20 lượt gần nhất. Nếu một tab khác vừa thay đổi lượt thử, bấm **Tải lại**.

| Tình huống khác | Kết quả cần thấy |
|---|---|
| Sai tài khoản hoặc thiếu ký hiệu máy tính tiền | Dừng tại bước kiểm tra, không tạo lượt mới. |
| Mất phản hồi khi tạo | Bấm **Đối soát** để lấy lại ID mẫu trước khi gửi. |
| Mất phản hồi khi gửi | Chỉ đối soát, không gửi lần hai. |
| Cơ quan thuế từ chối | Trạng thái cần kiểm tra, mã 9. Không cho tải chứng từ hoặc gửi lại. |

OC11 lưu lịch sử thử ngay trên máy. Mô phỏng không kết nối ra ngoài, không đọc đơn để lập mẫu và không đổi quỹ, kho hay hồ sơ đang dùng. Tài khoản sandbox của nhà cung cấp, ký số và phát hành từ đơn bán nằm ngoài bản này. Xem [thiết kế và các điểm cần kiểm chứng](einvoice-ehoadon-mtt.md).

## Cài đặt trên máy thu ngân

- Trong **Cài đặt → Hóa đơn điện tử**, nhập thông tin người bán, bật hoặc tắt công tắc và chọn **Lưu thay đổi**. Mặc định tắt cả khi nâng cấp từ bản cũ. Các máy POS dùng chung cơ sở dữ liệu đọc lại trạng thái mỗi lần mở thanh toán.
- Trong **Cài đặt → Kết nối HĐĐT**, thêm hồ sơ theo tên nhà cung cấp, MST, môi trường, loại hóa đơn, mẫu số và ký hiệu. Có thể lưu nhiều hồ sơ. Chỉ hồ sơ chính thức trùng MST người bán mới được chọn cho bản nháp mới. Bỏ chọn trước khi sửa hồ sơ đang dùng.
- Có thể để trống nhà cung cấp. Không nhập mật khẩu, khóa API hoặc token. Chưa có bước kiểm tra tài khoản hay bật phát hành qua API.
- Các thao tác quản lý dùng cùng cơ chế giới hạn trên máy cục bộ như sao lưu. OC11 chưa có xác thực vai trò quản lý riêng. Lịch sử và thông tin người mua chỉ được mở trong Web quản lý trên máy này.

## Thu ngân

1. Chọn tiền mặt, chuyển khoản hoặc ghi nợ như trước. Khi ghi nợ, chọn khách chịu nợ trước khi xác nhận.
2. Nếu công tắc tắt hoặc không lấy được cấu hình, ô **Xuất HĐĐT** ẩn. Khi bật, ô này mặc định bỏ chọn. Thanh toán thường không cần chờ cấu hình, xác thực người mua hay tạo hồ sơ.
3. Nếu khách yêu cầu, tích **Xuất HĐĐT**. Tìm khách để điền sẵn hoặc nhập riêng. Đối với doanh nghiệp, nhập tên, MST và địa chỉ. Thông tin này không thay đổi khách chịu nợ.
4. Chọn **Kiểm tra thông tin**. Xem lại món, phụ thu, số tiền và người nhận trước khi xác nhận. Nếu quản lý vừa tắt chức năng, máy chủ trả 409 và giữ nguyên đơn. Quay lại và bỏ tích nếu muốn thanh toán thường.
5. Nếu cần lập nháp sau khi chốt, vào **Bán hàng → Hóa đơn điện tử → Tạo yêu cầu từ đơn đã chốt**. Danh sách chọn lấy tối đa 500 đơn gần nhất và loại các đơn đã có hồ sơ.

## Tra cứu và dữ liệu

- Vào **Bán hàng → Hóa đơn điện tử** để tìm theo đơn bán, tên khách, MST, số hóa đơn, ngày tạo theo giờ Việt Nam, trạng thái hoặc nhà cung cấp. Mở **Chi tiết** để xem bản chụp hoặc mở đơn bán gốc. Khi tắt vẫn tra cứu được.
- Bán hàng, kho, quỹ và công nợ vẫn dùng nghiệp vụ hiện có. Nếu có yêu cầu, OC11 lưu bản chụp trong cùng giao dịch SQLite với chốt đơn. Lỗi lưu nháp làm cả giao dịch quay lại trạng thái trước khi chốt. Mã yêu cầu giúp xử lý lần gửi lại cùng nội dung. Không ghi thêm doanh thu từ bản nháp.
- Mỗi bản nháp mới trong `electronic_invoices` lưu người bán, người mua, món, phụ thu, tổng tiền, phương thức thanh toán và cấu hình tại thời điểm lập. Đổi nhà cung cấp không chuyển hồ sơ cũ. Sửa đơn gắn cờ cần kiểm tra, hủy đơn hủy nháp. Thu nợ không tạo thêm yêu cầu. Vẫn khóa sửa và xóa đơn đã có ngày phát hành trong OC11.
- `einvoice_integration_settings` lưu lựa chọn chung, `einvoice_connections` lưu cấu hình và `einvoice_logs` lưu sự kiện cục bộ. Sao lưu thư mục dữ liệu trước khi nâng cấp. Database cũ được bổ sung cột mà không xóa dữ liệu. Hồ sơ cũ thiếu bản chụp hiển thị cảnh báo và dùng dữ liệu đơn hiện tại để tham khảo. Không tự chọn kết nối từ tên nhà cung cấp mặc định của phiên bản cũ.
- Giai đoạn sau mới xử lý thuế từng dòng, xác thực nhà cung cấp, đối chiếu kết quả, phát hành và tải hóa đơn. Cần kiểm thử riêng trên môi trường thử nghiệm trước khi chuyển nguồn phát hành.

## Kiểm thử

Chạy `python -m pytest backend/tests` ở thư mục gốc. Trong `manager-web`, chạy `npm ci`, `npm run build`, `node scripts/verify-pos-styles.mjs` và `npm run test:payment-qr` với Chromium của Playwright. Thử nghiệm trên dữ liệu giả, sau đó kiểm tra lại bản Portable với máy in của quán.

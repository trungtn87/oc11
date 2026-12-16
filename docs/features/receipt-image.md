# Gửi ảnh phiếu thanh toán

OC11 tự lưu một tệp PNG trên máy chạy OC11 sau khi thu tiền mặt, nhận chuyển khoản hoặc thu nợ. Ví dụ, đơn BH000001 có ảnh trong `data/hoa-don/OC11-BH000001.png` cạnh cơ sở dữ liệu. Quá trình in giấy hoạt động độc lập. Đây là ảnh phiếu thanh toán, không phát hành hóa đơn điện tử.

## Gửi cho khách

- Trên POS, bấm **Ảnh hóa đơn** kèm mã đơn vừa thu ở thanh trên. Nếu máy in báo lỗi, có thể chọn **Để sau** rồi mở ảnh.
- Kiểm tra mã và số tiền, chọn **Sao chép ảnh** rồi dán bằng Ctrl + V vào Zalo. Nếu trình duyệt không cho sao chép, chọn **Tải ảnh PNG** để đính kèm tệp. OC11 không tự gửi cho khách.
- Để lấy ảnh đơn cũ, vào **Bán hàng → Đơn bán hàng**, bấm mã đơn rồi chọn **Ảnh hóa đơn**. Có thể mở tương tự từ chi tiết đơn trong **Báo cáo → Doanh thu**.

## Dữ liệu và lưu trữ

- Chỉ xuất khi đơn đã thu tiền và còn hiệu lực. Đơn đang mở, đã hủy hoặc còn ghi nợ không có ảnh xác nhận thanh toán.
- Khi sửa đơn đã thanh toán, OC11 thay ảnh tự lưu cùng mã. Khi hủy hoặc chuyển về chưa thanh toán, OC11 gỡ ảnh tự lưu. Các bản đã tải xuống hoặc đã gửi cho khách không thay đổi.
- Ảnh xem và tải được dựng từ dữ liệu đơn hiện tại và cấu hình mẫu phiếu thanh toán hiện tại. Ảnh có bố cục riêng cho điện thoại. Tên quán, địa chỉ, điện thoại, tiêu đề, tùy chọn món, hiển thị đơn giá, phương thức và lời cảm ơn theo mẫu in. Ảnh bỏ ghi chú nội bộ, thông tin khách, giá vốn và tên quỹ.
- Nếu không lưu được tệp, đơn đã thu vẫn giữ nguyên. Kiểm tra dung lượng và quyền ghi thư mục, tải lại ảnh từ chi tiết đơn. Không bấm thanh toán lần nữa. Nếu báo lỗi khi sửa hoặc hủy đơn, kiểm tra và loại bỏ ảnh cũ trước khi sử dụng.
- Sao lưu SQLite không sao lưu thư mục ảnh. Có thể tạo lại ảnh từ đơn đã thu sau khi khôi phục dữ liệu. Nếu cần giữ mẫu ảnh gốc, sao lưu thêm thư mục `data/hoa-don`.

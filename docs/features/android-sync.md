# Đồng bộ Android 1.1 tại quán

## Cập nhật

1. Sao lưu cơ sở dữ liệu trên PC, ghi lại số phiếu chờ trên Android. Giữ nguyên thư mục `data/` và cập nhật cả hai EXE từ cùng bản Portable. Nếu chạy từ mã nguồn, cài lại phụ thuộc bằng `setup-windows.bat`, mở bằng `start-oc11.bat`.
2. Cài đè APK có cùng khóa ký. Không gỡ APK đang có phiếu chờ. Artifact debug chỉ dùng cho máy thử. Bản phát hành cần chạy workflow Build Android APK với lựa chọn release và khóa đã dùng trước đó.
3. Dùng mạng nội bộ tin cậy. Cho OC11 hoạt động trên mạng riêng của Windows. Dịch vụ Android dùng HTTPS TCP 8443 và tìm máy qua mDNS UDP 5353, IPv4 riêng. Cổng 8000 vẫn phục vụ Manager, POS và API cũ chưa có cơ chế ghép máy. Không công khai các cổng ra Internet.
4. Tại PC mở trang quản lý bằng địa chỉ 127.0.0.1, vào **Cài đặt → Kết nối Android → Thêm điện thoại**. QR dùng một lần, hết hạn sau hai phút. Trên Android chọn **Quét mã PC**, xác nhận tên PC. So mã 8 ký tự trên hai màn hình rồi duyệt điện thoại mới. Muốn thu hồi quyền, chọn **Ngắt kết nối** trên PC.
5. Ghép máy chỉ tải danh mục. Kiểm tra lại số phiếu chờ rồi bấm **Đồng bộ với máy tính** để gửi. Không có lịch tự gửi nền.

Khóa máy và danh sách điện thoại nằm trong `data/android-sync/`, tách khỏi bản sao SQLite. Giữ riêng thư mục này, tránh chia sẻ hoặc sao chép cho PC khác chạy song song. Thay khóa làm thay đổi định danh PC. Nếu còn phiếu chờ, khôi phục đúng máy và khóa cũ trước khi đồng bộ. Khi không còn phiếu chờ, người dùng có thể xác nhận ghép lại sau khi kiểm tra PC.

## Xử lý kết quả

| Hiển thị | Thao tác |
| --- | --- |
| Dữ liệu đã cập nhật | Không cần bấm lại. Mã 304 cho biết sáu nhóm dữ liệu vẫn giống bản đã lưu. |
| PC đã nhận nhưng chưa tải được dữ liệu | Bấm **Tải lại dữ liệu**. Lượt này chỉ tải danh mục. Nếu tạo thêm phiếu trong lúc đó, bấm **Đồng bộ** sau khi tải thành công. |
| Chưa rõ PC đã nhận | Không sửa hoặc xóa. Kết nối lại rồi bấm **Thử lại**. App tra biên nhận và chỉ gửi lại đúng mã, đúng nội dung khi PC chưa có phiếu. |
| Cần đối chiếu trên PC | Kiểm tra mã chứng từ, hàng, tiền và quỹ trên PC. Xử lý chênh lệch trước khi chọn **Đối chiếu phiếu** và nhập mã chứng từ. Phiếu được lưu riêng với nhãn đối chiếu thủ công, không gửi lại. Cũng áp dụng cho phiếu cũ chưa có dấu kiểm tra. |
| Cần kiểm lại tồn | Kiểm lại các hàng được báo, tải tồn mới và mở **Sửa → Lấy mốc tồn mới**. Chỉ xác nhận sau khi đối chiếu số thực tế. Lưu và đồng bộ lại. |
| Không thấy PC | PC cắm dây LAN và điện thoại dùng Wi-Fi cần cùng mạng nội bộ, tránh Wi-Fi khách. Sau khi PC đổi IP, bấm **Thử lại**. Nếu vẫn lỗi, trên PC vào **Cài đặt → Kết nối Android → Làm mới**. Trên điện thoại đã ghép, chọn **Nhập IP máy tính**, nhập IP vừa hiển thị rồi bấm **Thử lại**. Địa chỉ chỉ được lưu khi xác minh đúng PC. Nếu IP trực tiếp cũng thất bại, kiểm tra OC11 đang mở, chế độ ngủ và tường lửa TCP 8443 trên mạng riêng. App không gửi qua HTTP dự phòng. |

Trong **Xem lịch sử** trên Android hoặc **Kết nối Android → Làm mới** trên PC, sao chép chi tiết cùng mã lượt. Mỗi bên giữ 20 lượt. Lỗi trước khi kết nối tới PC chỉ hiện trên điện thoại. Nhật ký không chứa nội dung phiếu, khóa hay mã ghép.

## Quy tắc kỹ thuật

- Listener HTTPS riêng, không gắn các API nghiệp vụ cũ. Android so SHA-256 của khóa công khai trong bắt tay TLS, xác minh mã PC và dùng token riêng của điện thoại. PC chỉ lưu băm token. API duyệt chỉ phục vụ trên loopback. Khởi chạy thủ công bằng Uvicorn cần đặt `OC11_ANDROID_SYNC=1` và tắt proxy headers.
- Chỉ một lượt đồng bộ trong tiến trình. Dò `_oc11._tcp` song song với IP đã xác minh, thử tìm lại một lần khi lỗi mạng. Phiếu nhập đi trước phiếu kiểm. Từng chứng từ lưu mã đồng bộ, băm nội dung gốc và mã chứng từ trong cùng giao dịch. Nếu app tắt giữa lúc gửi, trạng thái chờ xác minh được giữ trong SQLite.
- GET `/api/sync/snapshot` dùng một giao dịch đọc và một mốc thời gian. ETag băm nội dung JSON ổn định. Android kiểm tra băm, cấu trúc, mã hàng và lưu toàn bộ sáu nhóm cùng ETag trong một giao dịch. Biên nhận đã lưu không phụ thuộc lượt tải.
- Trên Android, mã trạng thái SQLite lần lượt là 0 chờ gửi, 1 đã nhận, 2 chờ xác minh, 3 xung đột mã, 4 cần kiểm lại tồn, 5 đã đối chiếu thủ công. Nâng cấp từ phiên bản 2 giữ phiếu và cache, chuyển phiếu chưa gửi có lỗi cũ sang 2.

## Nghiệm thu trên máy thử

- Cài đè bằng APK cùng chữ ký khi còn phiếu offline. Kiểm tra số phiếu, nội dung và danh mục. Ghép lần đầu không tạo giao dịch.
- Đổi IP, để máy khác dùng địa chỉ cũ, khởi động lại PC, chặn mDNS rồi quét lại. Chỉ máy đúng khóa nhận phiếu.
- Bấm nhanh 20 lần khi chuyển màn hình. Ngắt Wi-Fi sau khi ghi phiếu, tắt app rồi mở lại và đồng bộ. Kho và quỹ chỉ thay đổi một lần.
- Ngắt lúc tải. Kiểm tra dữ liệu cũ và biên nhận, tải lại. Sửa tồn một mặt hàng trên PC rồi gửi phiếu kiểm nhiều dòng. Toàn bộ phiếu phải được giữ lại đến khi kiểm lại.

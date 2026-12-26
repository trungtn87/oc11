# Khôi phục dữ liệu OC11

## Khôi phục trên máy chạy OC11

1. Dừng bán hàng, nhập kho và đồng bộ từ điện thoại. Đóng các cửa sổ POS. Kiểm tra xem còn đủ dung lượng cho bản chờ, bản trước khôi phục và bản dự phòng cục bộ hay không.
2. Trong Web quản lý, mở **Cài đặt → Sao lưu dữ liệu → Khôi phục dữ liệu** trên máy chạy OC11. Chọn **Làm mới** nếu vừa đồng bộ tệp từ Google Drive.
3. Đối chiếu tên tệp, thời gian sửa, số đơn và ngày của đơn mới nhất. Bảng liệt kê bản mới nhất, bản theo ngày, bản được giữ lại và bản trước nâng cấp trong thư mục sao lưu đang chọn. Nếu cần tìm bản trước nâng cấp tạo khi Drive bị lỗi, kiểm tra thêm `data/backups/`.
4. Chọn **Khôi phục**, đọc cảnh báo, nhập đúng `KHOI PHUC` rồi bấm **Xác nhận khôi phục**. OC11 kiểm tra bản sao và lưu riêng trong `data/restore/pending.db`. Tệp `pending.json` đánh dấu yêu cầu đã sẵn sàng. Có thể chọn **Hủy yêu cầu khôi phục** trước khi đóng ứng dụng.
5. Thoát hẳn OC11 rồi mở lại. Tải lại trang trình duyệt không khởi động lại máy chủ. **Dữ liệu phát sinh sau thời điểm sao lưu sẽ không còn trong cơ sở dữ liệu đang dùng**, kể cả các thay đổi trong lúc chờ khởi động lại.
6. Trước khi bán tiếp, kiểm tra trạng thái khôi phục, đơn cuối, số dư quỹ, tồn kho và ảnh của một đơn đã thu tiền. Giữ bản trước khôi phục cho đến khi đối chiếu xong.

**Ảnh hóa đơn không nằm trong tệp `.db`.** OC11 có thể dựng lại ảnh từ đơn đã thu và mẫu in hiện tại. Muốn giữ ảnh gốc, sao lưu riêng thư mục `data/hoa-don/`. Việc khôi phục không thay thế ảnh đã lưu hay cấu hình `settings.json`.

## Khi có sự cố

- OC11 từ chối tệp hỏng, tệp không phải dữ liệu OC11 và bản có phiên bản schema cao hơn ứng dụng. Kiểm tra SQLite đạt chỉ cho biết cấu trúc tệp hợp lệ. Hãy đối chiếu đúng ngày và số đơn trước khi xác nhận.
- Khi khởi động, OC11 giữ dữ liệu đang dùng trong `oc11_before-restore_<thời gian>.db` ở thư mục sao lưu đã chọn. Bản này dùng để quay lại thủ công. Nếu thư mục không ghi được, ứng dụng giữ database cũ và báo lỗi.
- Nếu khôi phục bị gián đoạn sau khi đã chuẩn bị bản dự phòng, lần khởi động tiếp theo sẽ thử trả lại dữ liệu cũ. Xem thông báo tại **Cài đặt → Sao lưu dữ liệu**. Kiểm tra quyền ghi, dung lượng và kết nối Drive trước khi tạo yêu cầu mới.
- Nếu không mở được ứng dụng, giữ nguyên cả thư mục dữ liệu, kể cả tệp ẩn và thư mục `restore`. Không xóa các tệp SQLite khi OC11 còn chạy.

## Khôi phục thủ công khi không dùng được Web quản lý

1. Thoát OC11 và POS trên tất cả cửa sổ. Kiểm tra trong Task Manager để chắc chắn máy chủ đã dừng. Xác định đúng thư mục dữ liệu và đường dẫn database. Bản Portable mặc định dùng `data/oc11.db` cạnh chương trình. Nếu có cấu hình riêng, kiểm tra `OC11_DATA_DIR` và `OC11_DB_PATH`.
2. Chép toàn bộ thư mục dữ liệu và thư mục sao lưu sang vị trí an toàn khác. Nếu database nằm ngoài thư mục dữ liệu, chép cả `oc11.db`, `oc11.db-wal` và `oc11.db-shm` đi cùng nó nếu có. Tệp WAL có thể chứa giao dịch chưa ghi vào tệp chính.
3. Chọn một bản sao độc lập do OC11 tạo, chẳng hạn bản theo ngày hoặc `oc11_before-restore_*.db`. Chỉ dùng bản từ nguồn tin cậy và phiên bản tương thích. Trên **bản sao** của tệp, dùng công cụ SQLite chạy `PRAGMA quick_check;` và `PRAGMA user_version;`. Chỉ tiếp tục nếu kết quả là `ok` và ứng dụng hỗ trợ phiên bản đó. Đối chiếu thêm `SELECT COUNT(*), MAX(order_time) FROM sales_orders;`. Đóng công cụ SQLite.
4. Chuyển bộ tệp database đang dùng, các tệp đi kèm và thư mục `data/restore` nếu có sang thư mục riêng để tránh áp dụng lại yêu cầu đang chờ. Giữ nguyên bản gốc để có thể quay lại. Chép bản sao đã kiểm tra vào đúng vị trí và đặt đúng tên database. Không ghép WAL hoặc SHM cũ với tệp vừa chép.
5. Mở lại OC11 và đối chiếu dữ liệu như bước 6 ở trên. Nếu sai, thoát hẳn ứng dụng, chuyển các tệp vừa tạo sang nơi khác và trả lại cùng nhau các tệp database ban đầu đã giữ ở bước 4. Không đưa yêu cầu khôi phục cũ trở lại.

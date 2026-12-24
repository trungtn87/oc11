# Sơ đồ và chuyển bàn trên OC11 POS

Mở **Sơ đồ** và chọn khu vực ở cột bên trái. Trên màn hình hẹp, vuốt thanh khu vực theo chiều ngang. Số bên cạnh tên khu vực cho biết số bàn trống trên tổng số bàn. Bàn trắng/xám nhạt còn trống. Bàn xanh đậm chữ trắng đang phục vụ và hiển thị số tiền của đơn. Chạm bàn trống để tạo order như trước.

- **Theo vị trí** hiển thị tọa độ bàn từ Web quản lý. Khu vực đã sắp xếp thủ công ưu tiên chế độ này. Dùng **Dạng lưới** nếu các bàn bị chồng lên nhau. Bật **Chỉ bàn trống** hoặc chuyển bàn sẽ hiển thị dạng lưới. Ô tìm bàn chỉ có ở bước chọn bàn mới khi chuyển bàn.
- Trong **Web quản lý → Cài đặt → Khu vực và bàn**, chạm số chỗ trên bàn để đặt sức chứa. Trong màn hình nhập món, điền **Khách** nếu biết số người. Số 0 nghĩa là chưa khai báo.

## Chuyển toàn bộ đơn

1. Chạm bàn có khách → **Chuyển bàn**. Chỉ áp dụng cho đơn tại bàn đã lưu và đang mở.
2. Chọn khu vực và bàn trống. Bàn hiện tại có ghim màu vàng. Bàn đích có dấu tích trên nền xanh lá đậm. Đổi khu vực hoặc tìm lại sẽ bỏ lựa chọn cũ.
3. Kiểm tra tên khu vực, bàn cũ, bàn mới, mã đơn và tổng. Nếu bàn ít chỗ hơn số khách, chọn lại hoặc xác nhận đã bố trí thêm ghế.
4. Bấm **Xác nhận chuyển bàn**. Sơ đồ mở tại khu vực mới, giải phóng bàn cũ. Nếu đã gửi món, báo vị trí mới cho bếp và phục vụ. Phải in xong phần phiếu bị lỗi một đầu in trước khi chuyển.

**Hoàn tác** trên thông báo thành công chuyển ngược nếu đơn chưa sửa, vẫn đang mở ở bàn mới và bàn cũ còn trống. **Lịch sử chuyển bàn** hiển thị 50 lần gần nhất, kể cả lần hoàn tác. Nếu mất kết nối, làm mới và kiểm tra lịch sử trước khi thử lại.

## Dữ liệu và tích hợp

- [PosTableMap.tsx](../../manager-web/src/PosTableMap.tsx) dùng danh sách bàn đang hoạt động, khu vực và chi tiết đơn từ cùng backend POS. Ghi chú bếp tạm của đơn đã lưu đi theo ID đơn trong phiên trên máy thu ngân.
- [POST /api/sales/orders/{order_id}/move-table](../../backend/app/table_moves.py) nhận `request_id` (UUID), `expected_version`, `from_table_id`, `to_table_id` và `undo_of` nếu hoàn tác. Trả về sự kiện và đơn hiện tại. Cùng mã yêu cầu và nội dung chỉ ghi một lần. GET `/api/sales/table-moves` hỗ trợ `limit` từ 1 đến 100.
- [Khởi tạo SQLite](../../backend/app/database.py) tự thêm `sales_orders.version` mặc định 0 và bảng `sales_order_table_moves` lưu hai đầu di chuyển, tên lúc chuyển, mã đơn, thời gian, phiên bản và liên kết hoàn tác. Sao lưu thư mục data trước khi nâng cấp. Cập nhật cả hai EXE cùng phiên bản.
- Trong khóa gửi bếp và giao dịch `BEGIN IMMEDIATE`, máy chủ kiểm tra trạng thái, phiên bản, bàn nguồn, bàn đích, trạng thái in và điều kiện hoàn tác. Chuyển bàn chỉ đổi `table_id`, `version`, `updated_at` và thêm lịch sử. Chỉ mục duy nhất bảo vệ bàn đang mở. Xung đột trả về HTTP 409. Sao lưu sau khi ghi thành công.
- Giữ mã đơn, khách, thời gian, ghi chú, món, phụ thu, giá, kho, quỹ, phiếu bếp và thanh toán. Không gộp hoặc tách món, không gửi lại món đã in.

## Kiểm tra trước khi dùng tại quán

Chạy `python -m pytest backend/tests`. Trong thư mục manager-web, chạy `npm run build`, `node scripts/verify-pos-styles.mjs` và `npx playwright test`.

Trên Windows, dùng bản dữ liệu thử. Chuyển trong khu và khác khu trên hai máy, kiểm tra tên bàn trùng nhau, tranh bàn, hoàn tác, gửi món bổ sung, tạm tính, thanh toán và đối chiếu kho. Kiểm tra cả hai máy in khi một đầu in mất kết nối. Chưa nghiệm thu tại quán.

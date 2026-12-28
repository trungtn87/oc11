# Tổng quan Web quản lý · đối chiếu #38

## Khảo sát trước khi sửa

Mốc `aabbb0b` sau #111 đã có trang Tổng quan và sáu thẻ phân tích từ #39. Không cần thêm trang quản trị hay bảng dữ liệu.

| Khu vực | Hiện trạng trên main và việc cần làm |
| --- | --- |
| Tổng quan | `App.tsx` mở `Dashboard.tsx`. Có 6 bộ lọc, làm mới, thao tác nhanh, doanh thu, nhập, chi, tổng quỹ. Số thực thu trong kỳ và việc cần xử lý nằm sâu trong thẻ mở rộng. `styles.css` đặt chiều cao thẻ bằng 100%, gây khoảng trống lớn ở khối quỹ và phân tích. `Manager.css` thu menu lên đầu ở 700 px. |
| Bán hàng | `DashboardInsights.tsx` chỉ hiển thị 14 ngày có bán, có thể thiếu đầu kỳ. Doanh thu theo ngày kinh doanh của đơn đã chốt gồm cả ghi nợ. Đã thu của các đơn đó có thể thay đổi sau kỳ. Thực thu tính theo ngày giao dịch, gồm thu nợ cũ. |
| Tài chính | Có số dư từng quỹ, thu và chi thông thường. Chưa hiển thị tiền chuyển nội bộ. Mỗi lần chuyển tạo hai dòng đối ứng, không làm tăng doanh thu hoặc chi phí. |
| Công nợ | Tính nợ khách sau thu từng phần. Tổng nợ nhà cung cấp trong phân tích lấy nguyên giá trị phiếu, khác báo cáo khi đã chi riêng tiền vận chuyển. Không có ngày đến hạn. |
| Kho & chi phí | Phân tích tải lại mọi mặt hàng dù summary có số đếm và cảnh báo. Tổng ước tính của POS gồm cả hàng ngừng dùng có theo dõi, bỏ giá thiếu. Web chỉ định giá hàng đang dùng, theo dõi, tồn dương, phải có đủ giá. Tiền nhập khác giá vốn món bán. |
| Báo cáo | Nút doanh thu bị khóa. Phân tích có lãi gộp, chưa dùng loại chi vận hành đã chọn ở báo cáo lợi nhuận. Chưa có cơ sở tính lãi ròng, hòa vốn, dự báo dòng tiền. |

### Đường dữ liệu và quyền

- `dashboardData.ts` dùng giờ máy chủ, hủy yêu cầu cũ, giữ số cũ cùng kỳ khi làm mới lỗi. `GET /api/dashboard/summary` dùng chung POS, Manager yêu cầu mọi quỹ. `GET /api/dashboard/insights` chỉ dùng trong Manager. Cả hai chịu kiểm tra nguồn của `main.py` và `api_access.py`. Giữ nguyên quy tắc truy cập, không thêm PIN hay quyền mới. Android dùng máy chủ đồng bộ riêng.
- `database.py` lưu `business_day` và chỉ mục ngày cho đơn PAID, phiếu nhập còn hiệu lực, thu chi NORMAL. Đơn OPEN, VOID không thành doanh thu. `actual_received_amount` là lũy kế trên đơn. `fund_transactions` có loại, chiều, nguồn và cờ hủy. `purchase_receipts` liên kết thanh toán theo nguồn hoặc mã cũ. `STOCK_SNAPSHOT` dùng biến động kho và dòng nhập còn hiệu lực đến thời điểm xem.
- `report_queries.py` đã đối soát phụ thu dòng món, giá vốn lưu khi bán, chi vận hành và trả nhà cung cấp. Không phân bổ phụ thu cấp đơn cho món. Báo cáo dùng kỳ tối đa 366 ngày và lưu lựa chọn loại chi trong trình duyệt.
- Đích có sẵn qua `navigation.ts` và `App.tsx` gồm đơn bán, sổ tiền, quỹ, phiếu nhập, tồn kho, cần đặt hàng và các trang báo cáo. Số dư, nợ hiện còn và tồn hiện tại độc lập với kỳ kinh doanh.

### Kiểm chứng ban đầu

41 test Tổng quan và báo cáo đạt. Chạy Chromium với bản build thật, FastAPI và SQLite tạm từ `test_reports.seed`, thêm một dòng chi vận chuyển 30.000 đ cho PN02, hàng tồn âm và các ngày bán để xem biểu đồ. Ngày 12/11/2025 có doanh thu 500.000 đ, đã thu của đơn trong ngày 390.000 đ, thực nhận 890.000 đ gồm 500.000 đ thu đơn cũ. Nợ PN02 trong phân tích là 230.000 đ, báo cáo nhập và summary là 200.000 đ. Không dùng dữ liệu của quán.

## Sau khi nâng cấp

| Khu vực | Thay đổi và cách kiểm tra |
| --- | --- |
| Tổng quan | Giữ bốn chỉ số chính, sáu bộ lọc kỳ, làm mới, thao tác nhanh, phiếu nhập và hoạt động gần đây. Chọn từng cảnh báo trong **Cần xem** để đến phần cần xử lý. Khi làm mới lỗi, trang ghi rõ thời điểm lấy dữ liệu cũ cùng kỳ. Khi doanh thu thay đổi giữa hai lần đọc, trang đề nghị làm mới và tạm ẩn phân tích. |
| Bán hàng | Phân biệt đã thu của đơn trong kỳ với tiền nhận theo ngày giao dịch. Hiển thị thu nợ, tiền mặt và chuyển khoản. Biểu đồ theo ngày có đơn đã chốt, xem 7 ngày mỗi lần, tối đa 366 ngày có đơn gần nhất. **Xem phân tích** mở hai bảng 5 món, theo số lượng và doanh thu. **Đơn bán hàng** mở trang hiện có. |
| Tài chính | Xem số dư từng quỹ theo cấu hình và chênh lệch thu chi thông thường. Chuyển nội bộ chỉ đếm chiều đi của giao dịch còn hiệu lực. Có liên kết tới sổ tiền và quản lý quỹ. |
| Công nợ | Số còn nợ hiện tại của khách và nhà cung cấp gồm mọi kỳ. Dòng bên dưới ghi riêng phần từ chứng từ của kỳ đang chọn. Dùng chung cách trừ tiền đã trả với báo cáo nhập, kể cả phí vận chuyển trả riêng. Có liên kết tới chứng từ bán và nhập. Chưa có hạn thanh toán nên chưa tính quá hạn. |
| Kho & chi phí | Dùng chung lần đọc tồn của summary. Hiện tối đa 5 hàng âm hoặc hết, số hàng cần đặt theo ngưỡng, tiền nhập và tiền đã trả. Nếu tồn dương thiếu giá, trang báo số mặt hàng thiếu giá và ẩn tổng ước tính. **Tồn kho**, **Nhập hàng** và **Cần đặt hàng** dùng các trang có sẵn. |
| Báo cáo | Mở doanh thu, lợi nhuận, thu chi, nhập hàng và tồn kho cùng kỳ hợp lệ. Lãi gộp từng món gồm phụ thu dòng món, phụ thu cấp đơn chỉ vào tổng. Lãi hoạt động ước tính trừ chi vận hành theo loại chi đã chọn trong báo cáo. Thiếu giá vốn hoặc thiếu dòng món thì ẩn lãi kỳ. Có chi chưa phân loại thì ẩn lãi hoạt động. Chưa tính thuế, khấu hao, hòa vốn hoặc dự báo. |

### Đối soát ngày 12/11/2025

Dữ liệu thử nêu trên, dùng lựa chọn chi mặc định. Các giá trị tính bằng đồng.

| Chỉ tiêu | Cách đối chiếu | Kết quả |
| --- | --- | ---: |
| Doanh thu | BH02 400.000 + BH03 ghi nợ 100.000. Bỏ BH04 hủy 60.000 và BH05 đang mở 70.000 | 500.000 |
| Đã thu của đơn trong ngày | BH02 thu thiếu 10.000, BH03 chưa thu | 390.000 |
| Thực thu bán hàng | 390.000 tiền mặt + 500.000 thu BH01 hôm trước qua ngân hàng | 890.000 |
| Chênh lệch thu chi | Thu 890.000 trừ chi PN01 230.000, vận chuyển PN02 30.000 và gas 20.000 | 610.000 |
| Chuyển quỹ | Hai bút toán đối ứng, tách khỏi thu chi | 100.000 |
| Khách còn nợ | BH03, loại đơn đang phục vụ | 100.000 |
| Phải trả nhà cung cấp | PN02 230.000 trừ 30.000 phí vận chuyển đã trả. Tổng quan và báo cáo nhập khớp nhau | 200.000 |
| Tồn hiện tại | 3 kg ốc × 100.000, bỏ biến động năm 2099. Hai hàng hết, một hàng âm, một hàng cần đặt | 300.000 |
| Lãi hoạt động ước tính | Doanh thu 500.000 trừ giá vốn 200.000 và chi gas 20.000. Không trừ lại tiền mua hàng | 280.000 |

### Ảnh trình duyệt và kiểm tra theo kỳ

Hai bản cùng chọn 06–12/11/2025, đã mở **Xem phân tích**. Chiều cao tính bằng px của toàn trang.

| Khung nhìn | Trước | Sau |
| --- | --- | --- |
| Desktop 1440 × 970 | [6.707 px](before-1440-expanded.png) | [2.146 px](after-1440-expanded.png) |
| Điện thoại 390 × 844 | [6.216 px](before-390-expanded.png) | [4.016 px](after-390-expanded.png) |

- Chromium chạy bản build qua FastAPI và SQLite tạm ở chiều rộng 320, 390, 768, 1024 và 1440 px. Trang vừa chiều ngang khi đóng và mở phân tích. Cả năm lần bấm **Xem lợi nhuận** đều mở đúng kỳ. Tám đơn có doanh thu 2.530.000 đ, giá vốn 1.061.000 đ và chi vận hành 20.000 đ. Hai trang cùng hiện 1.449.000 đ lãi ước tính.
- Ở 390 px, đã kiểm tra cả năm nút báo cáo với ngày 12/11/2025. Mỗi lần mở đều gửi đúng ngày và loại báo cáo, nhận HTTP 200 và hiển thị số đã đối soát trong bảng trên. Khi chọn kỳ dài hơn 366 ngày, các nút báo cáo bị vô hiệu hóa và có hướng dẫn đổi kỳ.
- Trước đây, mở phân tích gọi thêm `/inventory/stock?tracking=TRACKED`. Bản mới chỉ lấy hai phản hồi tổng hợp `summary` và `insights` cho kỳ đã chọn. Máy chủ xếp hạng món trước khi gửi kết quả. Kiểm thử 366 ngày dùng SQLite ở chế độ chỉ đọc.
- Có thể chạy riêng `python -m pytest backend/tests/test_dashboard.py backend/tests/test_reports.py` từ gốc và `npx playwright test e2e/dashboard.spec.ts e2e/order-pages.spec.ts e2e/reorder.spec.ts` trong `manager-web`. Các bài này kiểm tra cả trường hợp lỗi, thay đổi doanh thu giữa hai lần đọc, thiếu giá vốn và thay đổi loại chi.

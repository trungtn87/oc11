# Báo cáo trong Ốc 11 Manager

Mở **OC11.exe**, vào [web quản lý tại quán](http://127.0.0.1:8000/) rồi chọn **Báo cáo** ở thanh bên. Dữ liệu lấy từ SQLite của máy chạy OC11. Trước khi nâng cấp, đóng OC11 và sao lưu cả thư mục `data`. Giữ nguyên thư mục này khi cập nhật hai tệp chạy Windows.

## Giờ kết ngày kinh doanh

Trên máy thu ngân, vào **Cài đặt → Ngày kinh doanh**. Mặc định quán chuyển ngày lúc **00:00** theo giờ Việt Nam. Có thể chọn đến **08:00**, chính xác đến phút, rồi bấm **Lưu giờ kết ngày**.

Nếu chọn **04:00**, một ngày kinh doanh kéo dài từ 04:00 đến ngay trước 04:00 hôm sau. Đơn mở lúc 23:20 và thanh toán lúc 00:15 nằm trong cùng ngày. Nếu thanh toán lúc 04:00, doanh thu vẫn thuộc ngày mở đơn, còn tiền vào quỹ thuộc ngày mới. Quy tắc này cũng áp dụng cho phiếu nhập, sổ quỹ, Tổng quan, Chốt ngày và báo cáo xuất cho Gemini.

Chứng từ có sẵn khi nâng cấp giữ ngày cũ. Đổi giờ kết ngày chỉ áp dụng cho chứng từ mới và chứng từ được sửa thời điểm. Khi đổi quỹ hoặc sửa số tiền, phiếu thay thế giữ ngày của phiếu gốc. Các biên bản đã lưu giữ nguyên. Nên đổi giờ sau khi đối chiếu xong ca.

Sổ S1a-HKD và chấm công vẫn theo ngày lịch từ 00:00. Tồn kho vẫn tính theo thời điểm phát sinh thực tế.

## Giảm hoặc hủy món sau khi gửi bếp

Trong **Thực đơn → Cấu hình in bếp**, tùy chọn **Tự động in phiếu giảm món sau khi gửi bếp** mặc định bật. Khi lưu đơn đang phục vụ, bếp nhận phiếu **GIẢM MÓN** cho những phần đã gửi mà khách bỏ. Phiếu kiểm đồ liệt kê cả món không cần chế biến. Hủy cả đơn vẫn dùng phiếu hủy toàn bộ.

Nếu máy in lỗi, kiểm tra giấy và kết nối rồi lưu đơn hoặc bấm **Gửi bếp** để thử lại. Máy đã in thành công không in lại cùng phiếu. Sau khi báo giảm từ 5 phần xuống 1 phần, nếu khách gọi lên 3 phần thì lần gửi tiếp theo chỉ in thêm 2 phần.

Mở **Bán hàng → Đơn bán hàng**, bấm mã đơn để xem **Lịch sử sửa đơn**. Vào **Báo cáo → Giảm/hủy món** để lọc theo ngày kinh doanh lúc sửa hoặc hủy. Báo cáo cộng số lượng theo món và kiểu chế biến, kể cả khi tắt in phiếu giảm. Lịch sử trước khi nâng cấp chưa có chi tiết món nên không được tính vào báo cáo này.

## Thu nợ và đối chiếu thực thu

Vào **Bán hàng → Đơn bán hàng**, lọc **Ghi nợ** và chọn **Thu nợ**. Hộp thoại điền sẵn số còn nợ. Nếu khách chỉ trả một phần, nhập số tiền lần này và chọn quỹ nhận tiền. Ví dụ, đơn 300.000 đ thu lần đầu 100.000 đ thì lần sau mặc định thu 200.000 đ. Mỗi lần thu có một phiếu riêng trong chi tiết đơn. Hủy hoặc mở lại đơn sẽ đảo tất cả phiếu thu còn hiệu lực tại từng quỹ.

Trên máy thu ngân, vào **Cài đặt → Thanh toán** để đặt mức thu thiếu tối đa cho lần thanh toán trực tiếp. Để trống là không giới hạn theo mặc định. Nhập **0** nếu phải thu đủ. Nếu khách trả thiếu quá mức cho phép, chọn **Ghi nợ** rồi thu phần khách đã trả trong Web quản lý.

Mở **Báo cáo → Doanh thu → Đơn thu lệch** để đối chiếu theo ngày bán. Số âm là thu thiếu, số dương là thu thừa. Đơn cũ đã tất toán giữ nguyên trạng thái. Đơn đang trả nợ từng phần chỉ ghi nhận phần còn nợ, không tính thành chênh lệch.

## Chốt ngày

1. Kiểm tra ngày trên máy chủ và chọn ngày cần đối chiếu. Gửi hết phiếu từ điện thoại. Nếu còn đơn mở đến hết ngày đã chọn, kể cả đơn từ hôm trước hoặc đơn mang về, nút lưu sẽ bị khóa. Xem mã đơn, bàn, khu vực và giờ mở trong cảnh báo. Thanh toán hoặc hủy từng đơn trên POS rồi chọn **Tải lại**.
2. Đối chiếu doanh thu theo ngày bán với tiền thực vào quỹ. **Trong đó thu nợ bán hàng** là một phần của tiền bán thu trong ngày, kể cả khi khách trả ngay trong ngày ghi nợ. Đơn mở trước nửa đêm rồi thanh toán sau nửa đêm vẫn là **Bán hàng** nếu chưa ghi nợ. Tiền thực chi có thể là thanh toán cho phiếu nhập ngày trước.
3. Đếm từng quỹ tiền mặt đang dùng, nhập cả số 0 nếu quỹ trống. Các tài khoản ngân hàng có thể để trống nếu chưa đối chiếu. Số cuối ngày bằng đầu ngày cộng thu, trừ chi, cộng chuyển ròng và các bút toán đầu kỳ hoặc cân đối trong ngày. Số lệch bằng thực tế trừ cuối ngày.
4. Xem **Sổ thu chi trong ngày** để tìm chứng từ. Khi có lệch, ghi lý do trước khi lưu. Chọn **Lưu chốt ngày** rồi xác nhận. Ngày chuyển sang trạng thái **Đang chốt** và giao dịch của ngày đó bị khóa. Việc lưu biên bản giữ nguyên số dư và không tạo phiếu.
5. Mở **Lịch sử chốt** để đối chiếu các bản đã lưu. Nếu số tổng hợp thay đổi, tải lại, kiểm đếm lại và lưu bản mới. Các khoản nợ của đơn hoặc phiếu trong ngày được tính theo tình trạng lúc xem, nên việc thu hoặc trả nợ muộn cũng có thể làm thay đổi bản đối chiếu.

Với phiếu thu cũ chưa lưu loại thanh toán, báo cáo giữ cách tính trước đây. Nếu ngày thu tiền sau ngày mở đơn, phiếu vẫn được tính là **Thu nợ bán hàng**. Sửa số tiền hoặc đổi quỹ nhận tiền giữ nguyên cách phân loại của phiếu gốc.

### Mở lại ngày đã chốt

1. Vào **Báo cáo → Chốt ngày**, chọn đúng ngày ghi trong thông báo khóa sổ. Chọn **Mở lại ngày**, nhập lý do rồi chọn **Xác nhận mở lại**. Nếu một người khác đã thay đổi trạng thái, tải lại để kiểm tra biên bản mới nhất.
2. Khi thấy **Đã mở lại**, thực hiện giao dịch còn thiếu. Với bàn bị kẹt qua đêm, mở lại ngày bắt đầu đơn rồi thanh toán trên POS. Với phiếu nhập bị từ chối, đồng bộ lại chính phiếu đang chờ trên điện thoại để tránh nhập trùng.
3. Chọn **Tải lại**, kiểm đếm lại và **Lưu lần chốt mới** để khóa lại ngày. Trong **Lịch sử chốt**, chọn biên bản có nhãn **Đã mở lại** để xem thời điểm và lý do. Các biên bản cũ được giữ nguyên.

## Xem báo cáo theo kỳ

Mặc định xem bảy ngày đến hôm nay. Chọn nhanh hoặc kéo khoảng ngày, tối đa 366 ngày. Kỳ trước dài bằng kỳ hiện tại và kết thúc vào ngày liền trước. Chọn thẻ số liệu để xem cách tính. Chọn điểm biểu đồ hoặc nhóm cơ cấu để xem chi tiết. Lọc bảng không làm đổi tổng kỳ. CSV lấy tất cả các trang đang lọc. Bản in gồm tổng hợp và trang bảng đang xem.

| Mục | Cách đọc |
| --- | --- |
| Doanh thu | Theo ngày đơn đã chốt, gồm cả ghi nợ. Thực nhận và nợ còn lại tính đến lúc xem. Chênh lệch thực nhận được tách riêng. Chọn món để tìm đơn và giao dịch liên kết. |
| Tồn kho | Tồn cuối theo biến động đến hết ngày, theo đơn vị quy đổi của từng hàng. Giá trị ước tính theo giá nhập gần nhất đến cuối kỳ cho tồn dương có giá. Biểu đồ chỉ gộp kg. Xem hàng âm, hết và thiếu giá tại **Cần kiểm tra**. |
| Nhập hàng | Theo ngày nhập và phiếu còn hiệu lực. Tổng nhập gồm hàng và vận chuyển. Mở phiếu để xem từng khoản chi kể cả khi trả sau. Dòng chi cũ gộp hai khoản được giữ nguyên. |
| Thu chi | Theo ngày giao dịch thực tế. Loại phiếu hủy, chuyển nội bộ, đầu kỳ và cân đối. Chọn quỹ để đối chiếu. |
| Lợi nhuận | Lãi gộp bằng doanh thu trừ giá vốn đã lưu khi bán. Lãi ước tính trừ thêm vận chuyển theo ngày nhập và chi vận hành theo ngày chi. Thiếu giá vốn hoặc thiếu dòng món sẽ ẩn kết quả lãi của kỳ. |

Trong **Lợi nhuận → Loại chi vận hành**, kiểm tra các loại chi được tính. Mặc định lấy chi thông thường có phân loại, loại trừ giao dịch gắn với nhập hàng, bán hàng và thanh toán nhà cung cấp. Chọn các loại phù hợp và lưu trên trình duyệt đang dùng. Chi không có loại được cảnh báo. Không tự trừ lại tiền mua hàng, không tự phân bổ chi phí tháng, khấu hao hay thuế. Vận chuyển ghi riêng trên phiếu nhập được trừ một lần, tránh tạo thêm phiếu chi thủ công trùng khoản này.

## Sổ kế toán đầu ra (S1a-HKD)

Vào **Báo cáo → Sổ S1a-HKD** để lập **Sổ doanh thu bán hàng hóa, dịch vụ (Mẫu số S1a-HKD)** theo Thông tư **152/2025/TT-BTC**, phù hợp với hộ kinh doanh dưới ngưỡng 1 tỷ đồng/năm.

- Chỉ đọc các đơn `PAID` từ POS; **không sửa** `sales_orders`, không làm lệch **Chốt ngày**, **Sổ quỹ**, **Tồn kho** hay báo cáo doanh thu nội bộ.
- Tab **Chọn lọc đơn**: Mặc định mọi đơn `PAID` vào sổ (`INCLUDE`). Dùng ô tìm kiếm (hỗ trợ tìm không dấu theo mã đơn, khách hàng, ghi chú hoặc **tên món bán kèm**) để lọc và bật/tắt hoặc chọn nhiều đơn bấm **Loại khỏi sổ** kèm lý do.
- Tab **Sổ S1a-HKD**: Hỗ trợ **Gộp theo ngày** hoặc **Chi tiết theo đơn**, nhấn vào một ngày để chuyển nhanh sang danh sách đơn ngày đó. Nút **In S1a-HKD** in sạch khổ A4 dọc; **Xuất CSV** có cả bản S1a-HKD (`A, B, 1`) và bảng đối chiếu từng đơn.
- Tab **Cài đặt & Lịch sử chốt**: Nhập tên hộ kinh doanh, mã số thuế, địa điểm kinh doanh, người đại diện, ngưỡng doanh thu năm theo dõi (mặc định 1.000.000.000 đ) và bật/tắt hiển thị phần **Chọn lọc đơn**. Bấm **Chốt sổ** để lưu bản chụp cố định phục vụ lưu trữ tối thiểu 5 năm.

## Kiểm thử

Chạy `python -m pytest backend/tests/test_reports.py` từ thư mục dự án. Bộ kiểm thử dùng SQLite tạm, đối chiếu Dashboard, nợ khác ngày, chi gộp và chi tách, tồn lịch sử, thiếu giá vốn, lọc bảng, lưu đồng thời và lịch sử chốt. Chạy `npm run build` trong `manager-web` trước khi đóng gói.

Để kiểm tra giao diện sau khi build, cài thêm Playwright cho Python và Chromium bằng `python -m pip install playwright` rồi `python -m playwright install chromium`. Từ thư mục gốc chạy `python -m backend.scripts.check_reports_ui`. Lệnh dùng cơ sở dữ liệu tạm và cổng cục bộ riêng. Có thể đặt `OC11_TEST_CHROMIUM` trỏ tới tệp chạy Chromium có sẵn.

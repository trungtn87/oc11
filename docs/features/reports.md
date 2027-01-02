# Báo cáo trong Ốc 11 Manager

Mở **OC11.exe**, vào [web quản lý tại quán](http://127.0.0.1:8000/) rồi chọn **Báo cáo** ở thanh bên. Dữ liệu lấy từ SQLite của máy chạy OC11. Trước khi nâng cấp, đóng OC11 và sao lưu cả thư mục `data`. Giữ nguyên thư mục này khi cập nhật hai tệp chạy Windows.

## Giờ kết ngày kinh doanh

Trên máy thu ngân, vào **Cài đặt → Ngày kinh doanh**. Mặc định quán chuyển ngày lúc **00:00** theo giờ Việt Nam. Có thể chọn đến **08:00**, chính xác đến phút, rồi bấm **Lưu giờ kết ngày**.

Nếu chọn **04:00**, một ngày kinh doanh kéo dài từ 04:00 đến ngay trước 04:00 hôm sau. Đơn mở lúc 23:20 và thanh toán lúc 00:15 nằm trong cùng ngày. Nếu thanh toán lúc 04:00, doanh thu vẫn thuộc ngày mở đơn, còn tiền vào quỹ thuộc ngày mới. Quy tắc này cũng áp dụng cho phiếu nhập, sổ quỹ, Tổng quan, Chốt ngày và báo cáo xuất cho Gemini.

Chứng từ có sẵn khi nâng cấp giữ ngày cũ. Đổi giờ kết ngày chỉ áp dụng cho chứng từ mới và chứng từ được sửa thời điểm. Khi đổi quỹ hoặc sửa số tiền, phiếu thay thế giữ ngày của phiếu gốc. Các biên bản đã lưu giữ nguyên. Nên đổi giờ sau khi đối chiếu xong ca.

Sổ S2a-HKD và chấm công vẫn theo ngày lịch từ 00:00. Tồn kho vẫn tính theo thời điểm phát sinh thực tế.

## Giảm hoặc hủy món sau khi gửi bếp

Trong **Thực đơn → Cấu hình in bếp**, tùy chọn **Tự động in phiếu giảm món sau khi gửi bếp** mặc định bật. Khi lưu đơn đang phục vụ, bếp nhận phiếu **GIẢM MÓN** cho những phần đã gửi mà khách bỏ. Phiếu kiểm đồ liệt kê cả món không cần chế biến. Hủy cả đơn vẫn dùng phiếu hủy toàn bộ.

Nếu máy in lỗi, kiểm tra giấy và kết nối rồi lưu đơn hoặc bấm **Gửi bếp** để thử lại. Máy đã in thành công không in lại cùng phiếu. Sau khi báo giảm từ 5 phần xuống 1 phần, nếu khách gọi lên 3 phần thì lần gửi tiếp theo chỉ in thêm 2 phần.

Mở **Bán hàng → Đơn bán hàng**, bấm mã đơn để xem **Lịch sử sửa đơn**. Vào **Báo cáo → Giảm/hủy món** để lọc theo ngày kinh doanh lúc sửa hoặc hủy. Báo cáo cộng số lượng theo món và kiểu chế biến, kể cả khi tắt in phiếu giảm. Lịch sử trước khi nâng cấp chưa có chi tiết món nên không được tính vào báo cáo này.

## Thu nợ và đối chiếu thực thu

Vào **Bán hàng → Đơn bán hàng**, lọc **Ghi nợ** và chọn **Thu nợ**. Hộp thoại điền sẵn số còn nợ. Nếu khách chỉ trả một phần, nhập số tiền lần này và chọn quỹ nhận tiền. Ví dụ, đơn 300.000 đ thu lần đầu 100.000 đ thì lần sau mặc định thu 200.000 đ. Mỗi lần thu có một phiếu riêng trong chi tiết đơn. Hủy hoặc mở lại đơn sẽ đảo tất cả phiếu thu còn hiệu lực tại từng quỹ.

Trên Web quản lý, nhập **Tiền thực thu** hoặc **Thu thêm lần này** theo số đồng nguyên. Ví dụ, nhập `50000`, `50.000` hoặc `50 000` để thu 50.000 đ. Nếu xóa số tiền điền sẵn hoặc dán số như `50.000,00`, bạn cần nhập lại trước khi xác nhận thu. Với đơn miễn phí, giữ số `0` trong ô.

Trên máy thu ngân, vào **Cài đặt → Thanh toán** để đặt mức thu thiếu tối đa cho lần thanh toán trực tiếp. Để trống là không giới hạn theo mặc định. Nhập **0** nếu phải thu đủ. Nếu khách trả thiếu quá mức cho phép, chọn **Ghi nợ** rồi thu phần khách đã trả trong Web quản lý.

Mở **Báo cáo → Doanh thu → Đơn thu lệch** để đối chiếu theo ngày bán. Số âm là thu thiếu, số dương là thu thừa. Đơn cũ đã tất toán giữ nguyên trạng thái. Đơn đang trả nợ từng phần chỉ ghi nhận phần còn nợ, không tính thành chênh lệch.

## Xóa đơn bán trên Web quản lý

Chọn **Xóa** trong danh sách hoặc **Xóa đơn** trong chi tiết. Kiểm tra trạng thái, tổng tiền, số phiếu thu sẽ đảo, công nợ sẽ giảm và phần nguyên liệu hoàn kho. Việc đảo phiếu thu chỉ điều chỉnh sổ quỹ trong OC11. Quán tự đối chiếu tiền thực tế với khách.

Nếu POS hoặc người khác vừa thu tiền, thu nợ hay sửa đơn, OC11 từ chối lệnh xóa theo phiên bản cũ và tải lại dữ liệu. Kiểm tra đơn mới nhất trước khi quyết định có xóa tiếp hay không. OC11 không tự gửi lại lệnh xóa.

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

## Sổ kế toán đầu ra (S2a-HKD)

Vào **Báo cáo → Sổ S2a-HKD** để lập Sổ doanh thu bán hàng hóa, dịch vụ (Mẫu số S2a-HKD, Điều 5 Thông tư 152/2025/TT-BTC) áp dụng cho hộ kinh doanh nộp thuế GTGT và TNCN theo tỷ lệ % trên doanh thu. **Doanh thu trên sổ lấy từ hóa đơn điện tử chính thức đã xuất** (`status = 'ISSUED'`, không phải DEMO), gồm hóa đơn phát hành qua Mắt Bão và hóa đơn MISA nhập vào OC11, ghi theo ngày hóa đơn. Đơn đã chốt bán nhưng chưa có hóa đơn không vào sổ. Số đơn và số tiền này luôn hiện trên trang, bản in, CSV đối chiếu và bản chốt để xử lý trước khi chốt sổ. Đơn chưa có hóa đơn được xếp kỳ theo ngày bán. Thao tác chọn lọc chỉ ảnh hưởng đến sổ S2a-HKD. Dữ liệu bán hàng, tồn kho, sổ quỹ, chốt ngày và báo cáo doanh thu nội bộ giữ nguyên.

### Ngưỡng doanh thu và thuế suất

Trong **Cài đặt & Lịch sử chốt**, cấu hình nhóm ngành nghề (mặc định **Dịch vụ ăn uống**), thuế suất GTGT (mặc định **3%**), thuế suất TNCN (mặc định **1,5%**) và ngưỡng theo dõi năm (mặc định **3.000.000.000 đ**). OC11 so sánh ngưỡng với **tổng doanh thu POS từ ngày 01/01 đến ngày cuối kỳ đang xem**, tính theo ngày bán và gồm cả đơn đã loại. Từ 80% đến dưới 100% ứng dụng cảnh báo sắp đạt ngưỡng. Từ 100% trở lên ứng dụng báo đã đạt hoặc vượt ngưỡng (mốc chuyển sang nhóm 4 sổ S2b–S2e). Cảnh báo ghi cả bốn số lũy kế gồm tổng POS, số vào sổ, số đã loại và số chưa có hóa đơn.

Ví dụ với ngưỡng 1 tỷ đồng, doanh thu POS 1,1 tỷ đồng và 200 triệu đồng đã loại, sổ ghi 900 triệu đồng. Tỷ lệ theo dõi là 110% và trạng thái là `EXCEEDED`. Số thuế GTGT và TNCN trên sổ là ước tính theo tỷ lệ % cấu hình (ghi chú rõ phần miễn TNCN 500 triệu đ/năm khi theo dõi lũy kế). Chủ quán cần xác nhận ngưỡng, thuế suất và từng trường hợp loại đơn với kế toán. Ứng dụng không tự quyết định nghĩa vụ thuế hay đơn nào được phép loại.

### Chọn lọc và đối chiếu

- Mặc định mọi đơn đã có hóa đơn chính thức đều vào sổ. Lọc **Chưa có HĐ** để xem các đơn còn thiếu hóa đơn. Trong **Chọn lọc đơn**, tìm theo mã đơn, khách, ghi chú hoặc tên món. Tắt công tắc của một đơn hoặc chọn nhiều đơn rồi bấm **Loại khỏi sổ**. Nhập lý do từ 5 đến 300 ký tự. Khoảng trắng đầu và cuối không tính vào độ dài tối thiểu.
- **Thiếu lý do** lọc các đơn đã loại có lý do trống hoặc ngắn hơn 5 ký tự. Sửa lý do ngay tại dòng đơn rồi bấm dấu tích. Quyết định cũ vẫn có hiệu lực khi chưa bổ sung.
- **Lịch sử** trên mỗi dòng hiển thị thay đổi mới nhất trước, gồm thời điểm, quyết định và lý do. Khi đưa đơn trở lại sổ, có thể để trống ghi chú. Mỗi thay đổi được lưu cùng giao dịch với quyết định. Với dữ liệu trước nâng cấp, chỉ quyết định cuối cùng còn lưu được đánh dấu **Trước nâng cấp**. Không thể khôi phục các thay đổi đã bị xóa trước đó.
- Tắt **Hiển thị phần Chọn lọc đơn** chỉ ẩn tab. Muốn sửa lý do hoặc xem lịch sử, bật lại trong **Cài đặt & Lịch sử chốt**. Số đơn và tổng tiền đã loại vẫn hiện trên trang, bản in, cuối CSV đối chiếu và bản chốt.
- Trong **Sổ S2a-HKD**, chọn **Gộp theo ngày** hoặc **Chi tiết theo đơn**. Dùng **In S2a-HKD** để in A4 dọc và **Xuất CSV** để lấy sổ (4 cột theo mẫu S2a-HKD: Số hiệu, Ngày tháng, Diễn giải, Số tiền) hoặc bảng đối chiếu từng đơn (kèm cột Số HĐĐT).
- Bấm **Chốt sổ** để lưu bản cố định. **Xem / In lại** dùng số liệu và mã mẫu sổ tại thời điểm chốt (giữ nguyên các bản chốt S1a-HKD cũ), kể cả khi quyết định hay ngưỡng đã thay đổi sau đó. Nếu cần ghi nhận thay đổi, lập bản chốt mới.

## Kiểm thử

Chạy `python -m pytest backend/tests/test_reports.py backend/tests/test_tax_ledger.py` từ thư mục dự án. Bộ kiểm thử dùng SQLite tạm, đối chiếu Dashboard, nợ khác ngày, chi gộp và chi tách, tồn lịch sử, thiếu giá vốn, lọc bảng, lưu đồng thời và lịch sử chốt. Chạy `npm run build` trong `manager-web` trước khi đóng gói.

Để kiểm tra giao diện sau khi build, cài thêm Playwright cho Python và Chromium bằng `python -m pip install playwright` rồi `python -m playwright install chromium`. Từ thư mục gốc chạy `python -m backend.scripts.check_reports_ui`. Lệnh dùng cơ sở dữ liệu tạm và cổng cục bộ riêng. Có thể đặt `OC11_TEST_CHROMIUM` trỏ tới tệp chạy Chromium có sẵn.

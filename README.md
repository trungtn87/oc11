# OC11 — Hệ thống quản lý Quán Ốc 11

OC11 là hệ thống quản lý nội bộ theo mô hình local-first: quản lý hàng hóa, nhập hàng, kho, thực đơn, bán hàng/POS và thu chi trên máy tính Windows; hỗ trợ nhập hàng và kiểm kho offline trên Android.

## 1. Trạng thái chức năng

Bảng dưới đây phản ánh các thành phần đã có trong mã nguồn nhánh `main`, không đồng nghĩa với việc tất cả đã được nghiệm thu hoặc LOCK.

| Phân hệ | Phạm vi hiện có |
| --- | --- |
| Đăng nhập | Mỗi tài khoản dùng một mã PIN 6 số riêng. Quản lý cấp quyền và PIN tại máy thu ngân. |
| Tổng quan | Manager và POS dùng chung [/api/dashboard/summary](docs/features/dashboard.md) để đọc số liệu bán hàng, nhập hàng, quỹ và tồn kho. Manager chọn kỳ, POS xem hôm nay. |
| Hàng hóa & kho | Danh sách hàng hóa, nhóm hàng, đơn vị tính, quy đổi, theo dõi tồn, đối chiếu và kiểm kho, lịch sử biến động, kho tiêu thụ và gợi ý đặt hàng. |
| Nhập hàng | Nhà cung cấp, phiếu nhập, [trả nợ gộp](docs/features/purchase-debt.md), dữ liệu giá nhập và mặc định nhập hàng. |
| Thực đơn & Cost | Nhóm thực đơn, món ăn, nguyên liệu, kiểu chế biến, định lượng/công thức và cảnh báo cost. |
| Bán hàng | POS, đơn bán hàng, khách hàng, [sơ đồ và chuyển bàn](docs/features/pos-table-transfer.md), phụ thu, thanh toán, hủy đơn và xử lý ảnh hưởng đến kho/quỹ. |
| In ấn POS | [Tự lưu và sao chép ảnh phiếu thanh toán](docs/features/receipt-image.md). Gửi bếp, in bổ sung theo thay đổi món, in thanh toán/tạm tính/hủy, tùy chọn QR chuyển khoản trên phiếu tạm tính, cấu hình máy in Windows và mẫu in. |
| Thu chi | Quỹ tiền mặt, tài khoản ngân hàng, sổ tiền mặt/sổ tiền gửi, loại thu chi. |
| Hóa đơn điện tử | [Bật/tắt nhận yêu cầu, lưu nháp khi chốt đơn, tra cứu lịch sử và quản lý kết nối riêng](docs/features/einvoice.md). Mặc định tắt. |
| Android | Nhập hàng đi chợ, kiểm kho offline, lưu phiếu cục bộ và đồng bộ thủ công với máy chủ OC11. |
| Cài đặt | Tài khoản, phân quyền, mã PIN, khu vực/bàn, Android, sao lưu, định lượng, hóa đơn điện tử và kết nối HĐĐT. Cấu hình in trong quản lý/POS. |
| [Báo cáo](docs/features/reports.md) | Chốt ngày theo quỹ, doanh thu, tồn kho, nhập hàng, thu chi và lợi nhuận ước tính. Xem chứng từ, so sánh kỳ, in và xuất CSV trong Manager. |

### Đăng nhập bằng PIN và phân quyền

1. Lần đầu sau khi cài đặt hoặc nâng cấp, chủ quán mở **Web quản lý trên máy thu ngân**, nhập tên và đặt PIN quản lý gồm đúng 6 chữ số. Xác nhận lại mã rồi bấm **Tạo và đăng nhập**. Hãy hoàn tất bước này trước khi giao máy cho nhân viên. OC11 không có mã mặc định.
2. Mở **Cài đặt → Tài khoản & PIN → Thêm tài khoản**. Nhập tên, chọn quyền rồi nhập PIN hoặc bấm **Tạo ngẫu nhiên**. Ghi lại mã để giao riêng cho từng người trước khi lưu. Mã có thể bắt đầu bằng số 0. Mỗi mã chỉ dùng cho một tài khoản, kể cả khi tài khoản đó đang khóa.
3. Lần sau, nhập PIN bằng bàn phím của thiết bị. Khi nhập đủ 6 số, OC11 tự đăng nhập vào tài khoản tương ứng. Trước khi bàn giao ca, lưu đơn rồi chọn **Đăng xuất** ở góc trên bên phải Web quản lý hoặc trong **Menu** của POS.

| Quyền | Thao tác |
| --- | --- |
| Quản lý | Dùng Web quản lý và toàn bộ POS, bao gồm hủy và mở lại đơn, xem quỹ, giá vốn, báo cáo và quản lý nhân viên. Cấp tài khoản, đổi quyền, sao lưu và các thao tác giới hạn tại máy thu ngân vẫn cần thực hiện trên máy đó. |
| Thu ngân | Vào thẳng sơ đồ bàn POS. Xem và sửa đơn đang phục vụ, chuyển bàn, thêm khách, gửi bếp, in tạm tính, thu tiền, ghi nợ, nhận yêu cầu hóa đơn và in hóa đơn trong ngày. Việc hủy đơn, thu nợ cũ, chấm công, điều chuyển quỹ, nhập hàng và cài đặt cần quản lý. |

**Đổi quyền.** Trên Web quản lý ở máy thu ngân, mở **Cài đặt → Tài khoản & PIN → Chỉnh sửa**, chọn **Thu ngân** hoặc **Quản lý** rồi bấm **Lưu thay đổi**. Để trống **Mã PIN mới** để giữ mã cũ. OC11 thu hồi mọi phiên của tài khoản vừa sửa. Người dùng nhập lại PIN để dùng quyền mới.

**Quên PIN hoặc khóa tài khoản.** Trong cùng cửa sổ, quản lý có thể cấp lại mã hoặc tắt **Cho phép đăng nhập**. Mỗi quản lý có thể đổi PIN của mình nhưng không thể tự khóa hoặc hạ quyền. Hãy giữ an toàn mã quản lý hoặc cấp thêm một tài khoản quản lý tin cậy để có thể đặt lại mã khi cần. Hồ sơ chấm công và tài khoản đăng nhập được quản lý riêng.

**Phiên sử dụng.** Các tab dùng chung phiên trên cùng trình duyệt và địa chỉ máy chủ. Phiên kéo dài tối đa 12 giờ và kết thúc khi đăng xuất hoặc khởi động lại máy chủ. Sau 5 lần nhập sai liên tiếp trong khoảng thời gian ngắn, địa chỉ máy đó phải đợi 60 giây. OC11 lưu bản băm scrypt của PIN trong SQLite. Khôi phục bản sao lưu cũng khôi phục tài khoản và PIN tại thời điểm sao lưu. Với bản sao lưu trước khi có tính năng này, hãy tạo lại quản lý đầu tiên.

### Tìm chức năng trên Web quản lý và POS

Trên **Web quản lý**, gõ tên chức năng có dấu hoặc không dấu ở ô tìm kiếm. Ví dụ, gõ `ton kho` để chọn giữa **Tồn kho thực tế** và **Báo cáo tồn kho**. Khi chỉ còn một kết quả, nhấn Enter để mở. Nhấn Esc để xóa tìm kiếm.

- **Bán hàng → Tạo đơn bán** mở màn hình lập đơn. **Đơn bán hàng** mở danh sách đơn.
- **Hàng hóa & kho** gộp danh mục hàng, đơn vị tính, kiểm kho và gợi ý đặt hàng.
- **Thu chi → Sổ quỹ** có hai tab tiền mặt và tiền gửi. **Sổ thu chi** tổng hợp các phiếu thu chi.

Trên **POS**, quản lý mở **Menu** ở góc phải để chấm công, chuyển tiền đi chợ, nhập hàng nhanh, cấu hình in, mở Web quản lý hoặc bật **Chế độ tối**. Dùng phím mũi tên lên xuống để chọn và Esc để đóng.

### Số lượng khi tạo hoặc sửa đơn bán

Trên Web quản lý, nhập `1,5` hoặc `1.5` cho một đơn vị rưỡi. Số lượng tối thiểu là 0,001. Không gõ đơn vị hoặc dấu phân cách hàng nghìn. Dùng nút **×** để xóa món. Nếu để trống hoặc nhập sai số lượng, hãy sửa dòng được đánh dấu trước khi lưu chờ, ghi nợ hoặc thanh toán.

Web làm tròn thành tiền từng dòng đến đồng gần nhất rồi cộng phụ thu. Ví dụ, 1,001 kg × 100.500 đ/kg thành 100.601 đ. **Tiền thực thu** tự cập nhật theo tổng đơn mới đến khi bạn sửa ô này. Kiểm tra lại tiền thực thu nếu sau đó thay đổi số lượng.

### Phụ thu món và phụ thu đơn hàng

Nhập số đồng nguyên lớn hơn 0, chẳng hạn `20000`, `20.000` hoặc `20 000 đ`. Nếu nhập `-5000` hay `20.000,00`, Web giữ nguyên nội dung để bạn sửa trước khi thêm phụ thu hoặc lưu mức mặc định.

Khi thêm phụ thu có tên mới vào đơn, Web tự lưu tên và số tiền để dùng lần sau. Nếu chọn phụ thu đã lưu rồi chỉnh số tiền, mức mới chỉ áp dụng cho lần thêm đó. Để đổi mức mặc định cho các lần bán sau, vào **Bán hàng → Phụ thu → Sửa**.

### Giới hạn thu thiếu khi thanh toán

Trong **Cài đặt → Thanh toán**, nhập số đồng nguyên không âm cho mỗi đơn. Nhập `0` để yêu cầu thu đủ hoặc xóa trống ô rồi bấm **Lưu giới hạn** để bỏ giới hạn. Web giữ nguyên mức đã lưu nếu bạn nhập sai định dạng.

Ví dụ, với giới hạn `1.000` đ, đơn 150.000 đ có thể thanh toán khi thu 149.000 đ. Phần thiếu 1.000 đ được ghi là chênh lệch. Nếu cần thu tiếp từ khách, chọn **Ghi nợ**. Khi thu thiếu vượt giới hạn, Web chặn thanh toán trực tiếp.

### Mất kết nối khi tạo đơn bán trên Web quản lý

Nếu chưa rõ kết quả, hãy giữ nguyên giỏ hàng và bấm lại đúng nút vừa chọn trong cùng màn hình **Bán hàng**. Nếu máy chủ đã ghi đơn, Web trả lại mã đơn cũ. Kho chỉ trừ một lần. **Ghi nợ** ghi công nợ của khách, **Thanh toán** ghi tiền vào quỹ, còn **Lưu chờ thanh toán** giữ đơn mở.

Nếu nội dung đã thay đổi, chọn **Xem đơn** và đối chiếu mã đơn được báo. Sau khi rời màn hình hoặc tải lại trang, hãy kiểm tra **Đơn bán hàng** trước khi lập lại. Khi máy chủ từ chối thanh toán do quỹ hoặc số tiền không hợp lệ, giỏ hàng vẫn còn để sửa và không phát sinh đơn chờ.

### Kiểm tra giá món và phụ thu

Trong **Thực đơn → Món thực đơn**, nhập **Giá bán cơ bản** và **Phụ thu** theo số đồng nguyên. Có thể nhập `50000`, `50.000` hoặc `50 000 đ`. Nhập `0` nếu không thu thêm. Trước khi lưu, kiểm tra cột **Giá bán** của từng kiểu chế biến. Ví dụ, giá cơ bản 50.000 đ và phụ thu 5.000 đ cho giá bán 55.000 đ một phần.

### Nhập định lượng và công thức

Trong **Thực đơn → Món thực đơn**, nhập số lượng nguyên liệu chung cho một phần ở **Nguyên liệu**. Chỉ nhập phần dùng thêm cho từng kiểu chế biến ở **Định lượng**. Có thể nhập `0,15` hoặc `0.15` cho 150 g nếu đơn vị là kg. Bán hai phần sẽ trừ 0,3 kg nguyên liệu chung.

Trong **Thực đơn → Chế biến & giá vốn**, dùng cùng cách nhập cho nguyên liệu và sản lượng cả mẻ. Nhập `2,5` cho hao phí 2,5%. Không nhập kèm đơn vị, ký hiệu phần trăm hoặc dấu phân cách hàng nghìn. Số lượng và sản lượng tối thiểu là 0,000001. Nếu một dòng bị báo lỗi, hãy sửa hoặc xóa dòng đó trước khi lưu.

### Kiểm tra tiền nhập hàng

Trên Web quản lý, vào **Nhập hàng → Phiếu nhập**. Nhập đơn giá, phí vận chuyển và tiền thực trả theo số đồng nguyên, ví dụ `50000`, `50.000` hoặc `50 000 đ`. Nếu hàng miễn phí hoặc không có phí vận chuyển, nhập `0` vào ô tương ứng. Khi xóa số tiền hoặc dán `50.000,00`, bạn cần nhập lại trước khi lưu.

Với **Số lượng**, nhập `1,5` hoặc `1.5` cho một ký rưỡi. Nhập liền các chữ số khi số lượng từ một nghìn trở lên, ví dụ `1500`. Web làm tròn từng dòng đến đồng gần nhất rồi cộng tiền hàng. Ví dụ, 1,001 kg × 100.500 đ/kg được tính là 100.601 đ. Khi lập phiếu đã thanh toán, **Tiền thực trả cho hàng** tự cập nhật theo tiền hàng đến khi bạn sửa ô này. Chỉ nhập phần trả cho hàng, phí vận chuyển được cộng riêng một lần. Kiểm tra **Tổng thực chi** trước khi lưu. Phiếu chưa thanh toán ghi nợ theo tổng tiền hàng và phí vận chuyển.

Khi khai báo **Quy đổi đơn vị** trong danh sách hàng hóa hoặc **Thêm nhanh quy đổi** trên phiếu nhập, nhập `1,5` hoặc `1.5` nếu một túi nặng 1,5 kg. Nhập hai túi sẽ tăng tồn 3 kg. Kiểm tra lại đơn giá theo túi trước khi lưu. Hệ số tối thiểu là 0,000001 trong danh sách hàng hóa và 0,001 khi thêm nhanh.

### Khi nhiều người cùng sửa phiếu nhập

Nếu phiếu nhập đã thay đổi từ lúc bạn mở biểu mẫu, Web quản lý sẽ chặn lưu để giữ nguyên số liệu mới. Bạn có thể sao chép ghi chú trong bản sửa chưa lưu rồi chọn **Xem phiếu mới nhất**. Kiểm tra số lượng, phí vận chuyển và quỹ thanh toán. Nếu vẫn cần sửa, chọn **Sửa** trên phiếu mới và nhập lại phần cần thay đổi.

Khi chọn **Hủy và nhập lại**, hãy kiểm tra số tiền thực chi sẽ hoàn vào quỹ. Nếu phiếu đã thay đổi, hệ thống dừng hủy và mở chi tiết mới nhất để bạn kiểm tra. Kho và quỹ chỉ thay đổi sau khi bạn xác nhận hủy đúng phiên bản phiếu.

### Nhập số tiền trên phiếu thu chi

Trong **Sổ quỹ** và **Sổ thu chi**, nhập số đồng nguyên lớn hơn 0 khi lập hoặc sửa phiếu, chuyển quỹ hay ghi số dư đầu kỳ. Để ghi 50.000 đ, có thể nhập `50000`, `50.000` hoặc `50 000 đ`. Nếu xóa số tiền hoặc dán `50.000,00`, hãy nhập lại trước khi lưu. Khi trả nợ phiếu nhập, tổng thanh toán được lấy từ chứng từ và chỉ cho xem.

### Cân đối kiểm kê quỹ

Trong **Thu chi → Sổ quỹ**, chọn **Phiếu chi** nếu thiếu tiền hoặc **Phiếu thu** nếu thừa tiền, rồi chọn **Cân đối kiểm kê**. Nhập số tiền thực tế và kiểm tra chênh lệch trước khi lưu. Nếu quỹ có số dư mới trong lúc đếm, Web quản lý dừng ghi phiếu, cập nhật số dư và xóa số đếm cũ. Hãy kiểm đếm lại, nhập số thực tế mới và xác nhận chênh lệch. Nếu quỹ thực sự hết tiền, nhập `0`.

### Đối chiếu quỹ khi chốt ngày

Trong **Báo cáo → Chốt ngày**, nhập số đếm thực tế của từng quỹ tiền mặt đang dùng. Có thể nhập `250000`, `250.000` hoặc `250 000 đ`. Nhập `0` khi đã đếm và quỹ hết tiền. Với tài khoản ngân hàng chưa đối chiếu, hãy để trống. Sửa các ô báo lỗi trước khi xuất CSV hoặc lưu biên bản.

Nếu cuối ngày sổ ghi 300.000 đ nhưng chỉ đếm được 250.000 đ, cột **Lệch** hiển thị −50.000 đ. Ghi lý do trước khi lưu. Chốt ngày khóa giao dịch của ngày đó và giữ nguyên số dư sổ quỹ.

### Mất kết nối khi lưu phiếu thu chi

Trên Web quản lý, nếu chưa nhận được kết quả, giữ nguyên nội dung và bấm lại **Lưu phiếu** hoặc **Xác nhận thanh toán** trong cùng cửa sổ lập phiếu. Nếu máy chủ đã ghi, bạn sẽ thấy lại mã phiếu cũ. Số dư quỹ và công nợ chỉ thay đổi một lần, kể cả khi chuyển quỹ hoặc trả nợ nhiều phiếu nhập.

Nếu đã sửa nội dung sau khi máy chủ ghi phiếu, hệ thống sẽ báo mã phiếu cần đối chiếu và từ chối ghi thêm. **Đóng cửa sổ lập phiếu hoặc tải lại trang sẽ bắt đầu một lần lập mới.** Khi đó, hãy kiểm tra sổ tiền trước khi lập lại để tránh ghi trùng.

### Kiểm kho trên Web quản lý

Trong **Hàng hóa & kho → Tồn kho thực tế**, chọn **Đối chiếu** hoặc **Kiểm kho nhiều mặt hàng**. Nhập số đếm theo **đơn vị nhỏ nhất** ghi trên phiếu. Có thể dùng `1,5` hoặc `1.5` cho một rưỡi. Không dùng dấu phân cách hàng nghìn. Nếu tồn hệ thống là 2 kg và thực tế còn 1,5 kg, chênh lệch phải là −0,5 kg.

Khi kiểm nhiều mặt hàng, để trống những dòng chưa kiểm. Nhập `0` khi đã đếm và xác nhận hết hàng. Khi đối chiếu một mặt hàng, có thể bấm **Hết hàng**. Nếu có số âm hoặc sai định dạng, hãy sửa dòng được báo lỗi trước khi lưu cả phiếu.

### Cần đặt hàng

Trong **Web quản lý → Hàng hóa & kho → Danh sách hàng hóa**, mở một mặt hàng và nhập **Tồn tối thiểu** và **Tồn mục tiêu** theo đơn vị mặc định. Dùng `1,5` hoặc `1.5` cho một thùng rưỡi. Nếu mỗi thùng có 24 lon, mức tối thiểu `1,5` thùng là 36 lon và mục tiêu `2,5` thùng là 60 lon. Kiểm tra lại các mức từng nhập bằng dấu phẩy trên bản cũ vì bản cập nhật giữ nguyên số lượng đã lưu.

Nhập `0` ở mức tối thiểu để cảnh báo khi tồn bằng 0 hoặc âm. Xóa trống mức tối thiểu để tắt cảnh báo. Nếu bỏ trống mục tiêu, hệ thống dùng mức tối thiểu để tính lượng cần mua.

Mở **Hàng hóa & kho → Cần đặt hàng** hoặc bấm số mặt hàng sắp hết ở **Tổng quan**. Hàng đang dùng và có theo dõi tồn sẽ xuất hiện khi tồn kho bằng hoặc dưới mức tối thiểu. Ví dụ, còn 24 lon, mục tiêu 60 lon và lần nhập gần nhất là thùng 24 lon thì cần thêm 36 lon, tương ứng 2 thùng. Nếu chưa có phiếu nhập hợp lệ, trang chỉ hiện lượng thiếu theo đơn vị nhỏ nhất.

Bạn có thể sao chép từng nhóm nhà cung cấp, sao chép cả danh sách hoặc xuất CSV. Trang không tự tạo phiếu nhập hay gửi tin nhắn.

### Nhập lương tháng

Trong **Nhân viên → Danh sách nhân viên**, nhập lương theo số đồng nguyên. Ví dụ, `9000000`, `9.000.000` và `9 000 000 đ` đều là 9 triệu đồng. Nếu dán `9 000 000,00` từ bảng tính, hãy bỏ phần `,00` trước khi lưu. Chỉ nhập `0` khi mức lương thực sự bằng 0.

Khi nhân viên đang có lương, thay đổi sẽ áp dụng từ đầu tháng sau. Kiểm tra mức hiện tại và mức đã lên lịch trong danh sách. Với lương tháng 9 triệu đồng, một công đủ 8 giờ tương ứng 300.000 đ trên **Bảng lương**.

### Ngưỡng doanh thu năm trên sổ S1a-HKD

Trên máy thu ngân, mở **Web quản lý → Báo cáo → Sổ S1a-HKD → Cài đặt & Lịch sử chốt**. Nhập từ 1 đến 100.000.000.000 đồng rồi bấm **Lưu thông tin đầu sổ**. Ví dụ, `800000000`, `800.000.000` và `800 000 000 đ` đều là 800 triệu đồng. Nếu sao chép từ bảng tính, hãy bỏ phần thập phân như `.00` hoặc `,00` trước khi lưu.

Kiểm tra lại ngưỡng ở ô **POS lũy kế năm**, nhất là khi đã từng dán số từ bảng tính. Bản cập nhật giữ nguyên mức đã lưu. Với mức mặc định 1 tỷ đồng, hệ thống cảnh báo từ 800 triệu và báo đạt hoặc vượt ngưỡng từ 1 tỷ. Tổng này tính cả các đơn đã loại khỏi sổ.

### Nhật ký thao tác

Trên máy thu ngân, mở **Web quản lý → Nhật ký thao tác**. Chọn khoảng ngày, loại thao tác hoặc nhập mã chứng từ rồi bấm **Lọc**. Nhật ký dùng giờ Việt Nam theo thời điểm thao tác, kể cả khi sửa chứng từ của ngày kinh doanh khác. Mỗi trang có 25 dòng, mới nhất trước. Mở dấu **+** để xem mã yêu cầu và danh sách đơn nếu thao tác gộp.

Nhật ký ghi các lần sửa, chuyển bàn, mở lại và hủy đơn, thu tiền và thu nợ, thay đổi quỹ và phiếu thu chi, thanh toán và hủy phiếu nhập, điều chỉnh kho, mở lại ngày, sửa giá món, đổi cài đặt nhạy cảm và thay đổi lựa chọn đơn trong sổ thuế. Khi một lần chuyển quỹ tạo hai phiếu hoặc chọn nhiều đơn cùng lúc, tìm theo từng mã đều ra cùng một dòng. Nhật ký bắt đầu từ lúc nâng cấp và được sao lưu cùng database.

Cột **Người dùng** ghi tên tài khoản từ phiên đăng nhập Web hoặc POS. Nhật ký tạo và cập nhật tài khoản chỉ ghi thông tin thay đổi, không ghi mã PIN. Dòng cũ, đồng bộ Android và thao tác hệ thống có thể để trống tên người dùng. Kênh POS hoặc Web quản lý do giao diện gửi qua `X-OC11-Channel`, chỉ dùng để ghi nhận nguồn. Máy chủ đồng bộ ghi nhận kênh Android. Yêu cầu thiếu kênh hoặc có kênh không hợp lệ được ghi là Hệ thống. API `GET /api/audit-log` chỉ cho đọc tại máy thu ngân.

### Bán món chưa có định lượng

Trên máy thu ngân, mở **Web quản lý → Cài đặt → Định lượng**. Tùy chọn **Cho bán món chưa có định lượng** mặc định tắt. Khi tắt, OC11 báo tên món còn thiếu nguyên liệu và không lưu đơn mới có món đó.

Khi bật, OC11 ghi nhận doanh thu nhưng bỏ qua trừ kho cho dòng chưa có nguyên liệu. Món khác trong cùng đơn vẫn trừ kho bình thường. Nguyên liệu bị khóa hoặc thiếu quy đổi vẫn chặn bán. Giá vốn của dòng được bỏ qua để trống. Báo cáo đánh dấu thiếu giá vốn và chưa tính lãi. Bổ sung định lượng sau khi mở bàn không làm trừ kho lúc thanh toán. Nếu tăng số lượng của dòng đã bỏ qua, OC11 kiểm tra lại cả dòng theo định lượng và cài đặt hiện tại.

Danh sách **Món đang bán chưa có định lượng** tách theo kiểu chế biến nếu có. Cột **Đã bán** cộng số lượng của tất cả đơn đã chốt, kể cả ghi nợ, loại trừ đơn mở và đơn đã hủy. Chọn **Sửa món** để thêm nguyên liệu dùng chung hoặc định lượng riêng cho từng kiểu chế biến.

### Giới hạn cần giữ khi phát hành

- OC11 chưa phát hành hóa đơn chính thức. Để thử hóa đơn từ đơn đã thu tiền, vào **Bán hàng → Hóa đơn điện tử → Thử SePay từ đơn bán**. Thử dữ liệu giả tại **Cài đặt → Kết nối HĐĐT → Thử SePay eInvoice** bằng mô phỏng ngoại tuyến hoặc API sandbox. [Hướng dẫn sử dụng](docs/features/einvoice.md).
- Android: làm việc offline sau lần đồng bộ dữ liệu nền đầu tiên. Không tự đồng bộ nền; chỉ gửi dữ liệu khi người dùng bấm **Đồng bộ**.
- Nghiệm thu thực tế trên Windows, máy in, LAN và Android phải thực hiện riêng; CI không thay thế kiểm thử tại quán.

## 2. Kiến trúc và công nghệ

```text
Windows PC
  OC11.exe
    FastAPI + Manager Web (React)
    SQLite: data/oc11.db
    Backup: local / thư mục Google Drive Desktop
       ^
       | HTTP 8000 (POS trên máy thu ngân), HTTPS 8443 (Android 1.1)
       +-- OC11-POS.exe (mở giao diện POS trên cùng backend)
       +-- Android (LAN, đồng bộ thủ công)
```

- **Manager Web / POS UI:** React 19, TypeScript, Ant Design 5, Vite 7.
- **Backend:** Python 3.12, FastAPI, Uvicorn; các router theo nghiệp vụ.
- **Database:** SQLite; khởi tạo và nâng cấp schema trong `backend/app/database.py`.
- **Windows Portable:** PyInstaller, hai EXE cùng phiên bản.
- **Android:** Java 17, Android SDK 35 (minSdk 24), Gradle 8.9; lưu dữ liệu offline bằng SQLite riêng.
- **CI/CD:** GitHub Actions, Pytest, build frontend, Windows Portable, Android APK.

Manager Web, POS và Android giao tiếp qua backend chung, không mở trực tiếp database chính. Android có kho dữ liệu cục bộ riêng để làm việc offline.

Máy chủ Portable mặc định chỉ lắng nghe tại `127.0.0.1:8000`. Mở giao diện quản lý tại `http://127.0.0.1:8000` và POS tại `http://127.0.0.1:8000/?mode=pos`. Chỉ đặt `OC11_BIND_HOST` khi cần đổi địa chỉ lắng nghe. Android đồng bộ qua HTTPS riêng trên cổng 8443. Bản Portable chỉ mở tài liệu API khi đặt `OC11_ENABLE_DOCS=1`.

### Truy cập API từ mạng nội bộ

Nếu chỉ dùng trên máy thu ngân, giữ cấu hình mặc định. OC11 luôn chấp nhận `localhost`, `127.0.0.1` và `::1`. Để mở bản Portable trong mạng nội bộ, đặt cả `OC11_BIND_HOST` và `OC11_ALLOWED_HOSTS` trước khi khởi động. Ví dụ chạy trong Command Prompt tại thư mục Portable của máy thu ngân có địa chỉ `192.168.1.10` và tên `may-thu-ngan`.

```bat
set "OC11_BIND_HOST=0.0.0.0"
set "OC11_ALLOWED_HOSTS=192.168.1.10,may-thu-ngan"
OC11.exe
```

Thay địa chỉ và tên máy bằng giá trị thực tế dùng trong URL của máy chủ. Phân cách các tên bằng dấu phẩy, bỏ giao thức, cổng và đường dẫn. Ví dụ máy khác trong mạng có thể mở `http://192.168.1.10:8000/`. Giới hạn cổng 8000 trong mạng tin cậy bằng tường lửa. HTTP trong LAN truyền PIN và cookie không mã hóa. Chỉ dùng mạng nội bộ tin cậy, không mở cổng trực tiếp ra Internet. Các chức năng nhạy cảm như sao lưu, sổ thuế và ghép Android vẫn chỉ dùng được trên máy thu ngân.

Các yêu cầu đến `/api/` phải có `X-OC11-Local: 1` và nếu có `Sec-Fetch-Site` thì giá trị phải là `same-origin`. API nghiệp vụ còn yêu cầu cookie phiên HttpOnly sau khi đăng nhập qua `POST /api/auth/login` với trường `pin` dạng chuỗi. Hai đường dẫn `/api/health` và `/api/runtime` của launcher chỉ kiểm tra `Host`. Khi phát triển, gọi đường dẫn tương đối `/api/...` qua proxy Vite ở cổng 5173. Ứng dụng đồng bộ Android trên cổng 8443 dùng cơ chế xác thực riêng.

## 3. Sử dụng trên Windows

### Tải bản Portable

1. Mở [GitHub Releases](https://github.com/trungtn87/oc11/releases) và chọn phiên bản cần dùng. Tải `OC11-Portable-vX.Y.Z.zip` và `SHA256SUMS.txt` trong mục **Assets** của cùng một bản phát hành. Nếu chưa có Release, chủ dự án chưa phát hành bản chính thức theo quy trình này.
2. Mở PowerShell tại thư mục tải xuống. Chạy `Get-FileHash .\OC11-Portable-vX.Y.Z.zip -Algorithm SHA256` với tên ZIP vừa tải. Đối chiếu cột `Hash` với dòng dành cho đúng tên ZIP trong `SHA256SUMS.txt`, bỏ qua khác biệt chữ hoa và chữ thường. Dừng cài đặt nếu mã khác nhau.
3. Giải nén ZIP vào một thư mục trên Windows. Chạy `OC11.exe` để mở Web quản lý hoặc `OC11-POS.exe` để bán hàng.
4. Vào **Web quản lý → Cài đặt** để đối chiếu phiên bản và 8 ký tự đầu của commit với tệp `VERSION` và `COMMIT` trong gói.

```text
OC11-Portable/
├── OC11.exe
├── OC11-POS.exe
├── VERSION
├── COMMIT
├── python-packages.txt
├── HUONG-DAN.txt
└── data/
    ├── README.txt
    ├── oc11.db       # tự tạo khi chạy lần đầu
    ├── settings.json # cấu hình local
    └── backups/      # mặc định nếu dùng sao lưu local
```

Máy sử dụng Portable không cần cài Python hay Node.js. POS sẽ gọi EXE quản lý cùng phiên bản để khởi động backend nếu cần. OC11 có cơ chế đăng ký chạy nền khi đăng nhập Windows và nhận diện instance cũ khi cập nhật.

### Nâng cấp an toàn

1. Sao lưu database trước khi nâng cấp.
2. Giữ hai EXE từ cùng một bản build trong cùng thư mục.
3. Nếu Windows khóa file đang chạy, đóng ứng dụng/process liên quan trước khi ghi đè.
4. Thay cả hai EXE và các tệp thông tin phiên bản cùng gói. Giữ nguyên toàn bộ thư mục `data/`.
5. Khởi động lại, kiểm tra dữ liệu, POS và máy in.

**Không xóa `data/oc11.db`, `data/settings.json` hoặc bản sao lưu khi cập nhật.** Không dùng database thật để thử nghiệm thay đổi schema chưa được kiểm chứng.

### Quay về phiên bản cũ

1. Dừng giao dịch và đồng bộ. Thoát hẳn OC11 và POS. Chép riêng cả thư mục `data/`, kể cả tệp WAL nếu có, các bản sao lưu và hai EXE hiện tại sang nơi an toàn.
2. Tải bản cũ từ Releases, kiểm tra SHA-256 và giải nén riêng. Đối chiếu phiên bản schema mà bản cũ hỗ trợ với `PRAGMA user_version` trên bản sao database.
3. **Nếu bản cũ dùng schema thấp hơn, phải khôi phục bản `oc11_before-upgrade_*.db` tương thích trước khi mở lại OC11.** Tìm trong thư mục sao lưu đã chọn hoặc `data/backups/`. Làm theo [hướng dẫn khôi phục thủ công](docs/features/backup-restore.md#khôi-phục-thủ-công-khi-không-dùng-được-web-quản-lý). Giữ riêng database mới để đối chiếu các giao dịch sau thời điểm sao lưu. Các giao dịch đó sẽ thiếu trong bản đã khôi phục. Nếu không có bản tương thích, dừng việc quay về bản cũ.
4. Khi dữ liệu đã tương thích, thay cả hai EXE và các tệp thông tin phiên bản bằng bộ cũ. Kiểm tra phiên bản trên Web quản lý, đơn cuối, tồn kho và số dư quỹ trước khi bán tiếp.

### Sao lưu và khôi phục

Để khôi phục trên máy chạy OC11, vào **Cài đặt → Sao lưu dữ liệu → Khôi phục dữ liệu**. Xem [hướng dẫn xác nhận, hủy yêu cầu và khôi phục thủ công](docs/features/backup-restore.md) trước khi thực hiện. Sao lưu riêng thư mục ảnh hóa đơn `data/hoa-don/`.

OC11 sao lưu ngay khi khởi động, khi đổi thư mục và khi chọn **Cài đặt > Sao lưu dữ liệu > Sao lưu ngay**. Sau mỗi lần ghi nghiệp vụ, OC11 gộp các thay đổi và bắt đầu sao lưu nền sau 5 giây không có lần ghi mới hoặc sau tối đa 30 giây kể từ lần ghi đầu tiên. Khi đóng bình thường, OC11 sao lưu nốt các thay đổi còn chờ.

Nếu ổ đĩa chứa dữ liệu chính hỏng, bản sao lưu có thể thiếu khoảng 30 giây dữ liệu cộng thời gian chép cuối cùng. Khoảng này có thể dài hơn khi thư mục sao lưu gặp lỗi. OC11 tự thử lại sau 5 giây, tăng gấp đôi thời gian chờ sau mỗi lần thất bại đến tối đa 5 phút. Web quản lý cảnh báo khi có lỗi hoặc đã quá 24 giờ kể từ lần sao lưu thành công gần nhất. Khi cập nhật buộc dừng ứng dụng, bản mới sao lưu lại từ dữ liệu đã ghi vào SQLite lúc khởi động.

- Mặc định lưu tại `data/backups/`.
- Có thể chọn thư mục Google Drive for desktop để Drive tự đồng bộ lên cloud. OC11 không gọi trực tiếp Google Drive API.
- OC11 giữ bản mới nhất `oc11_latest.db`, 30 bản theo ngày gần nhất (`oc11_YYYY-MM-DD.db`) và bản cuối cùng còn có của mỗi tháng trước đó.
- OC11 kiểm tra từng bản sao trước khi thay tệp. Nếu định danh database thay đổi hoặc số thứ tự đơn giảm so với bản chưa có định danh, OC11 giữ riêng tệp cũ dưới tên `oc11_preserved_*.db` và cảnh báo trong **Cài đặt > Sao lưu dữ liệu**. Các tệp này không bị tự động xóa.
- Trước khi nâng cấp schema, OC11 tạo bản `oc11_before-upgrade_*.db` ngay cả khi đã tắt sao lưu thường ngày. Mỗi thư mục giữ 5 bản gần nhất. Nếu thư mục đã chọn không ghi được, OC11 thử `data/backups/` và dừng nâng cấp nếu vẫn không sao lưu được.
- Kiểm tra trạng thái sao lưu và khả năng khôi phục định kỳ; không coi đồng bộ Drive là bảo đảm duy nhất chống mất dữ liệu.

## 4. Android — Nhập hàng và kiểm kho offline

**Cài đè bản Release** bằng `app-release.apk` trong **OC11-NhapHang-APK-Release**. Workflow [Build Android APK](https://github.com/trungtn87/oc11/actions/workflows/android-apk.yml) tạo bản này khi có thay đổi liên quan trên `main` hoặc khi chạy thủ công với `release` được bật. Trước khi tải lên, workflow đối chiếu chứng thư ký của bản 1.0.10. Trên PR, **OC11-NhapHang-APK** là bản debug dành cho máy thử.

GitHub Actions cần bốn secrets `OC11_ANDROID_KEYSTORE_BASE64`, `OC11_ANDROID_KEYSTORE_PASSWORD`, `OC11_ANDROID_KEY_ALIAS` và `OC11_ANDROID_KEY_PASSWORD`. Giữ nguyên khóa ký để các bản release sau cài đè và giữ dữ liệu offline. Khi chuyển từ bản debug có chữ ký khác, đồng bộ phiếu còn trên máy trước khi gỡ bản cũ.

1. Cập nhật PC trước, giữ nguyên thư mục `data/`. Kết nối hai máy với mạng nội bộ của quán.
2. Trên PC mở **Cài đặt → Kết nối Android → Thêm điện thoại**.
3. Trên Android 1.1 chọn **Quét mã PC**, xác nhận tên máy. Kiểm tra mã ngắn trên hai màn hình và bấm **Duyệt** ở PC. Lần ghép chỉ tải dữ liệu.
4. Tạo phiếu nhập hoặc kiểm kho offline. Về quán, bấm **Đồng bộ với máy tính**.
5. Nếu IP đổi, app tìm lại máy đã ghép. Nếu mạng chặn tìm kiếm, tạo mã mới trên PC rồi vào **Cài đặt → Quét lại mã PC** trên Android.

Xem [hướng dẫn nâng cấp, đối chiếu phiếu và nghiệm thu đồng bộ](docs/features/android-sync.md).

Kiểm kho batch kiểm tra revision/số tồn dự kiến; nếu tồn đã thay đổi, server từ chối toàn bộ batch để tránh ghi chênh lệch cũ. ID đồng bộ giúp xử lý retry mà không tạo chứng từ kiểm kho trùng.

**Cảnh báo nâng cấp APK:** APK debug từ các runner khác nhau có thể không cùng chữ ký. Nếu không cài đè được, không gỡ app khi còn phiếu chưa đồng bộ. Cần đồng bộ hết dữ liệu trước; phát hành lâu dài cần khóa ký ổn định được bảo vệ, không commit khóa vào repo.

Chi tiết: [Kiểm kho offline](docs/features/stocktake-offline.md).

## 5. Cấu trúc repository

```text
oc11/
├── backend/
│   ├── app/             # FastAPI, router nghiệp vụ, schema, backup, in POS
│   ├── tests/           # Pytest
│   └── requirements.txt
├── manager-web/
│   ├── src/             # Manager Web và POS, API client, types, CSS
│   ├── scripts/         # kiểm tra CSS POS khi đóng gói
│   └── package.json
├── mobile-app/          # Android nhập hàng / kiểm kho offline
├── docs/features/       # tài liệu nghiệp vụ và bàn giao
├── .github/workflows/   # CI, Portable, APK
├── launcher.py          # khởi động backend và web quản lý
├── pos_launcher.py      # mở POS và bảo đảm backend cùng phiên bản
├── setup-windows.bat
└── start-oc11.bat
```

Điểm bắt đầu khi đọc code:
- Backend: [main.py](backend/app/main.py), [database.py](backend/app/database.py).
- Frontend: [App.tsx](manager-web/src/App.tsx), [PosApp.tsx](manager-web/src/PosApp.tsx), [api.ts](manager-web/src/api.ts), [types.ts](manager-web/src/types.ts).
- Dashboard: [định nghĩa KPI, cấu trúc các trang, kiểm thử và benchmark trước/sau](docs/features/dashboard.md).
- Android: [MainActivity.java](mobile-app/app/src/main/java/com/oc11/purchase/MainActivity.java), [StocktakeActivity.java](mobile-app/app/src/main/java/com/oc11/purchase/StocktakeActivity.java), [LocalStore.java](mobile-app/app/src/main/java/com/oc11/purchase/LocalStore.java).

## 6. Phát triển và kiểm thử

### Chạy source trên Windows

Cài Python 3.12+ và Node.js 22+, sau đó chạy từ thư mục repo:

```bat
setup-windows.bat
start-oc11.bat
```

Lần sau chỉ cần `start-oc11.bat`. Backend ở cổng 8000, frontend dev ở `http://127.0.0.1:5173`. API health: `/api/health`; tài liệu OpenAPI: `/docs` trên backend.

Khi chạy source, dữ liệu mặc định nằm trong `backend/data/`. Bản Portable dùng `data/` cạnh EXE. Hai biến môi trường hoạt động độc lập.

- `OC11_DATA_DIR` đặt thư mục chứa `settings.json` và thư mục sao lưu mặc định `backups/`. Nếu đã chọn thư mục sao lưu riêng trong cài đặt, OC11 dùng thư mục đó.
- `OC11_DB_PATH` đặt đường dẫn đầy đủ tới tệp SQLite. Nếu bỏ trống, OC11 vẫn dùng `backend/data/oc11.db` khi chạy source hoặc `data/oc11.db` cạnh EXE khi chạy Portable, kể cả khi đã đặt `OC11_DATA_DIR`.

### Chẩn đoán lỗi trên máy thu ngân

Khi gặp lỗi, ghi lại giờ xảy ra và mã yêu cầu nếu có. Trên máy thu ngân, mở **Web quản lý → Cài đặt → Sao lưu dữ liệu → Tải gói chẩn đoán**. Tệp `oc11-diagnostics.zip` chứa nhật ký, phiên bản ứng dụng, dung lượng tệp SQLite, kết quả kiểm tra nhanh và trạng thái sao lưu. Gói này không chứa database hoặc `settings.json`. Chỉ gửi cho người hỗ trợ mà bạn tin cậy.

Bản Portable ghi `data/logs/oc11.log` cho máy chủ và `data/logs/oc11-pos.log` cho trình mở POS. Mỗi loại giữ tối đa 5 tệp, mỗi tệp khoảng 5 MB, theo giờ Việt Nam. Nhật ký HTTP ghi lỗi và yêu cầu trên 2 giây, dùng mẫu đường dẫn và mã `X-Request-ID`. Traceback chỉ lưu loại lỗi, tên file, hàm và số dòng. Nếu không ghi được nhật ký, ứng dụng vẫn chạy và gói ZIP có thể thiếu log.

### Kiểm thử backend (từ root repo)

```bash
python -m pip install -r backend/requirements.txt -r backend/requirements-dev.txt
python -m pytest backend/tests
```

Trên Windows nếu dùng virtualenv của script setup, dùng `.venv\Scripts\python.exe` thay cho `python`.

### Build frontend (từ root repo)

```bash
cd manager-web
npm install
npm run build
npx playwright install chromium
npm run test:e2e
```

### Build Android (từ root repo)

Yêu cầu Java 17, Gradle 8.9, Android SDK 35.

```bash
cd mobile-app
gradle :app:assembleDebug
```

APK: `mobile-app/app/build/outputs/apk/debug/app-debug.apk`.

## 7. GitHub Actions

| Workflow | Công việc | Artifact |
| --- | --- | --- |
| [OC11 CI](.github/workflows/ci.yml) | Workflow dùng chung do Portable gọi một lần. Chạy pytest, build web, kiểm tra CSS POS, test Node và toàn bộ Playwright | `manager-web-dist`, `playwright-report` |
| [Build Windows Portable](.github/workflows/portable.yml) | Chạy khi có PR vào main, push main, tag `v*` hoặc chạy thủ công. Chỉ đóng gói sau khi CI đạt, dùng lại bản web đã kiểm thử. Kiểm tra khởi động, phiên bản, ZIP chẩn đoán và thay bản cũ trên Windows | `OC11-Portable` gồm ZIP và SHA-256 |
| [Build Android APK](.github/workflows/android-apk.yml) | Build APK thử nghiệm khi thay đổi mã liên quan. Chạy thủ công với `release` để tạo bản đã ký | `OC11-NhapHang-APK`, `OC11-NhapHang-APK-Release` |

### Phát hành Windows

- `VERSION` ở thư mục gốc là nguồn phiên bản ứng dụng theo mẫu `MAJOR.MINOR.PATCH`. Cập nhật qua PR trước khi phát hành. `/api/runtime` trả `version` và `commit`. Trường `build_version` vẫn dùng thời gian sửa EXE để nhận diện tiến trình cũ.
- Chủ dự án quyết định lúc đẩy tag `v` nối với đúng nội dung `VERSION` trên commit đã duyệt. Tag sai bị từ chối trước khi chạy PyInstaller. Job `release` chỉ chạy khi push tag hợp lệ và mọi kiểm thử đạt. Chỉ job này có quyền ghi để tạo GitHub Release, đính kèm ZIP cùng `SHA256SUMS.txt`.
- PR, push main và lần chạy thủ công tạo bản kiểm thử trong Actions. Artifact Portable và APK được giữ 30 ngày. Bản chính thức nằm trong Releases. Xem `python-packages.txt` trong ZIP để biết phiên bản PyInstaller và các gói Python đã dùng.

## 8. Quy trình phát triển nghiệp vụ

```text
IDEA -> DATABASE -> UI -> IMPLEMENT -> TEST -> LOCK
```

- Chốt nghiệp vụ, schema và UI trước khi triển khai.
- Kiểm tra ảnh hưởng chéo giữa bán hàng, kho, nhập hàng, thu chi và hóa đơn.
- Kiểm thử tự động và nghiệm thu thực tế theo phạm vi thay đổi.
- Chỉ LOCK khi test đạt và Owner duyệt; không tự coi chức năng đã có code là đã LOCK.
- Khi thay đổi nghiệp vụ đã LOCK, cần thống nhất lại phạm vi và cập nhật tài liệu liên quan.

### Tài liệu nghiệp vụ

- [01 — Nhóm hàng hóa](docs/features/01-item-groups.md)
- [02 — Nhà cung cấp](docs/features/02-suppliers.md)
- [03 — Đơn vị tính](docs/features/03-units.md)
- [04 — Hàng hóa](docs/features/04-items.md)
- [Kiểm kho offline](docs/features/stocktake-offline.md)
- [QR chuyển khoản trên phiếu tạm tính](docs/features/payment-qr.md)
- [Hóa đơn điện tử và cấu hình kết nối](docs/features/einvoice.md)

README là bản tổng quan kỹ thuật và vận hành; quy tắc chi tiết và trạng thái nghiệm thu theo tài liệu từng feature, mã nguồn và kết quả kiểm thử tương ứng.

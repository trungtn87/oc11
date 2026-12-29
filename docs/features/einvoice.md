# Hóa đơn điện tử V2 và thử nghiệm Mắt Bão, SePay

OC11 lưu hồ sơ yêu cầu để quán xử lý thủ công. Trạng thái **Chờ phát hành** chỉ xác nhận đã lưu bản nháp. Khi thử 2B, quản lý có thể chủ động gửi chi tiết hàng bán sang SePay sandbox sau khi xem trước. Trước khi xuất bên ngoài, cần đối chiếu với hệ thống đang phát hành để tránh xuất trùng.

## Giai đoạn 2C · Thử trực tiếp Mắt Bão DEMO

Trên máy thu ngân, đăng nhập **Quản lý → Cài đặt → Kết nối HĐĐT → Thử Mắt Bão 2C26MTT**. Chỉ dùng dữ liệu giả. Không cần bật yêu cầu hóa đơn cho đơn bán hoặc thêm hồ sơ người bán.

1. Lấy bộ thông tin đăng nhập API DEMO (`MST`, `TDNhap`, `MKhau`) ở mục IV, trang 39, tài liệu REST v1.0.1 trong [bộ tài liệu Mắt Bão](https://matbao.in/thong-tin-api). Tài khoản cổng quản lý và tài khoản API khác nhau. Không nhập thông tin thật.
2. Kết nối, chọn **Xem trước dữ liệu giả**. OC11 chỉ tạo lượt thử trên máy. Kiểm tra mẫu 2, ký hiệu C26MTT, khách giả, 2 kg Mực hấp × 150.000 đ, Sốt 3.000 đ, Dịch vụ 7.000 đ. Tổng 310.000 đ, tiền mặt.
3. **Phát hành thử 2C26MTT → Xác nhận phát hành thử** sử dụng một số DEMO. OC11 gọi trực tiếp `create-invoice` với `LoaiHDon=1`. Không cần ký thêm. Hệ thống kiểm tra đúng cặp mẫu, còn số và ngày lập theo giờ Việt Nam. Sau năm 2026 cần triển khai ký hiệu mới để thử tiếp.
4. **Tra trạng thái** sau khi có số hoặc khi không rõ kết quả. Có thể thấy trạng thái 3 (chưa gửi) trước khi DEMO trả trạng thái 4 (đã cấp mã/tiếp nhận). Đây chỉ là phản hồi thử nghiệm. Tải XML/PDF, đối chiếu ký hiệu, số, ngày, người mua, từng dòng và tổng thanh toán. Việc tạo tệp có thể mất hơn một phút.
5. Mất kết nối hoặc đóng cửa sổ thì đăng nhập lại cùng tài khoản, chọn lượt gần đây theo mã và tra lại. Không tạo lượt mới thay cho lệnh đang chờ. Nếu vẫn không tìm thấy, kiểm tra trên [cổng DEMO](https://demo.matbao.in/). Khi hết số hoặc qua năm vẫn tra được lịch sử.

### Giới hạn kỹ thuật

- Chỉ dùng HTTPS `demo-api-hddt.matbao.in:11443`, không theo chuyển hướng. Phiên thử trên backend kéo dài tối đa 30 phút. Đóng cửa sổ để ngắt phiên. Không lưu mật khẩu, token, tệp trả về hay thông tin đơn bán vào SQLite.
- Router `/api/einvoice/matbao-test` dành cho quản lý trên máy thu ngân. Đăng nhập `POST /login`, sau đó gửi khóa phiên nội bộ trong `X-OC11-MatBao`. Xem trước bằng `POST /runs`, mở lại bằng `GET /runs/{ref}`, phát hành bằng `POST /runs/{ref}/issue` với `{"confirm":"2C26MTT"}`, tra bằng `POST /runs/{ref}/refresh` và tải bằng `GET /runs/{ref}/files/{xml|pdf}`.
- Bảng riêng `matbao_demo_runs` lưu mã, ngày, trạng thái và định danh phục vụ đối soát. Mỗi mã 20 ký tự chỉ được gửi phát hành một lần. Trước khi gửi, ghi nhận trạng thái chưa rõ kết quả và bật kiểm tra trùng. Dùng `invoice-detail-batch` theo mã tham chiếu để tìm lại. Hàm này có thể không trả tổng tiền. OC11 kiểm tra XML nhận cùng PDF trước khi cho tải.
- Kiểm thử tự động dùng phản hồi mô phỏng, không tiêu hao hạn mức DEMO. Lệnh kiểm tra gồm `python -m pytest backend/tests/test_matbao.py` và tại `manager-web`, `npm run build` rồi `npx playwright test matbao-test`.

## Giai đoạn 2B · Thử trên đơn bán đã thu tiền

Trên Web quản lý của máy thu ngân, vào **Bán hàng → Hóa đơn điện tử → Thử SePay từ đơn bán**. Nút thử hoạt động độc lập với công tắc nhận yêu cầu HĐĐT thật. Không cần tạo hồ sơ HĐĐT hoặc thanh toán lại. Bản thử chỉ dùng máy chủ eInvoice sandbox.

1. Kết nối bằng Client ID và Client Secret của SePay eInvoice sandbox. Chọn tài khoản nhà cung cấp đang hoạt động.
2. Tìm theo mã trong 500 đơn thu tiền gần nhất. Chỉ hiển thị đơn đã chốt, đã thu qua tiền mặt hoặc chuyển khoản và có tổng tiền dương. Đơn đang mở, đã hủy hoặc còn ghi nợ không đủ điều kiện. Có thể dùng đơn có sẵn hồ sơ thủ công.
3. Chọn mẫu và ký hiệu do SePay cấp. Nếu chỉ có ký hiệu T, chọn **2 · Bán hàng** với ký hiệu T để kiểm tra luồng hóa đơn thường. Mẫu có chữ **M** ở vị trí thứ tư dùng cho máy tính tiền. Không tự sửa ký hiệu. Mẫu 1 yêu cầu chọn một thuế suất thử cho cả đơn (0, 5, 8 hoặc 10%), giả định giá đã gồm thuế.
4. Bấm **Xem trước đơn bán**, đối chiếu mã đơn, món, tùy chọn, đơn vị, số lượng, đơn giá, phụ thu món, phụ thu đơn và tổng. Hóa đơn thử lấy tổng đơn, có cảnh báo nếu thực thu khác. Ngày lập là ngày chạy thử theo giờ Việt Nam. Mẫu 1 tách thuế từng dòng, làm tròn đến đồng. Dòng 0 đ, thiếu tên, thiếu đơn vị hoặc sai tổng sẽ bị chặn.
5. Kiểm tra tên món và phụ thu không chứa thông tin riêng. **Tạo nháp thử → Gửi tạo nháp** mới chuyển nội dung đơn đến SePay. OC11 dùng tên người mua giả, mã hàng thử và mã tham chiếu ngẫu nhiên. Không truyền mã đơn nội bộ, tên khách thật, MST người mua, điện thoại, ghi chú, giá vốn hoặc số tài khoản.
6. Bấm **Tra trạng thái**. Chỉ khi mã và tổng nháp khớp, tiếp tục **Phát hành thử → Xác nhận phát hành thử**. Tra trạng thái lại và tải PDF/XML. Đối chiếu số, ký hiệu và tổng tiền. Kết quả sandbox không có giá trị pháp lý.
7. Khi kết nối lại, chọn lịch sử 30 lượt mới nhất hoặc chọn lại đơn rồi bấm **Mở lượt thử của đơn**. Mỗi đơn chỉ có một lượt sandbox trong cùng cơ sở dữ liệu. Chỉ bản xem trước chưa gửi được thay đổi. Khi mất phản hồi, bấm **Đối soát**, không tạo mã mới. Không thử cùng đơn trên nhiều bản sao dữ liệu vì khóa chống trùng chỉ có hiệu lực trong từng cơ sở dữ liệu.

### Dữ liệu và giới hạn

- SQLite v4 giữ lịch sử 2A và bổ sung mã, phiên bản, tiền thực thu, thuế suất và ID đơn tại bảng thử. OC11 đọc lại đơn trước cả hai lệnh ghi ra sandbox. Đơn bị sửa, mở lại, hủy, hoặc lượt thử sang ngày mới sẽ bị chặn gửi. Nếu đã tạo nháp ngoài hệ thống, kiểm tra nháp trên cổng sandbox. Việc tra cứu và tải kết quả cũ vẫn thực hiện được.
- Kết quả thử không đổi trạng thái phát hành thật, không khóa thao tác bán hàng, không ảnh hưởng kho, quỹ, báo cáo, hồ sơ HĐĐT hoặc công nợ. Không gửi hàng loạt. Dữ liệu của các lượt thử được lưu trong cơ sở dữ liệu và bản sao lưu.
- Để thử trên bản Portable, sao lưu trước và dùng bản sao dữ liệu trên máy thử. Nếu giải nén vào thư mục trống thì chưa có đơn bán. Chỉ dùng một máy thử cho cùng một đơn. Không chạy đồng thời bản thử và bản đang bán tại quầy.
- API nội bộ cho 2B dùng `GET /api/einvoice/sepay-test/accounts/{id}?orders=true`, `POST /api/einvoice/sepay-test/order-runs`, sau đó các đường dẫn tra cứu và tải tệp chung với 2A. Hai lệnh gửi cần thêm `confirm_order_id` đúng với mã tham chiếu và phiên bản của lượt thử. Không nhận nội dung hóa đơn từ trình duyệt.

## Giai đoạn 2A · Thử SePay với bộ dữ liệu mẫu

Mở **Web quản lý → Cài đặt → Kết nối HĐĐT → Thử SePay eInvoice** trên máy chạy OC11. Không cần bật tiếp nhận yêu cầu HĐĐT, chọn nhà cung cấp chính hay tạo đơn bán.

1. Chọn **Mô phỏng trên máy** để thử ngoại tuyến. Hoặc nhập Client ID và Client Secret của **eInvoice sandbox** rồi bấm **Kết nối sandbox**. Chỉ dùng thông tin thử nghiệm. Tránh nhập vào hồ sơ kết nối thủ công, chia sẻ ảnh khóa hoặc dùng token ngân hàng.
2. Kiểm tra nhà cung cấp và chọn cặp mẫu, ký hiệu đang được cấp cho năm hiện tại. Mẫu 2 là hóa đơn bán hàng, mẫu 1 là GTGT. Ký tự thứ tư **M** cho máy tính tiền. Nếu chỉ có **T**, phải chọn thủ công để thử hóa đơn thường. Nhờ SePay cấp thêm mẫu M để kiểm thử máy tính tiền. Không sửa ký hiệu hay tự tạo mã thay thế.
3. Chọn **Xem trước dữ liệu giả**. Lượt thử có mã tham chiếu riêng. Khách lẻ mẫu thanh toán tiền mặt 160.000 đ, gồm món mực 150.000 đ, sốt 3.000 đ và dịch vụ 7.000 đ. Mẫu 1 giả định thuế 10% đã nằm trong giá (145.455 đ + 14.545 đ). Mẫu 2 dùng nguyên giá bán.
4. Bấm **Tạo nháp thử** rồi **Tra trạng thái** sau vài giây. Nếu đang xử lý, đợi rồi tra tiếp. Khi đã xác nhận nháp, kiểm tra mã và tổng tiền rồi bấm **Phát hành thử** và xác nhận một lần. Trong sandbox thao tác này gửi dữ liệu giả cho SePay. Mô phỏng chỉ xử lý trên máy.
5. Bấm **Tra trạng thái** đến khi có số hóa đơn, sau đó tải PDF và XML. Chờ tệp được tạo, thử tải lại sau nếu cần. Tệp tải từ SePay được giữ nguyên. Không sử dụng chứng từ thử cho khách thật hoặc kê khai thuế.

**Mất kết nối hoặc đóng cửa sổ.** Kết nối lại đúng chế độ và tài khoản, chọn trong 30 lượt gần nhất rồi **Tải lại lượt thử**. Khi chưa rõ kết quả, bấm **Đối soát** để tra theo mã cũ. Nếu SePay báo lỗi, tổng không khớp hoặc không tìm thấy chứng từ, tra trên cổng sandbox hoặc nhờ SePay kiểm tra theo mã tham chiếu. Không bấm tạo lượt mới để gửi lại giao dịch đang chờ. SePay có thể tự xử lý lại yêu cầu trong tối đa 2 giờ. OC11 chỉ tra khi người dùng yêu cầu.

**Phạm vi kỹ thuật.** Backend chỉ gọi https://einvoice-api-sandbox.sepay.vn/v1 qua HTTPS, không theo chuyển hướng. API nội bộ `/api/einvoice/sepay-test` kế thừa giới hạn máy thu ngân. Client Secret chỉ dùng để đổi token. Phiên nội bộ hết hạn sau 30 phút, không lưu khóa hoặc token vào cơ sở dữ liệu. Ngắt kết nối khi dùng xong. Từ SQLite v3, OC11 bổ sung `sepay_test_runs` tách riêng với đơn bán và hồ sơ thủ công. Định danh, loại kết nối, thông tin mẫu, trạng thái và mã theo dõi được giữ sau khi khởi động lại. Sao lưu dữ liệu trước khi nâng cấp và ưu tiên thử trên bản Portable giải nén riêng.

- Backend ghi nhận trạng thái chưa rõ vào SQLite trước khi gửi lệnh, kiểm tra phiên bản và chỉ gọi mạng sau khi đã nhả khóa ghi. Tra cứu kết quả không gửi lại lệnh tạo hoặc phát hành. Hạn mức hiển thị tại thời điểm kết nối.
- Chưa hỗ trợ phát hành chính thức, kết luận CQT đã tiếp nhận, điều chỉnh, thay thế hoặc xử lý tự động cho đơn bán. Kết quả mô phỏng không chứng minh quyền sử dụng MTT của sandbox.
- Tài liệu SePay về [API eInvoice](https://developer.sepay.vn/vi/einvoice-api/v1/tong-quan), [sandbox](https://developer.sepay.vn/vi/einvoice-api/v1/sandbox), [mẫu được cấp](https://developer.sepay.vn/vi/einvoice-api/v1/chi-tiet-tai-khoan) và [xử lý lỗi](https://developer.sepay.vn/vi/einvoice-api/v1/xu-ly-loi).

## Cài đặt trên máy thu ngân

- Trong **Cài đặt → Hóa đơn điện tử**, nhập thông tin người bán, bật hoặc tắt công tắc và chọn **Lưu thay đổi**. Mặc định tắt cả khi nâng cấp từ bản cũ. Các máy POS dùng chung cơ sở dữ liệu đọc lại trạng thái mỗi lần mở thanh toán.
- Trong **Cài đặt → Kết nối HĐĐT**, thêm hồ sơ theo tên nhà cung cấp, MST, môi trường, loại hóa đơn, mẫu số và ký hiệu. Có thể lưu nhiều hồ sơ. Chỉ hồ sơ chính thức trùng MST người bán mới được chọn cho bản nháp mới. Bỏ chọn trước khi sửa hồ sơ đang dùng.
- Có thể để trống nhà cung cấp. Không nhập mật khẩu, khóa API hoặc token. Thử API SePay trong cửa sổ riêng.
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
- Với đơn bán thật, giai đoạn sau mới xử lý thuế từng dòng, xác thực nhà cung cấp, đối chiếu kết quả, phát hành và tải hóa đơn. Cần kiểm thử riêng trên môi trường thử nghiệm trước khi chuyển nguồn phát hành.

## Kiểm thử

Chạy `python -m pytest backend/tests` ở thư mục gốc. Trong `manager-web`, chạy `npm ci`, `npm run build`, `node scripts/verify-pos-styles.mjs` và `npm run test:e2e` với Chromium của Playwright. Thử nghiệm trên dữ liệu giả, sau đó kiểm tra lại bản Portable với máy in của quán.

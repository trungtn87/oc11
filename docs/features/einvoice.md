# Hóa đơn điện tử V2 và thử nghiệm Mắt Bão

OC11 lưu hồ sơ yêu cầu để quán xử lý thủ công. Trạng thái **Chờ phát hành** chỉ xác nhận đã lưu bản nháp. Sau khi xem trước và xác nhận, quản lý có thể gửi chi tiết hàng bán sang Mắt Bão DEMO (2D). Trước khi xuất bên ngoài, cần đối chiếu với hệ thống đang phát hành để tránh xuất trùng.

## Giai đoạn 2D · Thử Mắt Bão từ đơn bán đã thu tiền

Từ năm 2027, cách thử mới duy nhất là dùng **chế độ DEMO trong `data/einvoice.env`** (**Cài đặt → Kết nối HĐĐT**) với ký hiệu của năm hiện tại (ví dụ `C27MTT`), sau đó bấm **Phát hành DEMO** trực tiếp trên trang **Bán hàng → Hóa đơn điện tử** (hỗ trợ cả đơn có giảm giá, tra trạng thái, tải XML/PDF).

Cửa sổ thử cũ (`2C26MTT`, nút **Tra cứu lượt thử cũ (2C26MTT)** ở trang Hóa đơn điện tử hoặc **Thử Mắt Bão 2C26MTT** ở Cài đặt) chỉ giữ lại để **tra cứu trạng thái và tải XML/PDF các lượt thử năm 2026**. Khi chưa cấu hình `einvoice.env` trong năm 2027+, bấm **Phát hành DEMO** sẽ hiện hướng dẫn mở thẳng **Cài đặt → Kết nối HĐĐT** thay vì vào ngõ cụt `2C26MTT`. Đường `issue()` cũ của 2D vẫn truyền đủ `sale.discount` và `sale.discount_reason` cho các kiểm thử/lượt năm 2026.

Trên máy thu ngân, đăng nhập bằng tài khoản quản lý rồi vào **Bán hàng → Hóa đơn điện tử → Thử Mắt Bão từ đơn bán** (hoặc **Tra cứu lượt thử cũ (2C26MTT)** từ năm 2027). Nút ở Cài đặt vẫn mở cửa sổ bài thử 2C (`2C26MTT`). Luồng 2D cũ chỉ hỗ trợ Mắt Bão DEMO, hóa đơn bán hàng từ máy tính tiền mẫu 2, ký hiệu C26MTT (năm 2026).

1. Dùng tài khoản API DEMO ở mục IV trong [tài liệu Mắt Bão](https://matbao.in/thong-tin-api). Ưu tiên dùng bản sao dữ liệu để thử. Không nhập tài khoản chính thức.
2. Tìm mã trong 500 đơn gần nhất đã thu tiền mặt hoặc chuyển khoản. Đơn phải chốt, hết nợ và tổng dương. Bấm **Xem trước đơn bán**. OC11 đọc dữ liệu tại máy. Chưa gửi đơn sang Mắt Bão ở bước này.
3. Kiểm tra số lượng, đơn giá, tên món và tùy chọn, từng dòng phụ thu và cách thanh toán. Dùng tổng món cộng phụ thu. Nếu thực thu khác tổng đơn, màn hình hiện cảnh báo. Chưa hỗ trợ dòng 0 đồng, lượng quá 6 chữ số thập phân hoặc chi tiết không khớp tổng.
4. DEMO là môi trường dùng chung. Người mua luôn là khách mẫu. OC11 giữ mã đơn, hồ sơ khách, ghi chú và thông tin quỹ tại máy. Tên món, tùy chọn, tên phụ thu, đơn vị, số lượng, giá, tổng tiền, cách thanh toán và mã tham chiếu ngẫu nhiên sẽ gửi sang DEMO. Nếu có thông tin riêng trong tên các dòng, hãy dừng ở bước xem trước.
5. Bấm **Phát hành thử 2C26MTT** và kiểm tra lại mã đơn, số tiền trước khi chọn **Xác nhận phát hành thử**. Thao tác này dùng một số DEMO. Ngày lập theo ngày thử tại Việt Nam. Sau năm 2026 chỉ tra cứu lượt cũ. Xem trước lại nếu đổi ngày hoặc đơn đã sửa.
6. Bấm **Tra trạng thái**. Có số hóa đơn vẫn có thể đang ở trạng thái 3 (chưa gửi) hoặc 5 (chờ phản hồi). Trạng thái 4 là kết quả mô phỏng trên DEMO. Bấm **Tải XML** hoặc **Tải PDF**. OC11 đối chiếu mẫu, ký hiệu, số, ngày, cách thanh toán, tổng và các dòng trong XML trước khi cho tải.

**Khôi phục sau mất kết nối.** Đăng nhập lại đúng tài khoản DEMO, chọn đơn → **Mở lượt đã gửi** hoặc chọn trong 30 lượt gần đây, sau đó tra trạng thái. Hệ thống chỉ gửi phát hành một lần cho mỗi đơn trong cùng cơ sở dữ liệu. Khi chưa rõ kết quả, đối chiếu mã tham chiếu tại [cổng DEMO](https://demo.matbao.in/). Không tạo đơn khác để gửi lại. Lượt đã gửi giữ nguyên nội dung lúc xác nhận dù sau đó có sửa đơn. Không cập nhật đơn, kho, quỹ, doanh thu hay trạng thái hồ sơ hóa đơn thật.

### API nội bộ và kiểm thử 2D

- Dùng tiền tố `/api/einvoice/matbao-test`, cùng xác thực quản lý cục bộ và khóa phiên như 2C. `POST /login?orders=true` tách lịch sử và quyền gọi API của hai chế độ. `GET /orders` tải lại danh sách đơn.
- `POST /order-runs` chỉ nhận `order_id` và `order_version`. Máy chủ tự lập nội dung từ dữ liệu đã lưu khi bán. Xem trước mới thay mã của lượt chưa gửi. `POST /runs/{ref}/issue` cần `confirm` bằng `2C26MTT` và `confirm_order_id` đúng đơn. Máy chủ kiểm tra lại mẫu, số còn lại, phiên bản, dữ liệu đơn và nội dung đã duyệt trước khi ghi nhận lượt gửi. Các API đọc, tra trạng thái và tải tệp như 2C.
- SQLite phiên bản 19 bổ sung dữ liệu liên kết đơn và nội dung xem trước vào `matbao_demo_runs`. Chỉ mục duy nhất theo đơn ngăn hai cửa sổ cùng phát hành. Lịch sử 2C cũ không gắn đơn.
- Kiểm thử ngoại tuyến bằng `python -m pytest backend/tests/test_matbao.py`. Trong thư mục `manager-web`, chạy `npm run build` rồi `npx playwright test matbao-orders matbao-test`.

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

## Cài đặt trên máy thu ngân

- Trong **Cài đặt → Hóa đơn điện tử**, nhập thông tin người bán, bật hoặc tắt công tắc và chọn **Lưu thay đổi**. Mặc định tắt cả khi nâng cấp từ bản cũ. Các máy POS dùng chung cơ sở dữ liệu đọc lại trạng thái mỗi lần mở thanh toán.
- Trong **Cài đặt → Kết nối HĐĐT**, thêm hồ sơ theo tên nhà cung cấp, MST, môi trường, loại hóa đơn, mẫu số và ký hiệu. Có thể lưu nhiều hồ sơ. Chỉ hồ sơ chính thức trùng MST người bán mới được chọn cho bản nháp mới. Bỏ chọn trước khi sửa hồ sơ đang dùng.
- Có thể để trống nhà cung cấp. Không nhập mật khẩu, khóa API hoặc token. Thử API Mắt Bão DEMO trong cửa sổ riêng.
- Các thao tác quản lý dùng cùng cơ chế giới hạn trên máy cục bộ như sao lưu. OC11 chưa có xác thực vai trò quản lý riêng. Lịch sử và thông tin người mua chỉ được mở trong Web quản lý trên máy này.

## Thu ngân

1. Trên màn hình chọn phương thức thanh toán, 3 nút **Tiền mặt · Chuyển khoản · Ghi nợ** nằm cùng 1 dòng ngang.
2. Nếu công tắc HĐĐT tắt hoặc không lấy được cấu hình, ô **Xuất hóa đơn điện tử** ẩn. Khi bật, ô này nằm ngay bên dưới 3 nút và mặc định bỏ chọn. Thanh toán thường không cần chờ cấu hình hay tạo hồ sơ.
3. Nếu khách yêu cầu xuất hóa đơn, tích **Xuất hóa đơn điện tử** ngay trên màn hình chọn phương thức (hỗ trợ cả **Tiền mặt**, **Chuyển khoản** và **Ghi nợ**), sau đó bấm phương thức và xác nhận như bình thường. Không cần nhập tên/MST khách hàng trên POS.
4. Với đơn **Tiền mặt** / **Chuyển khoản** không chọn khách, hồ sơ chờ mặc định là **Khách lẻ**. Với đơn **Ghi nợ**, hồ sơ chờ lưu tên khách nợ và gắn cảnh báo **Chưa thu nợ** cho tới khi thu đủ tiền. Nếu quản lý vừa tắt chức năng, máy chủ trả 409 và giữ nguyên đơn.
5. Nếu cần lập nháp sau khi chốt, vào **Bán hàng → Hóa đơn điện tử → Thêm từ đơn đã bán**. Khi chọn đơn đã gắn khách hàng, biểu mẫu tự điền sẵn thông tin khách của đơn (đơn chưa gắn khách mặc định **Bán cho người tiêu dùng**). Hồ sơ luôn lưu đúng thông tin người mua đang hiển thị trong biểu mẫu — bấm **Bán cho người tiêu dùng** để xuất cho khách lẻ ngay cả khi đơn có gắn khách.

## Tra cứu và dữ liệu

- Vào **Bán hàng → Hóa đơn điện tử** để tìm theo đơn bán, tên khách, MST, số hóa đơn, ngày tạo theo giờ Việt Nam, trạng thái hoặc nhà cung cấp. Mở **Xử lý** để xem bản chụp, bấm **Sửa người mua** (bổ sung tên công ty, MST, địa chỉ, email cho hồ sơ `DRAFT` qua `PUT /api/einvoice/records/{id}/buyer`) hoặc **Mở đơn bán gốc**. Khi tắt vẫn tra cứu được.
- Chức năng **Tra cứu MST** (`GET /api/einvoice/tax-lookup/{tax_code}`) chấp nhận MST 10 chữ số, MST 10 chữ số kèm `-3` chữ số chi nhánh và mã 12 chữ số (hộ kinh doanh/cá nhân). Khả năng trả dữ liệu của dịch vụ VietQR cho mã 12 chữ số chưa được khẳng định; nếu dịch vụ không có thông tin, OC11 trả mã 404 và thông báo rõ để nhập tay. Với mã 12 chữ số, biểu mẫu giữ nguyên loại khách đang chọn thay vì tự đổi sang **Doanh nghiệp**. Khi người dùng đổi đơn, đóng cửa sổ hoặc sửa MST trong lúc chờ phản hồi, lượt tra cứu cũ bị hủy/bỏ qua và không ghi đè các ô người dùng đã sửa trong lúc chờ.
- Với đơn đã thu đủ tiền mặt hoặc chuyển khoản, bấm **Phát hành DEMO** ngay tại dòng hồ sơ (hoặc **Phát hành Mắt Bão DEMO** trong modal chi tiết) để mở cửa sổ Mắt Bão DEMO với đúng đơn đã chọn sẵn. Đơn đang ghi nợ bị khóa phát hành cho tới khi thu đủ.
- Khi Mắt Bão DEMO xác nhận đã cấp số và cơ quan thuế tiếp nhận (`tax_status = 4`), OC11 tự động cập nhật hồ sơ `DRAFT` tương ứng trong `electronic_invoices` sang `ISSUED` kèm `provider='MATBAO'`, `environment='DEMO'`, `template_code='2'`, `invoice_series`, `invoice_number`, `external_id`, `lookup_code`, `tax_authority_code`, `tax_status=4`, `issued_at`. Thao tác đồng bộ đảm bảo không ghi trùng khi tra trạng thái nhiều lần. Đơn không có hồ sơ `DRAFT` sẽ không tự tạo bản ghi mới.
- **SQLite phiên bản 20** bổ sung 5 cột trên `electronic_invoices` (`environment`, `tax_authority_code`, `tax_status`, `lookup_code`, `template_code`). **SQLite phiên bản 22** bổ sung thêm cột `seller_tax_code` trên `electronic_invoices` (tự động điền lại cho hồ sơ cũ từ nhật ký `ISSUE_SENT` khi nâng cấp mà không mất dữ liệu) để ghi nhận đúng MST tài khoản Mắt Bão đã gửi hóa đơn. Hóa đơn có `environment = 'DEMO'` **không khóa** sửa/xóa đơn bán thật; hóa đơn chính thức (`PRODUCTION` hoặc hồ sơ cũ chưa gắn `environment`) vẫn khóa như trước.
- Bán hàng, kho, quỹ và công nợ vẫn dùng nghiệp vụ hiện có. Nếu có yêu cầu, OC11 lưu bản chụp trong cùng giao dịch SQLite với chốt đơn. Lỗi lưu nháp làm cả giao dịch quay lại trạng thái trước khi chốt. Mã yêu cầu giúp xử lý lần gửi lại cùng nội dung. Không ghi thêm doanh thu từ bản nháp.
- Mỗi bản nháp mới trong `electronic_invoices` lưu người bán, người mua, món, phụ thu, tổng tiền, phương thức thanh toán và cấu hình tại thời điểm lập. Đổi nhà cung cấp không chuyển hồ sơ cũ. Sửa đơn gắn cờ cần kiểm tra, hủy đơn hủy nháp. Thu nợ không tạo thêm yêu cầu.
- `einvoice_integration_settings` lưu lựa chọn chung, `einvoice_connections` lưu cấu hình và `einvoice_logs` lưu sự kiện cục bộ. Sao lưu thư mục dữ liệu trước khi nâng cấp. Database cũ được bổ sung cột mà không xóa dữ liệu. Hồ sơ cũ thiếu bản chụp hiển thị cảnh báo và dùng dữ liệu đơn hiện tại để tham khảo. Không tự chọn kết nối từ tên nhà cung cấp mặc định của phiên bản cũ.
- Với đơn bán thật, giai đoạn sau mới kết nối tài khoản chính thức Mắt Bão, xử lý thuế từng dòng (nếu cần), phát hành và tải hóa đơn. Cần kiểm thử riêng trên môi trường thử nghiệm trước khi chuyển nguồn phát hành.

## An toàn khi phát hành trực tiếp

- **Khóa sau khi gửi.** Từ lúc gửi hóa đơn chính thức, đơn bán và người mua bị khóa, kể cả khi chưa có mã cơ quan thuế. API đơn bán trả thêm `einvoice_sent`.
- **DEMO và chính thức tách máy chủ và đối chiếu đúng MST đã gửi.** DEMO chỉ nhận máy chủ thử của Mắt Bão, PRODUCTION không nhận máy chủ thử. Kiểm tra cả khi lưu lẫn khi phát hành, vì file `einvoice.env` có thể được sửa tay. Mỗi hồ sơ đã gửi lưu kèm `environment` và `seller_tax_code` (hồ sơ cũ trước phiên bản 22 tự suy ra từ nhật ký `ISSUE_SENT` nếu có). Khi tra trạng thái, tải XML/PDF hoặc lập lại bằng môi trường hoặc tài khoản MST khác, OC11 chặn trước khi gọi Mắt Bão (`409`) và báo rõ chính xác MST/môi trường cần dùng thay vì báo không tìm thấy. Không bao giờ lưu mật khẩu vào SQLite, sao lưu, nhật ký hay cloud.
- **Chống lỗi mã hóa file `einvoice.env`.** `einvoice.env` phải dùng mã hóa UTF-8. Nếu file bị lưu nhầm sang UTF-16, có byte NUL hoặc ANSI có dấu tiếng Việt, OC11 không làm sập trang cài đặt HĐĐT hay luồng bán hàng; trang **Cài đặt → Kết nối HĐĐT** báo rõ lỗi mã hóa, chặn phát hành/kiểm tra kết nối (`409`, không âm thầm dùng giá trị đọc sai), và cho phép lưu cấu hình UTF-8 mới sau khi xác nhận (tự động sao lưu dự phòng file cũ thành `einvoice.env.<timestamp>.bak` trong thư mục dữ liệu, không ghi mật khẩu ra thông báo hay nhật ký). Các thông báo lỗi kết nối trong `matbao_client.py` không ghi cứng chữ DEMO cho môi trường chính thức.
- **Ký hiệu theo năm.** Hai chữ số sau C/K phải trùng năm hiện tại theo giờ Việt Nam. Đầu năm cần lấy ký hiệu mới từ Mắt Bão.
- **Đơn đã phát hành DEMO vẫn xuất được hóa đơn chính thức.** Khi chuyển `einvoice.env` sang `PRODUCTION`, hồ sơ có `environment = 'DEMO'` (kể cả đã ở trạng thái `ISSUED` từ bài thử 2D hoặc chế độ DEMO trực tiếp) có thể phát hành chính thức, sửa người mua hoặc cập nhật theo đơn trước khi gửi. Lượt chính thức luôn sinh mã tham chiếu mới (không bao giờ dùng mã DEMO), ngoại trừ trường hợp trước đó đã có lượt `PRODUCTION` chưa rõ kết quả được lập lại theo `NOT_FOUND` thì vẫn dùng lại đúng mã tham chiếu `PRODUCTION` đó kể cả khi ở giữa có chạy DEMO. Kết quả DEMO cũ (số, ký hiệu, mã tra cứu, mã tham chiếu, mã CQT) được giữ trong `einvoice_logs` (`DEMO_REPLACED` cùng nhật ký `ISSUED` trước đó). Hồ sơ chính thức đã gửi/phát hành và hồ sơ cũ chưa gắn `environment` tuyệt đối không được gửi lại.
- **Khớp MST người bán khi phát hành chính thức.** Ở chế độ `PRODUCTION`, khi hai MST đều có dữ liệu, MST trong `einvoice.env` phải khớp cả MST người bán trong **Cài đặt → Hóa đơn điện tử** lẫn MST người bán trên bản chụp hồ sơ. Nếu lệch, hệ thống cảnh báo ngay khi lưu cấu hình và từ chối phát hành (`409`) mà không đăng nhập hay gọi API Mắt Bão. Ở chế độ `DEMO`, MST thử của Mắt Bão được phép khác MST thật của quán (chỉ hiện ghi chú thông tin) để vẫn thử nghiệm được. Hộp xác nhận phát hành luôn hiển thị tên và MST người bán.
- **Khóa cấu hình và tổng tiền lúc xác nhận.** `POST /api/einvoice/records/{id}/issue` bắt buộc gửi kèm `mode`, `template_code`, `invoice_series` và `total_amount` đúng như trên màn hình xác nhận. Máy chủ chỉ đọc `einvoice.env` một lần cho toàn bộ lượt gửi; nếu bất kỳ giá trị nào khác hiện tại thì trả `409` và không gửi gì. Giao diện tự tải lại cấu hình, dừng các hồ sơ còn lại (khi phát hành hàng loạt) và yêu cầu xác nhận lại.
- **Kiểm tra trước khi gửi.** OC11 kiểm tra cấu hình, MST người bán, bản chụp và tổng tiền trước khi gọi mạng; sau đó đăng nhập và kiểm tra số còn lại trước khi đánh dấu đã gửi. Lỗi mật khẩu, hết số hoặc không kết nối được giữ hồ sơ ở trạng thái chờ phát hành.
- **Đơn sửa sau khi lập hồ sơ.** Không phát hành được cho tới khi bấm **Cập nhật theo đơn** (`POST /api/einvoice/records/{id}/resync`). Người mua được giữ nguyên.
- **Lập lại hóa đơn** (`POST /api/einvoice/records/{id}/reopen`). Chỉ dùng khi cơ quan thuế từ chối cấp mã (trạng thái 6), hoặc khi Mắt Bão xác nhận không có mã tham chiếu sau ít nhất 10 phút. Trường hợp sau gửi lại đúng mã tham chiếu cũ để Mắt Bão chặn trùng. Lỗi ký (trạng thái 2) xử lý trên cổng Mắt Bão.
- **Sao lưu** được yêu cầu ngay khi hồ sơ được đánh dấu đã gửi và sau mỗi lần cập nhật kết quả.

## Ghi nhận hóa đơn đã xuất bên MISA

Dùng **Nhập hóa đơn MISA** ở đầu trang Hóa đơn điện tử, hoặc **Đã xuất bên MISA** trong chi tiết hồ sơ, để lưu ký hiệu, số và ngày hóa đơn. Không cần bật nhận yêu cầu HĐĐT.

- `POST /api/einvoice/orders/{id}/external` chỉ ghi vào OC11, không gọi MISA hay Mắt Bão. Hồ sơ thành `ISSUED`, `provider='MISA'`, đơn bị khóa sửa và xóa.
- Đơn được tính vào sổ S2a theo ngày hóa đơn. Doanh thu bán hàng trong các báo cáo khác không đổi.
- Hồ sơ đã phát hành DEMO được thay bằng hóa đơn MISA. Hồ sơ đã gửi chính thức thì không. Một số hóa đơn chỉ ghi cho một đơn.
- Nhập nhầm thì bấm **Bỏ ghi nhận MISA** (`DELETE /api/einvoice/records/{id}/external`) để hồ sơ trở về chờ phát hành.

## Kiểm thử

Chạy `python -m pytest backend/tests` ở thư mục gốc. Trong `manager-web`, chạy `npm ci`, `npm run build`, `node scripts/verify-pos-styles.mjs` và `npm run test:e2e` với Chromium của Playwright. Thử nghiệm trên dữ liệu giả, sau đó kiểm tra lại bản Portable với máy in của quán.

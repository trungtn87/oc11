# Hóa đơn điện tử V2 và thử nghiệm Mắt Bão

OC11 lưu hồ sơ yêu cầu để quán xử lý thủ công. Trạng thái **Chờ phát hành** chỉ xác nhận đã lưu bản nháp. Trước khi xuất bên ngoài, cần đối chiếu với hệ thống đang phát hành để tránh xuất trùng.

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

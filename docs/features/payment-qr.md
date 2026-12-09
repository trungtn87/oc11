# QR chuyển khoản trên phiếu tạm tính

## Phạm vi

POS cho thu ngân chọn **In QR chuyển khoản trên phiếu tạm tính**. Mã được tạo
riêng theo tổng tiền của đơn và tài khoản nhận tiền đã chọn. Phiếu vẫn là phiếu
tạm tính, có danh sách món và dòng **CHƯA THANH TOÁN**. Tính năng độc lập với HĐĐT.

QR được tạo trên máy chạy OC11; không gửi thông tin tài khoản/hóa đơn đến dịch vụ
tạo ảnh, không cần API key hay phí dịch vụ tạo QR. Khách dùng ứng dụng ngân hàng
để quét và xác nhận giao dịch. OC11 chưa tự đối soát giao dịch ngân hàng; chỉ
thu ngân xác nhận đã nhận tiền mới ghi nhận thanh toán theo luồng hiện có.

## Cấu hình một lần

1. Vào **Web quản lý → Thu chi → Tài khoản ngân hàng**.
2. Tạo/sửa tài khoản nhận tiền, chọn **Ngân hàng cho mã QR** từ danh sách.
3. Nhập số tài khoản và tên chủ tài khoản, lưu. Số tài khoản là chuỗi và giữ
   nguyên số `0` ở đầu. Đánh dấu mặc định nếu muốn POS đề xuất tài khoản này.
4. Trong **POS → Cài đặt máy in**, cấu hình máy thu ngân hoặc máy riêng cho
   mẫu **Tạm tính**. Dùng khổ giấy 80 mm.

Tài khoản cũ vẫn dùng được cho sổ quỹ. Khi nâng cấp, hệ thống không đoán ngân
hàng từ tên đã nhập; cần chọn ngân hàng trước lần tạo QR đầu tiên. Tài khoản
phải thuộc loại BANK và đang sử dụng. Thiếu ngân hàng, STK hoặc chủ tài khoản
thì hiện hướng dẫn cấu hình, không in một QR thiếu thông tin.

## Cách sử dụng

### Từ màn hình tính tiền

1. Mở đơn đang phục vụ → **Thanh toán** để vào màn hình tổng tiền.
2. Bấm **In tạm tính**.
3. Tùy chọn **In QR chuyển khoản trên phiếu tạm tính** mặc định tắt.
   Giữ tắt để in phiếu hiện hành; bật để chọn tài khoản nhận tiền và xem QR.
4. Kiểm tra ngân hàng, STK, chủ tài khoản và số tiền; bấm **In tạm tính có QR**.

Phiếu bao gồm QR, ngân hàng, STK, chủ tài khoản, số tiền và nội dung
`OC11 <mã đơn>`, ví dụ `OC11 BH000001`. QR dùng **tổng tiền đơn đã lưu**, bao gồm
phụ thu. Nếu tổng bằng 0, POS thông báo không cần QR chuyển khoản.

### Khi đã chọn phương thức Chuyển khoản

Trong cửa sổ thanh toán, chọn **Chuyển khoản** rồi chọn tài khoản nhận tiền.
POS hiển thị cùng QR và nút **In tạm tính có QR**. Sau khi kiểm tra tiền thực
tế đã vào tài khoản, thu ngân nhập **Tiền thực thu** nếu cần và bấm
**Xác nhận đã nhận tiền**.

Thay đổi Tiền thực thu không đổi số tiền trong QR: yêu cầu chuyển khoản luôn
là tổng hóa đơn, còn Tiền thực thu là số tiền thực tế thu ngân ghi nhận. In,
in lại và lỗi máy in không tự đóng đơn hoặc tạo bút toán thu tiền.

## Khi dữ liệu thay đổi hoặc in lỗi

- Đổi tài khoản sẽ ẩn QR cũ ngay và tạo mã cho tài khoản mới. Phản hồi đến muộn
  không được thay thế QR của tài khoản đang chọn.
- Tổng tiền đổi sau khi mở cửa sổ: OC11 chặn in theo tổng cũ. **Tải lại QR**
  đọc lại hóa đơn và danh sách tài khoản để tạo mã mới.
- Sửa ngân hàng/STK của cùng tài khoản ở một phiên khác: OC11 chặn in nếu mã
  đã xem không còn khớp. Tải lại và kiểm tra người nhận trước khi in.
- Máy in hết giấy/mất kết nối: hiện lỗi và cho in lại. Đơn vẫn chưa thanh toán.
- Đơn đã thanh toán, ghi nợ hoặc hủy: không tạo/in thêm QR yêu cầu chuyển tiền.

## Dữ liệu và API

Thêm `fund_accounts.bank_bin TEXT NULL`; migration chạy được nhiều lần, không
đổi số dư, STK hoặc ngân hàng đã lưu. Client cũ không gửi BIN vẫn sửa quỹ được;
nếu client cũ đổi tên ngân hàng, BIN bị xóa để tránh dùng mã ngân hàng cũ.

Danh sách ngân hàng là snapshot offline từ
[VietQR API v3](https://api.vietqr.io/v3/banks) ngày 09/12/2026: 78 bản ghi,
77 BIN khác nhau. Theo [tài liệu API Banks](https://www.vietqr.io/api-bank),
BIN trùng lấy tổ chức đứng trước; `transferSupported` mô tả app chuyển tiền
nên không dùng để loại ngân hàng nhận. Danh sách được cập nhật cùng mã nguồn.

| API | Mục đích |
| --- | --- |
| `GET /api/fund-accounts/banks` | Danh sách ngân hàng để cấu hình |
| `POST /api/pos/orders/{id}/payment-qr` | Xem QR từ đơn và tài khoản được chọn |
| `POST /api/pos/orders/{id}/print-payment-qr` | In phiếu tạm tính có QR |
| `POST /api/pos/orders/{id}/print-estimate` | Giữ luồng phiếu tạm tính không QR |

Hai API QR nhận `fund_account_id` và `expected_total_amount`. API in còn bắt
buộc `expected_qr_payload` là chuỗi QR đã xem. Backend tính lại tổng/QR từ
database, từ chối trường tiền do client tự bổ sung và trả `409` khi dữ liệu
đã thay đổi. Tạo mã và dựng nội dung phiếu dùng cùng một read transaction;
thả transaction trước khi chờ máy in. Các API này không ghi vào DB.

## In và kiểm chứng

Payload theo [SDK VietQR tham chiếu](https://github.com/vietqr/vietqr-node/blob/main/lib/payload.js):
QRIBFTTA, VND (`704`), BIN, STK, số tiền, nội dung và CRC16/CCITT-FALSE.
Các [fixture chính thức](https://github.com/vietqr/vietqr-node/blob/main/test/index.js)
được dùng để đối chiếu. Python `qrcode` tạo ma trận; không cần Pillow trong sản phẩm.

QR trên giấy được GDI vẽ đen trắng trực tiếp, dùng số dot nguyên theo DPI,
chừa viền trắng 4 module và chiều cao giấy bổ sung. QR rộng xấp xỉ 45–50 mm
trên các fixture 203/300 DPI. Không in payload thành chữ hoặc tải ảnh qua URL.

Kiểm tra tự động:

```bash
python -m pytest backend/tests
cd manager-web
npm install
npm run build
npx playwright install chromium
npm run test:payment-qr
```

Trên Windows:

```powershell
python backend/scripts/check_payment_qr_windows.py
```

CI kiểm payload chuẩn; migration/legacy; tổng tiền và phụ thu; tài khoản khác
mặc định; dữ liệu cũ; lỗi/in lại không ghi đơn/quỹ/kho. Playwright kiểm tùy chọn
bật/tắt, đổi tài khoản với phản hồi đến muộn, lỗi máy in, tải lại tổng mới và
xác nhận thu tiền riêng biệt ở cửa sổ 1280 px và 390 px. Fixture là dữ liệu QA,
mọi API của UI smoke được giả lập, không thực hiện chuyển tiền.

Windows CI compile nguyên C# production rồi gọi riêng hàm vẽ QR trên bitmap
203/300 DPI; so từng module, viền trắng và vùng hiển thị. Không gọi máy in.

**Nghiệm thu tại quán vẫn cần:** in một phiếu bằng máy in đang dùng, quét bằng
ứng dụng ngân hàng, đối chiếu người nhận/số tiền/nội dung trước khi chuyển.
Máy in, driver và ứng dụng ngân hàng thực tế không được thay thế bằng CI.
Chưa đánh dấu LOCK cho đến khi chủ dự án nghiệm thu.

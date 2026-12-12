# Android UI/UX refresh — Ốc 11

## Mục tiêu

Đồng bộ toàn bộ giao diện Android nhập hàng và kiểm kho, dựa trên các chức năng
đang có. Giữ nguyên API, cơ sở dữ liệu, dữ liệu phiếu, cách tính tiền, giá nhập gợi ý,
quỹ thanh toán và cơ chế chỉ đồng bộ khi người dùng bấm nút.

## Phạm vi giao diện

| Màn hình / trạng thái | Thay đổi |
| --- | --- |
| Trang nhập hàng | Header gọn, tác vụ chính/phụ rõ, thẻ trạng thái offline và kết nối |
| Danh sách phiếu nhập | Tách nhà cung cấp, tiền, thời gian, mã phiếu và trạng thái; nút sửa/xóa riêng |
| Danh sách phiếu kiểm | Cùng bố cục, badge và cách hiển thị lỗi với phiếu nhập |
| Tạo / sửa phiếu nhập | Nhóm thông tin phiếu, lựa chọn thanh toán, danh sách hàng và tổng tiền |
| Thêm hàng hóa | Nhãn cố định cho tên, đơn vị, số lượng và đơn giá; form cuộn khi mở bàn phím |
| Kết nối máy tính | Ô địa chỉ có nhãn, hướng dẫn ngắn, cùng bộ nút lưu/hủy |
| Kiểm kho / sửa phiếu kiểm | Thẻ hàng dễ đọc, nhãn số thực tế kèm đơn vị, nút lưu cố định ngoài vùng cuộn |
| Tìm kiếm / bộ lọc kiểm kho | Giữ thao tác hiện tại, dùng cùng kiểu input và nút phụ |
| Xác nhận / báo lỗi | Theme dialog chung; nút xóa dùng màu lỗi; nội dung dài có thể cuộn |
| Rỗng / chờ / đã đồng bộ / lỗi | Cùng hệ màu và cách trình bày; luôn có nhãn chữ, không chỉ dựa vào màu |

## Ảnh chụp giao diện

Ảnh chụp trực tiếp từ APK trên giả lập Android nằm trong artifact
**OC11-Android-UI-Smoke** của workflow **Build Android APK** ở
[PR #40](https://github.com/trungtn87/oc11/pull/40/checks).
Bộ ảnh bao gồm trang nhập hàng, kết nối, tạo phiếu, thêm hàng, kiểm kho,
xác nhận và báo lỗi ở 360dp, cùng các form 320dp / cỡ chữ 130%.

Tên hàng, số tiền và địa chỉ máy tính trong ảnh là dữ liệu QA được tạo bởi
`mobile-app/tools/ui_smoke.py`, không phải dữ liệu tại quán và không được đóng gói
vào app. Ảnh đi kèm cây accessibility, kết quả từng kịch bản và payload đã lưu.

## Hệ thống giao diện

`AppUi.java` cung cấp các thành phần trình bày dùng chung cho hai Activity.
`colors.xml` và `styles.xml` áp dụng màu/chữ cho theme Android và dialog native.

| Thành phần | Quy tắc |
| --- | --- |
| Nền / surface | `#F5F7F6` / `#FFFFFF` |
| Màu chính | `#126B50`, nền nhạt `#E7F3EC` |
| Chữ chính / phụ | `#18352B` / `#5C7168` |
| Chờ đồng bộ | `#9A5B10` trên `#FFF3DE` |
| Lỗi / xóa | `#B42318` trên `#FFF0EE` |
| Chữ | Font hệ thống sans-serif, kích thước sp, giữ khoảng đệm cho dấu tiếng Việt |
| Khoảng cách | Theo nhịp 4/8; lề trang 20dp, đệm thẻ 16dp |
| Bo góc | Thẻ 16dp, nút và input 12dp |
| Vùng chạm | Nút cao tối thiểu 48dp, input tối thiểu 52dp; chiều cao tăng theo nội dung |
| Nhãn nhập liệu | Nhãn cố định, `labelFor`, placeholder chỉ làm ví dụ |
| Bàn phím / thanh hệ thống | Android 30+ xử lý system-bar, cutout và IME insets; Android 24–29 dùng decor + adjustResize |

Thanh toán vẫn giữ cách khóa lựa chọn đang chọn như trước. `state_selected` chỉ
đổi hình thức của lựa chọn đó để phân biệt với nút bị vô hiệu hóa thông thường.

## Icon ứng dụng

Biểu tượng mới là vỏ ốc / hình xoắn ốc xanh trầm, với hai nét râu ngắn gợi số 11.
Khi hiển thị trên launcher, mark có nền xanh mint `#E7F3EC`, cùng bảng màu giao diện.

- Ảnh gốc được tạo bằng **imagegen tích hợp**, giữ nguyên PNG có alpha, không hậu kỳ.
- Asset: `mobile-app/app/src/main/res/drawable-nodpi/ic_launcher_mark.png`.
- Android 24–25 dùng tile legacy; Android 26+ dùng adaptive icon; Android 33+ có
  lớp monochrome dùng lại alpha của mark.
- Foreground adaptive có khoảng lùi 20% mỗi cạnh. Vùng nét nhìn rõ nằm trong vùng
  an toàn 66dp; các biến thể chỉ thay cách hiển thị icon, không đổi Activity hay nghiệp vụ.
- [Prompt tạo icon](android-icon-prompt.md).

## Các hành vi được giữ nguyên

- `ApiClient.java`, `LocalStore.java`, schema DB và preference keys không thay đổi.
- Chỉ nút Đồng bộ gọi `syncManually`; không thêm đồng bộ tự động.
- Đồng bộ vẫn kiểm tra health, gửi phiếu nhập, gửi phiếu kiểm, tải đủ sáu bộ dữ liệu,
  rồi cập nhật cache.
- Chỉ phiếu chưa đồng bộ được sửa/xóa; giữ giới hạn hiển thị 40 phiếu nhập và
  30 phiếu kiểm.
- Nhập hàng giữ CASH / quỹ Đi chợ ID 3, BANK / BIDV ID 1; giữ validation, payload,
  thời gian và ID đồng bộ khi sửa phiếu.
- Tổng tiền vẫn cộng `Math.round(quantity * unit_price)` từng dòng.
- Chọn đơn vị và gợi ý giá giữ nguyên thứ tự ưu tiên và cơ chế chống callback trễ
  ghi đè giá người dùng đã nhập.
- Kiểm kho vẫn xếp tồn tăng dần, giữ nháp khi tìm/lọc, phân biệt bỏ trống và số 0,
  chỉ lưu hàng đã nhập thực tế.
- Sửa phiếu kiểm giữ mốc tồn/revision cũ, chỉ đổi mốc sau xác nhận của người dùng.

## Xác minh

Rà soát diff đã đối chiếu các helper nghiệp vụ với mã gốc. Các helper tính tiền,
tìm hàng/đơn vị/quỹ, chuyển đổi và gợi ý giá giữ nguyên. `syncManually` chỉ đổi
nhãn nút. `saveStocktake` chỉ đổi lớp trình bày dialog lỗi.

Build APK dùng workflow **Build Android APK** có sẵn: Java 17, Gradle 8.9,
Android SDK 35, `gradle :app:assembleDebug`. Kết quả từng lần chạy nằm trong PR.

Job **Android UI smoke (API 35)** dùng chính APK vừa build trên giả lập Android 15.
Script `mobile-app/tools/ui_smoke.py` chỉ chấp nhận emulator, dùng dữ liệu QA riêng
trong sandbox của app và không được bấm Đồng bộ. Bài kiểm tra bao gồm:

- Mở trang chính, cấu hình, tạo phiếu, thêm hàng và kiểm kho; chụp ảnh native cùng
  cây accessibility để kiểm tra bố cục ở 360dp và 320dp / cỡ chữ 130%.
- Giữ form mở khi dữ liệu chưa hợp lệ; chọn đơn vị và giá gợi ý; giữ giá sửa tay.
- Đối chiếu payload phiếu nhập đã lưu với BANK / ID 1, số lượng và giá đã nhập.
- Kiểm số 0 khác bỏ trống, dialog lỗi số âm, xác nhận mốc tồn mới và payload phiếu kiểm.
- Xác nhận bàn phím đang mở ở các ảnh kiểm tra IME và không phát sinh request API.

Ảnh chụp và kết quả nằm trong artifact **OC11-Android-UI-Smoke** của workflow.
Dữ liệu QA chỉ tồn tại trong công cụ kiểm tra, không được đóng gói vào APK.

Các bước nghiệm thu trên thiết bị:

1. Mở trang chính ở màn hình hẹp và cỡ chữ lớn; kiểm tra tiêu đề, nút Kết nối,
   tên nhà cung cấp dài, số tiền và nhãn trạng thái.
2. Mở/cancel/lưu cấu hình kết nối; xác nhận việc lưu không tự gọi đồng bộ.
3. Tạo và sửa phiếu nhập; thử cả hai cách thanh toán; thêm/bỏ hàng; kiểm tra tổng tiền.
4. Trong form thêm hàng, chọn hàng/đơn vị, sửa giá gợi ý; kiểm tra giá sửa tay
   không bị ghi đè bởi callback đơn vị đến trễ.
5. Mở bàn phím ở từng form; cuộn được đến trường cuối, nút lưu/thêm vẫn dùng được.
6. Kiểm kho: tìm/lọc sau khi nhập số; phân biệt trống và 0; thử số âm/không hợp lệ;
   lưu rồi mở sửa, hủy/xác nhận lấy mốc tồn mới.
7. Xác nhận/xóa phiếu chưa đồng bộ; kiểm tra phiếu đã đồng bộ không có thao tác này.
8. Kiểm tra đồng bộ LAN với máy tính thật, cả thành công và xung đột revision.

APK debug của CI là bản thử nghiệm. Việc cập nhật thiết bị đang có dữ liệu offline
cần cùng khóa ký với bản đã cài; xem hướng dẫn có sẵn trong
[`features/stocktake-offline.md`](features/stocktake-offline.md).

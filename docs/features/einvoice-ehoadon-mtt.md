# HĐĐT V2 · Giai đoạn 2 · eHoaDon Online từ máy tính tiền

## Phần đã có trong 2A ngoại tuyến

Từ [khung giai đoạn 1](https://github.com/trungtn87/oc11/pull/72), OC11 bổ sung [thao tác thử](einvoice.md) bằng dữ liệu cố định. Các mục đánh số phía dưới là thiết kế khi có sandbox và cho 2B. Chưa triển khai kết nối mạng, lưu bí mật, ký số, worker hoặc duyệt đơn thật. Việc chạy được bản mẫu chưa xác nhận hợp đồng API hay quyết định lựa chọn nhà cung cấp.

- SQLite v2 bổ sung `adapter_code`. Hồ sơ cũ giữ `MANUAL` kể cả trùng tên dịch vụ. Chỉ có một hồ sơ `EHOADON_ONLINE_MOCK`. Bảng `einvoice_dispatches` hiện chỉ cho phép SANDBOX, lưu GUID, phiên bản, dữ liệu và kết quả thử, không liên kết đơn hay nháp. Khi mở rộng sang dữ liệu thật cần migration riêng.
- `backend/app/ehoadon_mock.py` chứa quy tắc và phản hồi giả định. `einvoice_sandbox.py` xử lý đồng bộ bằng giao dịch SQLite cục bộ. Không đặt lệnh gọi mạng trong giao dịch này. Khi tích hợp dịch vụ khác, dùng mã adapter riêng, giữ nguyên lịch sử và không tự chuyển các lượt thử.
- Mọi đường dẫn dưới đây có tiền tố `/api/einvoice`, chỉ mở trên máy thu ngân, dùng header `X-OC11-Local: 1`. Thành công trả 200, lệnh sai phiên bản hoặc không đúng bước trả 409. Không nhận URL, token, ID đơn hay dữ liệu khách hàng.

| API nội bộ đã triển khai | Dữ liệu và kết quả |
|---|---|
| `POST /sandbox/check` | Chọn `scenario`, kiểm tra giả lập và trả lượt READY, ký hiệu, GUID và phiên bản hồ sơ. |
| `POST /connections/{id}/sandbox-runs` | Nhận `revision, guid, serial, buyer`. Cùng lượt và dữ liệu trả lại kết quả cũ. |
| `POST /dispatches/{id}/send` | Cần `version, confirm_id` đúng một ID mẫu ở CREATED. |
| `POST /dispatches/{id}/refresh` | Nhận `version`. Chỉ mô phỏng bảo đảm tìm lại được ID bằng GUID và trả `mockTaxResult`. |
| `GET /sandbox/runs`, `GET /dispatches/{id}` | Danh sách 20 lượt gần đây và chi tiết để mở lại. |
| `GET /dispatches/{id}/files/{pdf hoặc xml}` | Chỉ cho phép DONE và ACCEPTED. Tệp sinh cục bộ theo mẫu OC11. |

Trước khi dùng sandbox bên ngoài, xác minh pháp nhân, bên truyền nhận, môi trường cách ly, hợp đồng hỗ trợ ngoài giờ, khả năng xuất toàn bộ XML và quy trình chuyển nhà cung cấp. Chạy lại các ca kiểm thử trên dữ liệu được bên cung cấp cấp phép, đặc biệt ca mất phản hồi sau khi họ đã nhận lệnh.

## 1. Quyết định cho quán

**Mốc 2A** — Kiểm tra kết nối và chạy một hóa đơn giả trong **Cài đặt → Kết nối HĐĐT**. Chỉ dùng hồ sơ `SANDBOX` loại `CASH_REGISTER` có máy chủ thử được xác nhận. Không đọc đơn thật, không đổi kết nối chính, không tạo đơn mẫu trong quỹ/kho. Mọi đơn bán vẫn đi theo giai đoạn 1.

**Mốc 2B** — Sau nghiệm thu 2A và chốt nguồn phát hành, quản lý duyệt **từng hồ sơ mới** tại **Bán hàng → Hóa đơn điện tử**. Thu ngân vẫn thanh toán, giải phóng bàn và in phiếu ngay. Lỗi mạng sau chốt được xử lý trên hồ sơ, không bấm thanh toán lại. Chưa mở phát hành tự động toàn quán.

Phạm vi này giữ cơ chế ghi nhận theo yêu cầu của OC11. Nếu quán phải xuất cho mọi giao dịch, cần chốt riêng chính sách bao phủ đơn, khách không cung cấp thông tin, thời điểm lập và hạn truyền với kế toán trước khi dùng thật. Không dựa vào việc khách có tích ô để kết luận nghĩa vụ thuế.

| Tình huống | Cách xử lý đề xuất |
|---|---|
| Tắt tiếp nhận, không tải được cấu hình hoặc không tích ô | Giữ thanh toán thường. Nếu đã yêu cầu mà công tắc vừa tắt, giữ lỗi 409 hiện có. Tắt tiếp nhận vẫn xem và đối soát được hồ sơ cũ. |
| Quán còn dùng CUKCUK hoặc kênh khác | Giữ nguồn `MANUAL`. Chốt mốc chuyển theo MST, ký hiệu, đơn cuối của kênh cũ và người xác nhận. Không quét gửi các nháp đang tồn. |
| Lập yêu cầu sau chốt | Giữ đường tạo nháp hiện tại. Đơn trước mốc chuyển, không rõ nguồn, thiếu thời điểm lập hoặc đã xuất bên ngoài chỉ được đối soát thủ công. |
| Thử xong hoặc đổi hồ sơ A sang B | Không tự kích hoạt thật. Hóa đơn thuộc A không dùng tài khoản B. Có thể tra trạng thái của A sau khi bỏ chọn nếu còn đúng thông tin xác thực. |

## 2. Điểm nối với mã đang chạy

| Tệp | Giữ nguyên | Bổ sung khi triển khai |
|---|---|---|
| [PosApp.tsx](../../manager-web/src/PosApp.tsx), [InvoiceBuyer.tsx](../../manager-web/src/InvoiceBuyer.tsx) | Bước REVIEW, `invoice_request_id`, người mua độc lập khách ghi nợ. POS chỉ đọc `/availability`. | Đổi nhãn ô thành **Yêu cầu HĐĐT** khi 2B. Thông báo “Đã lưu yêu cầu. Quản lý sẽ kiểm tra trước khi phát hành.” Không đưa khóa, dữ liệu người mua khác hoặc nút gửi thuế lên POS. |
| [sales.py](../../backend/app/sales.py) | `pay_order` dùng `BEGIN IMMEDIATE`, kiểm tra phiên bản, tổng tiền, chốt đơn và lập nháp cùng giao dịch. Lỗi ghi nháp vẫn rollback. | Không HTTP trong giao dịch. Thêm kiểm tra khóa trước sửa, mở lại và hủy, đồng bộ `can_edit` và `can_delete`. Thu nợ giữ nguyên quy tắc không tạo HĐĐT lần hai. |
| [einvoice_policy.py](../../backend/app/einvoice_policy.py) | `order_snapshot`, `create_draft`, `log_event`. Mỗi đơn tối đa một hồ sơ qua luồng hiện tại. | Lưu thêm phiên bản dữ liệu, thời điểm chốt gốc, nguồn phát hành và cơ sở tính thuế khi đủ điều kiện 2B. Giữ nháp thiếu dữ liệu ở chế độ thủ công. |
| [einvoice.py](../../backend/app/einvoice.py) | `admin` dùng `local_only`. Hồ sơ dùng cho đơn bán phải là `PRODUCTION` cùng MST. Giữ nguyên 409 khi chọn sandbox. | Thêm đường kiểm tra, chạy thử, xem trước nghiệp vụ và đối soát riêng. Giữ `/api/einvoice/publish` không tồn tại. |
| [database.py](../../backend/app/database.py), [main.py](../../backend/app/main.py) | SQLite WAL trên PC, sao lưu trước nâng cấp, khôi phục khi khởi động. | Thêm bảng tiến trình. Một tác vụ nền trong backend FastAPI xử lý hàng chờ sau khởi tạo DB. Không chạy từ POS, Manager, Android hay từng tab trình duyệt. |
| [EinvoiceSettings.tsx](../../manager-web/src/EinvoiceSettings.tsx), [EinvoicePage.tsx](../../manager-web/src/EinvoicePage.tsx) | Hai tab cài đặt, bảng kết nối, lọc lịch sử, cửa sổ chi tiết và liên kết đơn gốc. | Thêm thao tác ngay trên dòng kết nối và trong chi tiết hồ sơ. Giữ phân trang 25 dòng. Không dùng danh sách 500 đơn gần nhất để đối soát. |

## 3. Dữ liệu và ràng buộc

### Tận dụng bốn bảng hiện có

- `einvoice_integration_settings` là cấu hình **một người bán**. `enabled` chỉ điều khiển tiếp nhận. Đề xuất thêm `issuance_source` mặc định `MANUAL`, `cutover_at` và `cutover_order_id` tại 2B. Đơn đủ điều kiện phải có ID vượt mốc, chốt lần đầu sau thời điểm chuyển, đúng MST và không có bằng chứng đã xuất ở kênh khác. Trường hợp bàn mở trước mốc nhưng chốt sau đó cần đối soát riêng. Chỉ cho phép `OC11_REVIEW` khi quản lý đã đối chiếu kênh cũ, đúng kết nối, phiên bản và MST. Bỏ chọn hoặc đổi kết nối trả nguồn về thủ công, ghi nhật ký. Việc gửi thật còn cần mở quyền tại máy hiện tại.
- `einvoice_connections.provider` hiện là chuỗi tự nhập. Dùng mã riêng `adapter_code` với giá trị mặc định `MANUAL` và lựa chọn rõ `EHOADON_ONLINE`. Không suy ra từ tên. Giữ `environment`, `company_tax_code`, `template`, `invoice_series` và `revision`. Khóa sửa khi đang được chọn hoặc còn giao dịch chưa rõ kết quả. Đổi cấu hình tăng revision và yêu cầu kiểm tra lại.
- `electronic_invoices` tiếp tục giữ bản chụp, `request_id`, `request_hash`, `connection_id`, `needs_review`, `external_id`, `invoice_number`, `invoice_series`, `issued_at`. Không mở rộng CHECK trạng thái nghiệp vụ bằng các mã mạng. Hồ sơ cũ không có snapshot, `mode=MANUAL`, không kết nối, thiếu thông tin thuế hoặc có cờ cần kiểm tra không được nhập hàng chờ. Dữ liệu dự phòng từ đơn hiện tại trong preview chỉ dùng để xem.
- `einvoice_logs` ghi sự kiện theo mã tiến trình, người thao tác, phiên bản, loại lệnh, mã kết quả và thời gian. Với sandbox để `invoice_id=NULL`. Không ghi nguyên JSON giao dịch, URL có mã tra cứu, token, TenantId, mật khẩu, PDF/XML hoặc thông tin người mua.

**Điểm dễ rò rỉ dữ liệu.** Hiện `profiles()` trả cả dòng, `save_profile()` ghi cả dòng vào log, `create_draft()` sao chép `dict(profile)`. Trước khi thêm cấu hình phải chuyển cả ba sang danh sách trường công khai. Giữ bí mật ngoài SQLite, `settings.json`, tệp sao lưu và trình duyệt. Đề xuất Windows Credential Manager theo định danh bản cài, hồ sơ, revision, môi trường và MST. Giữ liên kết xác thực của phiên bản cũ để tra cứu. Khi thiếu, chỉ cho phép cấp lại sau khi đối chiếu danh tính người bán, không dùng bản mới thay thế. Backend giữ token trong bộ nhớ. Khóa chứng thư và thông tin đăng nhập không nằm trong bản chụp.

### Một bảng tiến trình đề xuất

DDL dưới đây để thử trên **database tạm** sau khi OC11 khởi tạo schema giai đoạn 1. Chưa phải migration. `external_id` thực chỉ lưu trong `electronic_invoices`. Kết quả thử dùng `test_external_id`. Một dòng duy nhất cho hồ sơ thật được cập nhật theo phiên bản, không tạo dòng khác để thử lại.

```sql
CREATE TABLE IF NOT EXISTS einvoice_dispatches (
    id INTEGER PRIMARY KEY,
    invoice_id INTEGER UNIQUE REFERENCES electronic_invoices(id) ON DELETE RESTRICT,
    connection_id INTEGER NOT NULL REFERENCES einvoice_connections(id) ON DELETE RESTRICT,
    connection_revision INTEGER NOT NULL CHECK (connection_revision > 0),
    environment TEXT NOT NULL CHECK (environment IN ('SANDBOX','PRODUCTION')),
    guid TEXT NOT NULL UNIQUE,
    test_external_id TEXT,
    payload_hash TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN (
        'READY','CREATING','CREATE_UNKNOWN','CREATED','SENDING',
        'SEND_UNKNOWN','SENT','REVIEW','DONE','STOPPED'
    )),
    provider_status INTEGER,
    tax_result TEXT NOT NULL DEFAULT 'UNKNOWN'
        CHECK (tax_result IN ('UNKNOWN','ACCEPTED','REJECTED')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_check_at TEXT,
    last_error_code TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK ((environment='SANDBOX' AND invoice_id IS NULL)
        OR (environment='PRODUCTION' AND invoice_id IS NOT NULL AND test_external_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_einvoice_dispatch_due
    ON einvoice_dispatches(phase,next_check_at);
```

- Tạo `guid` một lần. Với sandbox, mã này cũng là mã yêu cầu của lượt thử, lưu mã và phiên bản bộ mẫu giả trong sự kiện khởi tạo để tái lập. Không nhận GUID của đơn thật để chạy thử. `request_id` chống gửi lại thanh toán cục bộ, `guid` đối chiếu nhà cung cấp. Chưa có đảm bảo eHoaDon chống trùng theo GUID. `payload_hash` tính từ dữ liệu nghiệp vụ đã chuẩn hóa, gồm GUID, phiên bản ánh xạ và thời điểm lập cố định. Lập payload từ snapshot bất biến hoặc bộ mẫu giả có phiên bản. Sai hash thì dừng.
- Trong giao dịch ghi, đối chiếu môi trường và revision thực của kết nối, MST, loại hóa đơn, hồ sơ đúng đơn, trạng thái đơn, cờ kiểm tra, nguồn và quyền gửi. Ràng buộc SQL không tự xác minh các quan hệ này. Chặn một mã ngoài gắn hai hồ sơ cùng nhà cung cấp, môi trường và MST. Khi lưu ID thật, cập nhật cả hồ sơ, tiến trình và log trong cùng giao dịch.
- Khi triển khai tăng `SCHEMA_VERSION` theo phiên bản kế tiếp, chạy quy trình sao lưu trước nâng cấp, kiểm tra cột trước ALTER, khởi tạo lặp được và không tạo tiến trình từ dữ liệu cũ. Sau [khôi phục](backup-restore.md), chuyển máy hoặc phát hiện DB bị quay lùi, khóa ghi ra ngoài ở cấp máy **trước khi** khởi động tác vụ nền. Đối chiếu cả giai đoạn sau mốc backup với cổng nhà cung cấp. Có thể đã xuất hóa đơn mà DB khôi phục chưa từng ghi nhận. Không gửi bù theo mã BH hoặc ID SQLite.

## 4. Trải nghiệm trên màn hình hiện có

### Cài đặt → Kết nối HĐĐT

Giữ nút **Thêm kết nối**, **Sửa** và **Chọn sử dụng**. Với bộ kết nối eHoaDon Online, thêm **Kiểm tra**. Chỉ hiện **Thử hóa đơn mẫu** ở dòng thử nghiệm. Tách biểu mẫu xác thực khỏi lưu hồ sơ. Không cho nhập URL tùy ý. Hiện tên miền được phép, môi trường, MST, lần kiểm tra và lý do chưa sẵn sàng.

```text
Thử nghiệm · eHoaDon Online                    Không dùng đơn bán thật
1  Tài khoản     [Cấp thông tin truy cập]      [Kiểm tra kết nối]
2  Mẫu MTT       [Chọn ký hiệu đã xác minh ▾]  Chứng thư thử •••• 2418
3  Dữ liệu mẫu   Món 150.000 + Sốt 3.000 + Dịch vụ 7.000 = 160.000 đ
4  Kết quả       ID thử · trạng thái · lỗi     [Tạo mẫu] [Kiểm tra lại]
```

Chỉ cho **Gửi thử một hóa đơn** khi đã có ID thử, biết rõ môi trường cách ly CQT thật và tắt tự gửi. Xác nhận lại mã hồ sơ thử cùng ID. Mở PDF/XML thử sau khi kiểm tra trạng thái. Không đưa hóa đơn thử vào lịch sử đơn bán, báo cáo, quỹ, sổ S1a-HKD hoặc ảnh phiếu.

### Bán hàng → Hóa đơn điện tử

Thêm cột **Xử lý** cạnh **Trạng thái**, bộ lọc **Cần đối soát**. Phân biệt “Nháp tại quán”, “Đã tạo trên eHoaDon”, “Đã gửi, chờ đối soát” và “Đã phát hành”. Khi có tiến trình, ưu tiên nêu hành động tiếp theo thay cho nhãn chung “Chờ phát hành”.

```text
HĐ-42 · BH000123                        Tổng đơn      160.000 đ
Người bán · MST · Ký hiệu               Thực thu      150.000 đ
Người nhận hóa đơn                      Chênh lệch     10.000 đ
Món / phụ thu     SL   Tiền trước thuế    Thuế     Thành tiền
Cảnh báo   Cần xác nhận cơ sở tính tiền và thuế trước khi duyệt
[Đơn gốc]  [Xem lịch sử]                [Duyệt tạo trên eHoaDon]
```

Nút duyệt bị khóa khi có cảnh báo chặn. Xem trước phải chỉ rõ lý do và hướng xử lý. Khi thao tác có kết quả không rõ, chỉ hiện **Đối soát**, không hiện **Tạo lại**. Khi đủ điều kiện có **Gửi một hóa đơn**, **Tra trạng thái**, **Tải XML**, **Tải PDF**, **In mã tra cứu**. Không chỉnh sửa bản chụp ngay trong cửa sổ này.

[Ảnh phiếu thanh toán](receipt-image.md) và [QR chuyển khoản tạm tính](payment-qr.md) vẫn giữ chức năng cũ. Với duyệt sau chốt, phiếu in lần đầu có thể chưa có URL. In mã tra cứu riêng từ Manager sau khi xác minh URL HTTPS thuộc miền cho phép và đúng hồ sơ. Không tự in lại phiếu thanh toán, không tự gửi cho khách.

## 5. Hợp đồng API đề xuất

Đặt dưới `/api/einvoice`, trong router `admin` hiện có. Backend chọn adapter và máy chủ từ cấu hình đã kiểm tra. Không nhận URL, XML hay payload hóa đơn tùy ý từ trình duyệt. Dùng kiểm tra nguồn gọi nhất quán với [#76](https://github.com/trungtn87/oc11/issues/76). `local_only` chỉ hạn chế máy truy cập. Phải có quyền quản lý để cấp bí mật, chuyển nguồn và duyệt thật, phối hợp với [#88](https://github.com/trungtn87/oc11/issues/88).

| Mốc | Lệnh nội bộ | Quy tắc |
|---|---|---|
| 2A | `PUT /connections/{id}/credentials` | Ghi một chiều qua kênh cục bộ bảo vệ, kiểm tra revision. Phản hồi chỉ cho biết đã cấu hình. Xóa dữ liệu nhạy cảm khỏi lỗi validation, log và cache. |
| 2A | `POST /connections/{id}/check` | Kiểm tra tài khoản, danh sách ký hiệu, môi trường. Không thay đổi selection. |
| 2A | `POST /connections/{id}/sandbox-runs` | Chỉ nhận revision, mã mẫu giả và mã yêu cầu duy nhất, trả 202 kèm mã tiến trình thử. Từ chối ID đơn bán, hồ sơ thật, thông tin khách thật. |
| 2B | `PUT /issuance-source` | Quản lý xác nhận mốc chuyển, hồ sơ, revision và dừng kênh cũ. Không thay đổi `enabled`. |
| 2B | `GET /records/{id}/preflight` | Trả lần lượt lỗi chặn, tổng từng dòng, nguồn, revision, phiên bản đơn và dấu kiểm nội dung. Chưa gọi API ghi. |
| 2B | `POST /records/{id}/approve` | Tính lại toàn bộ trong giao dịch ghi. Chỉ nhận phiên bản và dấu kiểm đã xem. Cùng hồ sơ, cùng nội dung trả tiến trình đã có. Khác nội dung trả 409. |
| Cả hai | `GET /dispatches/{id}`, `POST /dispatches/{id}/refresh` | Xem tiến trình hoặc tra nhà cung cấp theo đúng ID. Không tự tạo hay gửi lại. |
| Cả hai | `POST /dispatches/{id}/send` | Kiểm tra phiên bản, quyền, đúng môi trường, ID ngoài và chế độ gửi. Chỉ cho phép nếu chưa tự gửi và đang ở CREATED. |
| Cả hai | `GET /dispatches/{id}/files/{format}` | Chỉ nhận pdf/xml. Backend tải đúng hồ sơ, giới hạn kích thước, trả tệp với `Cache-Control: no-store`. |

Backend lấy `issuance_source` thực từ cấu hình thay cho hằng MANUAL trong `_settings()` khi triển khai 2B. `live_enabled` chỉ đúng khi đồng thời có nguồn đã duyệt, quyền trên máy hiện tại và cấu hình hợp lệ. `sandbox_publish_enabled` chỉ phản ánh khả năng thử riêng, không mở quyền ghi trên hồ sơ thật. Khi `enabled=false`, không nhận duyệt mới. Tạm dừng lệnh ghi đã duyệt nhưng chưa chạy bằng thao tác riêng và hiển thị số hồ sơ còn tồn, tránh bỏ sót hạn gửi.

Các lệnh ghi ra ngoài trả 202 sau khi ghi nhận bền vững. Dùng 403 cho thiếu quyền, 409 cho trạng thái hoặc phiên bản cũ, 422 cho dữ liệu sai. Giữ `availability` chỉ trả `enabled`. `can_publish` vẫn false cho nháp thủ công và toàn bộ mốc 2A. Trả thêm danh sách thao tác cho phép theo trạng thái thay vì cho UI tự suy ra quyền.

### Chuyển trạng thái và chống tạo trùng

1. Duyệt trong `BEGIN IMMEDIATE` tạo `READY` và ghi log. Worker nhận việc bằng UPDATE có điều kiện theo ID, phase và version. Chỉ khi một dòng thay đổi mới xử lý. Tăng version, lưu `CREATING`, commit **trước** khi gọi mạng. Không giữ khóa SQLite trong lúc chờ nhà cung cấp.
2. Khi tạo thành công, ghi ID ngoài với `CREATED`. Nếu mất kết nối, thiếu ID, lỗi ghi kết quả sau cuộc gọi hoặc khởi động lại giữa chừng, chuyển `CREATE_UNKNOWN`. Đối soát trên cổng trước khi gắn ID đã xác minh. Chỉ cho phép quản lý mở lại cùng tiến trình nếu có bằng chứng chưa tạo, dữ liệu không đổi và lý do đã lưu. Khi chưa có chức năng xác minh riêng, giữ khóa và đối soát thủ công. Không dùng nút “Thử lại” chung cho lệnh ghi.
3. Nếu dịch vụ tự gửi, bỏ qua lệnh send, theo dõi trạng thái. Nếu OC11 gửi, xác nhận một ID, ghi `SENDING` trước HTTP, rồi `SENT` khi nhà cung cấp xác nhận gửi hoặc `SEND_UNKNOWN` khi mất phản hồi. Sau khởi động lại, `SENDING` dở dang cũng là `SEND_UNKNOWN`. Đọc lại theo ID trước mọi quyết định. Chỉ thử lại tự động với lệnh đọc, có giới hạn và giãn thời gian.
4. Lưu độc lập mã nhà cung cấp, trạng thái nghiệp vụ và `tax_result`. [Mã trạng thái](https://docs.ehoadon.online/trang-thai-hoa-don) 1 là mới tạo, 7 chờ ký, 8 đã ký, 2 đã phát hành. Chỉ cập nhật `ISSUED`, số, ký hiệu và `issued_at` khi có bằng chứng phát hành đúng hồ sơ và thời điểm đã xác minh. Không dùng giờ chốt hoặc thời điểm kiểm tra thay thế. Không tự suy ra `ACCEPTED` từ HTTP 200, mã 2 hay thông báo gửi thành công. Khi đủ cả bằng chứng phát hành và kết quả tiếp nhận mới chuyển `DONE`.
5. Mã 9/10, phản hồi mâu thuẫn, từ chối hoặc quá hạn theo dõi chuyển `REVIEW`. Với mã 3–6 đối chiếu chứng từ gốc và nghiệp vụ thay thế, điều chỉnh, hủy hoặc số chừa. Không tự sửa doanh số, ghi quỹ hay hoàn kho. Lỗi sau phát hành không xóa `issued_at`. Chỉ `STOPPED` khi chưa có tác động từ xa và lệnh đã được hủy an toàn.

**Khóa đơn bán.** Sau duyệt, khi có tiến trình thật khác STOPPED, ID ngoài hoặc `issued_at`, chặn chỉnh nội dung, mở lại, void và delete tại backend kể cả hai tab cùng thao tác. Giữ `has_einvoice` theo nghĩa đã phát hành, thêm cờ khóa xử lý riêng. Nháp chưa duyệt giữ quy tắc cũ, sửa gắn `needs_review`, hủy chuyển CANCELLED. Thu nợ chỉ cập nhật thanh toán, không đổi người nhận, bản chụp hay phát hành lần hai. Vì thu nợ cũng tăng `sales_orders.version`, so sánh riêng nội dung tính hóa đơn đã đóng băng. Nếu chỉ thay đổi thu nợ, yêu cầu xem lại phiên bản khi duyệt, không coi đó là thay đổi món.

### Dữ liệu gửi eHoaDon Online

| Nguồn OC11 | Ánh xạ và điều kiện |
|---|---|
| `snapshot.connection.invoice_series` | Chọn đúng Value của [GetAvailiableSerial](https://docs.ehoadon.online/lay-mau-va-ky-hieu-hoa-don), không ghép mẫu và ký hiệu theo phỏng đoán. `serial` tại [AddEInvoice](https://docs.ehoadon.online/tao-moi-hoa-don-tu-may-tinh-tien) là ký hiệu hóa đơn. |
| `customer.type`, `name`, `contact_name`, `tax_code`, `address`, `phone`, `email` | Dùng người nhận trong snapshot. ORGANIZATION → companyName, fullName của người liên hệ và taxNumber. PERSON → fullName. Giữ quy tắc nhập hiện tại của `InvoiceBuyer`. Đợi mẫu khách lẻ vì [bảng dữ liệu](https://docs.ehoadon.online/thong-tin-hoa-don) đánh dấu companyName và taxNumber bắt buộc. Không tự điền MST giả hoặc lấy khách ghi nợ thay thế. |
| `items[]`, `order_surcharges[]` | Một dòng món với tên và tùy chọn chế biến, đơn vị, số lượng, giá và line_total. Mỗi phụ thu món và phụ thu đơn là một dòng độc lập nếu mẫu cho phép. Không cộng lại surcharge_total khi đã xuất chi tiết. Không gửi giá vốn, công thức, bàn hay ghi chú bếp. |
| `total_amount` | Đối chiếu tổng các line_total + tổng phụ thu món + tổng phụ thu đơn. Tổng phải bằng chứng từ đã duyệt. Không dùng `actual_received_amount` hoặc số liệu S1a-HKD để thay tổng. Chênh lệch thực thu cần giải thích trước khi duyệt. |
| `payment_method`, `settlement_status` | [CASH → 1, BANK → 2](https://docs.ehoadon.online/phuong-thuc-thanh-toan). DEBT là bán chịu, không mặc định mã 5 “không thu tiền”. Giữ chờ xác nhận mã phù hợp. |
| Thời điểm và thuế | Ghi `closed_at` một lần khi chốt gốc, kể cả DEBT có `paid_at=NULL`. Xác nhận quy tắc chuyển thành `arisingDate` theo giờ Việt Nam. Không dùng giờ mở bàn, giờ thu nợ hoặc giờ chạy lại. Lưu phiên bản chính sách và từng dòng gồm loại thuế, thuế suất, giá gồm/chưa gồm thuế, cơ sở tính, tiền thuế và tổng VND. Thông tin này hiện còn thiếu. |

**Ví dụ nghiệm thu** theo [test_einvoice.py](../../backend/tests/test_einvoice.py) — Món 150.000 + Sốt 3.000 + Dịch vụ 7.000 = 160.000 đ. Nếu giả lập giá đã gồm 10% cho cả ba dòng, dùng Decimal và làm tròn HALF_UP từng dòng đến đồng. Tiền trước thuế lần lượt 136.364, 2.727, 6.364. Tiền thuế bằng phần còn lại 13.636, 273, 636. Tổng 145.455 + 14.545 = 160.000 đ. Đây là dữ liệu kiểm thử, không đặt mặc định thuế suất cho quán. Nếu giá chưa gồm thuế mà cộng thuế làm đổi tổng đã chốt, chặn duyệt. Thiếu chính sách, khác cách làm tròn hoặc chưa rõ loại hóa đơn cũng chặn.

### Trình tự gọi từ backend

- [Lấy token](https://docs.ehoadon.online/tao-token) theo tài khoản của đúng hồ sơ, sau đó lấy ký hiệu. Không lấy tên miền từ người dùng. Tài liệu [tìm kiếm](https://docs.ehoadon.online/tim-kiem-hoa-don-tu-may-tinh-tien) dùng miền khác với tạo, chưa thấy tra theo GUID. Xác nhận máy chủ và cách đối soát trước khi mở gửi.
- Tạo → lưu ID ngoài → [đọc chi tiết](https://docs.ehoadon.online/lay-thong-tin-hoa-don-tu-may-tinh-tien) → kiểm tra số tiền, người bán, ký hiệu, người mua → [gửi CQT](https://docs.ehoadon.online/goi-hoa-don-tu-may-tinh-tien) nếu cần. Lệnh gửi dùng **sê-ri chứng thư**, không lấy ký hiệu hóa đơn. Backend dựng `invoiceIds=[external_id]`, cấm null vì sẽ gom tất cả hóa đơn chưa gửi, cấm rỗng và ID từ máy khách. Kiểm tra `data.Status` và `ErrorInvoiceIds`.
- [Tra trạng thái](https://docs.ehoadon.online/lay-trang-thai-hoa-don-may-tinh-tien) theo đúng ID → [PDF](https://docs.ehoadon.online/download-cash-register-invoice-as-pdf) / [XML](https://docs.ehoadon.online/download-cash-register-invoice-as-xml). Lấy lại đường dẫn tra cứu theo ID nếu được hỗ trợ. Nếu chỉ trả khi tạo thì lưu mã và URL dưới dạng bảo vệ riêng khi nhận kết quả, không ghi vào log. Không dùng API xóa để giải quyết đơn trả món đã phát hành.

## 6. Thứ tự bàn giao và kiểm thử

| Mốc | Điều kiện đạt |
|---|---|
| 2A.1 · Dữ liệu và quyền | Chạy nâng cấp hai lần trên DB mới và DB cũ, không có tác vụ phát sinh. Hồ sơ chữ tự do không tự nhận adapter. Test từ LAN, sai origin, sai revision, không lộ bí mật ở preview, logs, lỗi 422 hoặc backup. |
| 2A.2 · Kết nối thử | Xin [tài khoản thử](https://ehoadon.online/ContactUs), xác nhận không truyền thật hay trừ số thật. Dùng mẫu giả trên. Thử sai mật khẩu, sai ký hiệu, khách lẻ, doanh nghiệp, thuế khác nhau và tải tệp. So sánh quỹ, kho, khách hàng, đơn bán, lịch sử thật trước/sau. |
| 2B.1 · Duyệt và đối soát | Kiểm tra hai Manager cùng duyệt, đổi cấu hình, sửa/hủy trong lúc tạo, sai hash, thu nợ, mất mạng sau khi tạo hoặc gửi, đóng ứng dụng trước khi ghi ID, lỗi 9/10, API tự gửi và khôi phục bản sao cũ. Mỗi đơn chỉ có một hóa đơn gốc. |
| 2B.2 · Nghiệm thu tại quán | Đối chiếu đơn cuối ở nguồn cũ, xác nhận cơ sở thuế và hạn gửi, bằng chứng nhận của CQT, điều chỉnh và thay thế. Thử mất Internet trên Windows Portable, máy in 80 mm, in lại QR, kiểm tra tiền, kho, công nợ, ảnh và chốt ngày. Owner duyệt riêng trước khi bật thật. |

Khi tạm dừng, ngừng duyệt và nhận lệnh ghi mới, giữ đọc kết quả, cảnh báo giao dịch chưa rõ và đối chiếu trước khi chuyển nguồn. Không khôi phục database để đảo một hóa đơn đã gửi.

Kiểm thử nền theo [hướng dẫn hiện hành](einvoice.md#kiểm-thử). Bổ sung kiểm thử adapter bằng phản hồi mô phỏng, không dùng tài khoản hay dữ liệu của quán trong CI.

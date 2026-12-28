# Tổng quan quản lý và POS

## Nguồn số liệu

Hai giao diện đọc `GET /api/dashboard/summary?from_date=YYYY-MM-DD&to_date=YYYY-MM-DD`. Manager chọn kỳ, POS mở ngày hôm nay. Hai ngày bắt buộc, tính cả hai đầu. Thiếu ngày, sai định dạng hoặc đảo ngày trả HTTP 422.

| Trường | Ý nghĩa |
| --- | --- |
| `sales.revenue`, `count` | Tổng `total_amount` và số đơn có `status='PAID'` theo ngày kinh doanh của đơn. Bao gồm đơn đã chốt còn nợ. Bộ lọc `/sales/orders?status=PAID` vẫn chỉ lấy đơn đã thu tiền. |
| `sales.debt`, `debt_count` | Tiền và số đơn đã chốt trong kỳ hiện còn ở `settlement_status='DEBT'`. |
| `sales.collected` | Tiền đã thu đến nay của đơn đã chốt trong kỳ, gồm phần đã trả của đơn còn nợ. Lấy `actual_received_amount`. Khi thiếu số này, chỉ dùng tổng đơn cho đơn đã thanh toán hết. Nếu thu nợ hôm sau, chỉ tiêu của ngày bán được cập nhật. Doanh thu của đơn chỉ ghi nhận một lần. |
| `purchases.total`, `count` | Tổng và số phiếu nhập theo ngày kinh doanh của phiếu nhập, bỏ phiếu đã hủy. Phiếu thay thế còn hiệu lực được tính theo ngày của chính phiếu đó. |
| `purchases.paid` | Đã trả cho các phiếu trong kỳ. Ưu tiên `actual_paid_amount` của phiếu PAID, đã gồm phí vận chuyển. Khi trường này trống, lấy dòng chi còn hiệu lực có nguồn phiếu, gồm vận chuyển trả riêng. Hỗ trợ mã thanh toán cũ khi thiếu liên kết tiền hàng. Phiếu PAID cũ thiếu cả số thực trả và dòng chi dùng tổng phiếu. |
| `purchases.debt`, `debt_count` | Giá trị còn nợ của các phiếu DEBT sau khi trừ phần đã chi và số phiếu tương ứng. |
| `cash.income`, `expense` | Phát sinh theo ngày kinh doanh của giao dịch, chỉ gồm NORMAL còn hiệu lực. Thu nợ của đơn cũ hiện ở ngày thu. Chuyển quỹ, số dư đầu kỳ và cân đối được loại. |
| `funds.balance`, `count` | Tổng `current_balance` và số quỹ/tài khoản hiện tại, kể cả quỹ ngừng dùng. |
| `stock.positive`, `zero`, `negative` | Số mặt hàng đang dùng **và** theo dõi tồn, theo dấu của tồn ở đơn vị nhỏ nhất tại thời điểm đọc. |
| `stock.estimated_value` | Giữ phạm vi ước tính cũ của POS gồm hàng theo dõi có tồn dương, kể cả hàng ngừng dùng. Lấy giá nhập gần nhất từ phiếu hợp lệ chia hệ số, nhân tồn rồi làm tròn từng hàng. Hàng thiếu giá không đóng góp vào tổng ước tính. |

Bộ lọc dùng `business_day` đã lưu trên chứng từ. Đơn bán và lần thu tiền có thể thuộc hai ngày kinh doanh khác nhau. Khi nâng cấp dữ liệu cũ, OC11 giữ cách tính ngày lịch bằng `date()` của SQLite cho những chứng từ chưa có ngày kinh doanh.

Tám truy vấn đọc chạy trong một giao dịch SQLite. `as_of` trả giờ máy chủ kèm offset. Số dư và tồn luôn là số hiện tại, kể cả khi xem doanh thu kỳ trước. Response có tối đa 6 phiếu nhập, 6 giao dịch gần đây và 20 cảnh báo. POS nhận tối đa 20 quỹ. Manager dùng `include_all_accounts=true` để lấy mọi quỹ và `active_stock`. Giá trị tồn ước tính của Manager chỉ gồm hàng đang dùng, có theo dõi và còn tồn dương. Nếu có hàng thiếu giá hoặc hệ số quy đổi, API trả số hàng thiếu và giá trị null. Tổng vẫn bao gồm mọi bản ghi đủ điều kiện. Manager ghép tối đa 12 hoạt động để hiển thị 6 dòng, bảng phiếu gần đây hiển thị 4 dòng. POS hiển thị số dòng cảnh báo trên tổng số cảnh báo.

## Cấu trúc giao diện và tra cứu

- `App.tsx` giữ menu và điều phối sửa đơn, mở chứng từ nguồn, chuyển phiếu nhập sang lập phiếu chi. `navigation.ts` định nghĩa khóa trang và tiêu đề. Sáu trang Tổng quan, Hàng hóa, Nhóm hàng, Đơn vị, Nhà cung cấp, Sao lưu có module riêng. `itemConversions.ts` chuẩn hóa quy đổi và tạo payload hàng hóa.
- `Dashboard.tsx` và `PosDashboard.tsx` trình bày cùng contract trong `types.ts`. `dashboardData.ts` xử lý đổi kỳ, làm mới, ngày mới, hủy yêu cầu và bỏ kết quả cũ. Khi lỗi lần đầu, giao diện hiện lỗi. Khi làm mới thất bại, số cũ cùng kỳ hiện cùng thời điểm lấy. Chuyển kỳ sẽ ẩn số của kỳ trước.
- Hai đường vào tải module riêng. Manager còn tải theo nhu cầu các trang hàng hóa, món thực đơn, cost, nhập hàng và sao lưu. Lỗi tải module có thao tác tải lại. Bản sửa đơn đang mở được giữ khi đi qua sidebar, chọn sửa đơn khác dùng form mới. Hoàn tất hoặc thoát qua nút Đơn bán hàng kết thúc phiên sửa.
- Web quản lý tải 30 đơn mỗi lần. **Tải thêm đơn hàng** giữ bộ lọc đã áp dụng. Số đơn, tổng tiền và thực thu tính trên toàn bộ kết quả còn hiệu lực, kể cả phần chưa tải.
- `GET /api/sales/orders` trả mảng theo `order_time DESC, id DESC`. Khi có `X-Has-More: 1`, truyền ID cuối vào `before_id` cùng bộ lọc để lấy tiếp. `limit` nhận 1–500. Khi không lọc, mỗi lần lấy tối đa 200 đơn. Truy vấn có bộ lọc và không chỉ định giới hạn vẫn lấy đủ kết quả, kể cả `status=OPEN` của POS. Thêm `include_totals=true` ở trang đầu để nhận `X-Order-Totals` gồm `count`, `total` và `received`.
- Manager tự đọc `/api/dashboard/insights` sau khi có summary. Công nợ hiện tại tính mọi kỳ. Thực thu bán hàng gồm tiền mặt và chuyển khoản nguồn SALE theo ngày nhận, kể cả thu nợ. Chuyển nội bộ chỉ đếm chiều đi, tách riêng khỏi thu chi. **Xem phân tích** mở bảng 5 món bán nhiều nhất và 5 món có doanh thu cao nhất, không tải lại danh sách kho hay lịch sử đơn. Biểu đồ trả tối đa 366 ngày có đơn gần nhất. Tổng doanh thu tính cả kỳ.
- Lãi hoạt động ước tính bằng doanh thu trừ giá vốn lưu khi bán, làm tròn theo ngày, trừ chi vận hành theo lựa chọn loại chi trong báo cáo. Chỉ hiện khi có đơn đã chốt, đủ dòng món và giá vốn, không còn chi chưa phân loại. Các liên kết báo cáo dùng cùng kỳ hợp lệ, tối đa 366 ngày. Xem [đối chiếu sáu khu vực và ảnh trước, sau](dashboard-38/README.md).
- Sổ tiền lấy theo khoảng ngày (mặc định tháng), vẫn có tổng cả kỳ và số dư chạy của từng dòng. Các khoảng tra cứu rất rộng có thể trả response lớn.
- Phiếu nhập dùng `/api/purchase-receipts/page` với `page`, `page_size` (mặc định 30, tối đa 100), cùng bộ lọc tìm kiếm, nhà cung cấp và trạng thái. Trả `items`, `page`, `total_count`. API mảng cũ và endpoint mở chứng từ theo ID vẫn hoạt động. Trang tồn kho đầy đủ dùng truy vấn tập hợp riêng.
- HĐĐT dùng [cấu hình riêng](einvoice.md). Thay đổi schema của Dashboard chỉ thêm index. Tạo/chốt/hủy đơn, thu nợ, sửa/đảo phiếu, cập nhật kho/quỹ, định giá, in và đồng bộ sử dụng nghiệp vụ hiện hành.

## Kiểm thử và tái lập phép đo

Từ thư mục gốc, dùng Python có các gói trong `backend/requirements.txt` và Node phù hợp với Vite 7.

```sh
python -m pytest backend/tests
cd manager-web
npm install
npm run build
node scripts/verify-pos-styles.mjs
node --test scripts/test-api.mjs scripts/test-item-conversions.mjs
npx playwright test
cd ..
python scripts/benchmark_dashboard.py
python scripts/benchmark_dashboard.py --legacy --sizes 100 --plans
python scripts/benchmark_dashboard.py --days 730 --plans
```

Với `--days 730`, script tạo 58.400 đơn, 292.000 dòng món, 876.000 biến động bán hàng và 40 dòng nhập kho. Script đo Tổng quan, Tồn kho, danh sách đơn mặc định và đơn theo một ngày. Để so với phiên bản trước phân trang, chạy cùng script từ checkout `01f720a`. Kiểm tra kế hoạch truy vấn tồn kho có `COVERING INDEX idx_inventory_movements_item_time_qty`.

Kiểm tra trình duyệt tùy chọn cần Python Playwright và Chromium. Có thể trỏ `CHROMIUM_PATH` đến Chromium đã cài.

```sh
python -m pip install playwright
python -m playwright install chromium
python scripts/dashboard_browser.py
python scripts/dashboard_browser.py --benchmark
```

Cả hai script tạo database mới trong thư mục tạm. Để đo bản cũ, tạo worktree tại `3cb50fc`, build bằng cùng bộ dependency, đứng tại thư mục gốc của worktree cũ và chạy **đường dẫn tuyệt đối** đến script của nhánh này. Thêm `--legacy` cho benchmark API bản cũ. `--plans` in EXPLAIN QUERY PLAN ra stderr. Đếm SELECT/WITH trong lần chạy riêng, tránh đưa chi phí trace vào thời gian trung vị.

## Kết quả trên fixture giả lập

Linux x86-64, Python 3.12.16, SQLite 3.53.1, FastAPI 0.141.1, Node 24.22.3, Chromium 158 headless. Mỗi đơn có một dòng món, một giao dịch tiền và biến động kho. Cứ năm đơn có một phiếu nhập kèm dòng nhập và biến động kho. Fixture có 40 mặt hàng, 10 ngày, báo cáo chọn một ngày. Các fixture kiểm thử số liệu riêng bao phủ các trạng thái và thanh toán phức tạp.

| Đơn | Giao diện | Đến khung hình có doanh thu, trước → sau (ms) | SQL đọc trước → sau | JSON trước → sau (byte) | API summary (ms) |
| ---: | --- | ---: | ---: | ---: | ---: |
| 100 | Manager | 348 → 258 | 709 → 8 | 179.247 → 3.354 | 4.63 |
| 100 | POS | 166 → 115 | 345 → 8 | 47.333 → 3.354 | 4.63 |
| 1.000 | Manager | 358 → 251 | 5.569 → 8 | 1.590.053 → 3.412 | 4.88 |
| 1.000 | POS | 224 → 128 | 1.965 → 8 | 265.890 → 3.412 | 4.88 |
| 5.000 | Manager | 2.532 → 215 | 27.169 → 8 | 7.884.496 → 3.447 | 8.19 |
| 5.000 | POS | 1.504 → 131 | 9.165 → 8 | 1.239.131 → 3.447 | 8.19 |

Thời gian đến số liệu là trung vị của ba lần mở trang bằng browser context mới, tính từ lúc điều hướng đến khung hình đầu tiên hiển thị đúng doanh thu khác 0. Phép đo này bao gồm tải JS/CSS, chạy API, parse và render. Các cột SQL và JSON chỉ đo API phục vụ Dashboard, chưa gộp các request khởi tạo màn bán hàng của POS cũ. POS mới chỉ khởi tạo màn bán hàng khi cần.

### Thời gian từng API

Trung vị ba lần gọi qua FastAPI TestClient, gồm tạo response và serialize. Mỗi ô là ms trước → sau với cùng endpoint. Các API chi tiết phía dưới vẫn phục vụ tra cứu.

| API | 100 đơn | 1.000 đơn | 5.000 đơn |
| --- | ---: | ---: | ---: |
| `/sales/orders` | 12.09 → 7.57 | 69.72 → 33.78 | 405.87 → 205.61 |
| `/purchase-receipts` | 7.88 → 3.54 | 68.20 → 5.44 | 1215.75 → 18.42 |
| `/fund-transactions?account_type=CASH` | 6.38 → 4.56 | 101.25 → 14.33 | 2032.96 → 54.59 |
| `/fund-transactions?account_type=BANK` | 2.77 → 2.43 | 3.64 → 2.91 | 3.72 → 4.22 |
| `/inventory/stock` | 4.89 → 3.31 | 5.48 → 3.83 | 9.24 → 9.75 |
| `/fund-accounts` | 3.35 → 2.58 | 2.79 → 2.22 | 2.75 → 2.34 |
| `/sales/orders (một ngày)` | 5.75 → 3.10 | 10.04 → 6.44 | 35.82 → 25.20 |
| `/inventory/stock?tracking=TRACKED` | 4.39 → 3.13 | 6.06 → 3.74 | 9.13 → 5.66 |
| `/dashboard/summary` | — → 4.63 | — → 4.88 | — → 8.19 |

### Bundle và kế hoạch truy vấn

JS tải để mở Manager giảm từ 1.417.192 xuống 1.271.611 byte. POS giảm từ 1.417.192 xuống 846.484 byte. Đây là kích thước JS production trước nén, lấy từ response của các module thực sự được yêu cầu. Build vẫn cảnh báo một chunk dùng chung trên 500 kB.

| Điểm nóng | Kế hoạch và tác động đã kiểm tra |
| --- | --- |
| Đơn bán | Trước có SELECT header, dòng món và phụ thu theo từng đơn/dòng. Ở 5.000 đơn, danh sách đầy đủ giảm từ 20.001 xuống 4 SELECT. Summary dùng SEARCH trên idx_dashboard_sales_day và bỏ qua bảng món/phụ thu. |
| Phiếu nhập | Từ 7.001 SELECT xuống 1 trên fixture 1.000 phiếu. Lookup thành phần dùng idx_receipt_payment_source, mã thanh toán cũ dùng idx_out_payment_reference. Liên kết thay thế dùng index đã có. |
| Sổ tiền | Hai LEFT JOIN chứng từ từ SCAN thành SEARCH theo INTEGER PRIMARY KEY. Điều kiện so lại chuỗi bảo toàn ID lịch sử, gồm 01, 1.0, 1x. |
| Kho | Với 40 hàng, từ 161 SELECT xuống 1. Lookup dòng nhập từ SCAN sang SEARCH idx_purchase_lines_item. Tồn dùng index hàng/thời gian. Sắp xếp lấy lần nhập gần nhất còn dùng B-tree tạm trên các dòng của mặt hàng. |
| Ngày và hoạt động gần đây | Các tổng theo kỳ dùng ba expression index theo date(...). Danh sách gần đây sắp xếp trong tập đã lọc rồi LIMIT. Số truy vấn cố định, thời gian vẫn phụ thuộc lượng chứng từ đủ điều kiện và số biến động tồn. |

### Phạm vi kiểm chứng

Trên commit gốc, 124 test backend, build và kiểm tra CSS đạt. Sau thay đổi, 133 test backend, hai test payload quy đổi, build và kiểm tra CSS đạt. Bài kiểm tra Chromium chạy hai đường vào qua FastAPI static, đổi kỳ, làm mới sau lỗi, chuyển ngày, phân biệt số 0 và lỗi, tiêu đề nhóm hàng, liên kết sổ tiền ↔ chứng từ, giữ bản sửa qua sidebar và modal POS render trên body.

Bộ test có 8 cảnh báo deprecation của Starlette/FastAPI như đường cơ sở. Windows Portable đã đóng gói, SQLite trên máy quán, máy in, tải ghi đồng thời thực tế và mạng LAN chưa được đo. Quy tắc ngày kinh doanh riêng khi có offset và phân bổ lại phần tiền chênh giữa thực trả và giá trị phiếu cần quyết định nghiệp vụ nếu muốn thay đổi trong tương lai.

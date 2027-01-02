# Hướng dẫn cấu hình sao lưu D1 hằng đêm lên Google Drive (3-2-1)

Workflow `.github/workflows/d1-daily-backup.yml` chạy tự động lúc **03:00 sáng VN (20:00 UTC)** mỗi ngày:
1. Gọi **Cloudflare D1 Export API** (`output_format: "polling"`) — **0 `rows_written`**.
2. Nạp thử bản `.sql` vào SQLite sạch (**Restore Drill**: `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, đếm 7 bảng nghiệp vụ).
3. Nén `.sql.gz`, `.db.gz`, `.manifest.json` (kèm SHA-256) và tải lên thư mục Google Drive (giữ 30 ngày gần nhất + 12 bản cuối tháng).
4. Gửi heartbeat về `POST /api/admin/backup-heartbeat` để Manager Online theo dõi trạng thái xanh/đỏ (>26h báo đỏ).

## Danh sách GitHub Secrets cần thêm (`Settings → Secrets and variables → Actions`)

| Tên Secret | Giá trị | Bắt buộc |
|---|---|---|
| `CF_ACCOUNT_ID` | Account ID Cloudflare (`dc048a42b9c2f82d5ac2584858de2aea`) | Có |
| `CF_D1_DATABASE_ID` | UUID D1 `oc11-pos` (`a9e8a3a5-4876-4e0e-940c-0459a1ea7a1c`) | Có |
| `CF_API_TOKEN` | API Token Cloudflare chỉ có quyền `Account → D1 → Edit` (hoặc `Read` nếu chỉ export) | Có |
| `GDRIVE_FOLDER_ID` | ID thư mục backup trên Google Drive (tài khoản `quanoc11cb@gmail.com`) | Có |
| `GDRIVE_CLIENT_ID` | OAuth2 Client ID (Desktop/Web app trên Google Cloud Console, scope `drive.file`) | Khuyến nghị |
| `GDRIVE_CLIENT_SECRET` | OAuth2 Client Secret | Khuyến nghị |
| `GDRIVE_REFRESH_TOKEN` | OAuth2 Refresh Token (lấy 1 lần) | Khuyến nghị |
| `GDRIVE_SERVICE_ACCOUNT_JSON` | Thay thế OAuth2 nếu dùng Shared Drive / Service Account | Tùy chọn |
| `OC11_SYNC_URL` | `https://oc11-sync-api.trungtn87.workers.dev` | Có |
| `OC11_BOOTSTRAP_SECRET` | Bootstrap secret của Worker (hoặc dùng `OC11_SYNC_TOKEN`) | Có (1 trong 2) |

> **Lưu ý:** Không bao giờ commit token, mật khẩu hoặc JSON key lên Git.

## Chạy thử nghiệm offline không cần secret

```powershell
python scripts/d1_daily_backup.py --local-sql path/to/dump.sql --out-dir ./tmp_backup --skip-upload --skip-heartbeat
```

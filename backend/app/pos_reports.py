"""Export aggregate POS data to the local Google Drive sync folder."""
import csv
import io
import json
import logging
import os
import tempfile
from contextlib import closing
from datetime import date, datetime, timedelta
from pathlib import Path
from threading import Lock

from .business_time import VIETNAM as VN, business_day, vietnam_time
from .dashboard import STOCK
from .database import connect
from .settings import get_data_dir, load_settings

_export_lock = Lock()
SUMMARY = "Ốc 11 - Số liệu kinh doanh cho Gemini.txt"
HEADER = ("business_date", "as_of", "state", "sales.revenue", "sales.count",
          "cash.income", "cash.expense", "purchases.total", "sales.debt", "stock.negative")

# Cùng ngày kinh doanh và điều kiện chứng từ của Dashboard. Không nhân số đơn theo dòng món.
SQL = """
WITH events(day, revenue, orders, income, expense, purchases, debt) AS (
 SELECT business_day, total_amount, 1, 0, 0, 0,
        CASE WHEN settlement_status='DEBT' THEN total_amount - COALESCE(actual_received_amount,0) ELSE 0 END
 FROM sales_orders WHERE status='PAID'
 UNION ALL
 SELECT business_day, 0, 0,
        CASE WHEN direction='IN' THEN amount ELSE 0 END,
        CASE WHEN direction='OUT' THEN amount ELSE 0 END, 0, 0
 FROM fund_transactions WHERE is_void=0 AND transaction_type='NORMAL'
 UNION ALL
 SELECT business_day, 0, 0, 0, 0, total_amount, 0
 FROM purchase_receipts WHERE is_void=0
)
SELECT day, SUM(revenue), SUM(orders), SUM(income), SUM(expense), SUM(purchases), SUM(debt)
FROM events GROUP BY day ORDER BY day DESC
"""

def snapshot(stamp):
    with closing(connect()) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        rows = db.execute(SQL).fetchall()
        cutoff = stamp.replace(tzinfo=None).isoformat(timespec="microseconds")
        negative = db.execute(STOCK, {"as_of": cutoff}).fetchone()["negative"]
    if any(not row[0] or row[0] > stamp.date().isoformat() for row in rows):
        raise ValueError("Kiểm tra ngày chứng từ trước khi xuất.")
    return {row[0]: tuple(row[1:]) for row in rows}, negative


def summary_text(rows, negative, stamp):
    lines = ["Ốc 11 | Tổng hợp từ POS | VND | Tạm tính",
             f"Nguồn OC11 POS | Thời điểm dữ liệu {stamp.isoformat(timespec='seconds')}",
             f"Số mặt hàng tồn âm tại thời điểm dữ liệu: {negative}",
             "Chỉ liệt kê ngày có đơn PAID, thu chi NORMAL hoặc phiếu nhập hợp lệ.",
             "Ngày vắng cần xác minh. Nợ là phần còn nợ của đơn ngày bán ở thời điểm dữ liệu.",
             "Ngày POS | Doanh thu | Số đơn | Thu | Chi | Tiền nhập hàng | Nợ bán"]
    for day, values in rows.items():
        lines.append(" | ".join([day, *map(str, values)]))
    return "\n".join(lines)+"\n"


def publish(path, content, prefix):
    if path.exists():
        with path.open(encoding="utf-8-sig") as old:
            if old.readline().strip() != prefix:
                raise ValueError(f"Tệp khác cấu trúc: {path.name}")
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        pending = Path(tmp.name)
    try:
        pending.write_bytes(content.encode("utf-8-sig"))
        os.replace(pending, path)
        if path.read_bytes() != content.encode("utf-8-sig"):
            raise IOError(f"Lỗi kiểm tra {path.name}")
    finally:
        pending.unlink(missing_ok=True)


def periods(today):
    yesterday = today - timedelta(days=1)
    last_sunday = today - timedelta(days=today.weekday()+1)
    month_end = today.replace(day=1) - timedelta(days=1)
    return [("ngày", yesterday, yesterday),
            ("tuần", last_sunday-timedelta(days=6), last_sunday),
            ("tháng", month_end.replace(day=1), month_end)]


def render(rows, negative, stamp, label, start, end):
    header = f"Ốc 11 | Báo cáo {label} | {start} đến {end}"
    keys = [(start+timedelta(days=i)).isoformat() for i in range((end-start).days+1)]
    present = [rows[k] for k in keys if k in rows]
    lines = [header, f"POS • {stamp.isoformat(timespec='seconds')} • Tạm tính",
             f"Có phát sinh trong {len(present)}/{len(keys)} ngày."]
    missing = [k for k in keys if k not in rows]
    if missing:
        lines.append("Chưa xác nhận có bán hay nghỉ: "+", ".join(missing))
    if present:
        revenue, count, income, expense, purchases, debt = map(sum, zip(*present))
        measures = [("Doanh thu", revenue), ("Thu", income), ("Chi", expense),
                    ("Dòng tiền thuần", income-expense), ("Tiền nhập hàng", purchases),
                    ("Nợ còn lại của đơn trong kỳ tại lúc đọc", debt)]
        if count:
            measures.append(("Trung bình mỗi đơn", round(revenue/count)))
        lines.extend(["Tổng trên các ngày có dữ liệu", f"Số đơn: {count}"])
        lines.extend(f"{name}: {value:,} đ".replace(",", ".") for name, value in measures)
        if debt:
            lines.append("Đối chiếu khoản nợ trên POS trước khi liên hệ khách.")
        if expense > income:
            lines.append("Chi vượt thu. Kiểm tra lịch thanh toán và phiếu chi lớn.")
    lines.append(f"Mặt hàng tồn âm tại thời điểm trích xuất: {negative}.")
    if negative:
        lines.append("Kiểm tra sổ kho, đơn vị quy đổi và các phiếu nhập chưa ghi.")
    return "\n".join(lines)+"\n"


def reports(folder, rows, negative, stamp, since, today):
    if not folder.is_dir():
        raise FileNotFoundError(folder)
    due = set(periods(today))
    cursor = since
    while cursor < today:
        due.update(periods(cursor + timedelta(days=1)))
        cursor += timedelta(days=1)
    for label, start, end in sorted(due):
        path = folder / f"Ốc 11 - Báo cáo {label} kết thúc {end}.txt"
        if not path.exists():
            text = render(rows, negative, stamp, label, start, end)
            publish(path, text, text.splitlines()[0])

    current = [("ngày", today), ("tuần", today-timedelta(days=today.weekday())),
               ("tháng", today.replace(day=1))]
    for label, start in current:
        path = folder / f"Ốc 11 - Báo cáo {label} đang diễn ra.txt"
        header = f"Ốc 11 | Tạm tính theo {label}"
        text = render(rows, negative, stamp, label, start, today)
        publish(path, header+"\n"+text, header)

def save_day(folder, day, values, negative, stamp):
    stamp = vietnam_time(stamp)
    path = folder / f"oc11_daily_{day}.csv"
    if path.exists():
        with path.open(encoding="utf-8-sig", newline="") as old:
            reader = csv.DictReader(old)
            previous = list(reader)
        if reader.fieldnames != list(HEADER) or len(previous) != 1 or previous[0]["business_date"] != day:
            raise ValueError(f"Kiểm tra cấu trúc {path.name}")
        if previous[0]["state"] != "OPEN" or vietnam_time(previous[0]["as_of"]) > stamp:
            return
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer)
    writer.writerow(HEADER)
    writer.writerow([day, stamp.replace(tzinfo=VN).isoformat(), "OPEN", *values, negative])
    publish(path, buffer.getvalue(), ",".join(HEADER))


def drive_root():
    settings = load_settings()
    if "gemini_drive_root" in settings:
        value = settings["gemini_drive_root"]
        return Path(value) if value else None

    # Reuse the paired OC11 Assistant installation only when POS backs up to this Drive.
    config = get_data_dir().parent.parent / "Assistant" / "config" / "paths.local.json"
    if not config.is_file():
        return None
    paths = json.loads(config.read_text(encoding="utf-8-sig"))
    root = Path(paths["drive_root"])
    backup = Path(settings["backup_folder"]).resolve()
    if not backup.is_relative_to(root.resolve()) or not settings.get("backup_enabled"):
        return None
    if Path(paths["daily_csv"]).resolve() != root.resolve() / "CSV theo ngày":
        raise ValueError("Đường dẫn CSV chưa khớp cấu hình trợ lý.")
    if Path(paths["reports"]).resolve() != root.resolve() / "05 — Báo cáo đã lưu":
        raise ValueError("Đường dẫn báo cáo chưa khớp cấu hình trợ lý.")
    return root


def refresh(root, stamp, *, check_yesterday=False):
    daily = root / "CSV theo ngày"
    archive = root / "05 — Báo cáo đã lưu"
    if not root.is_absolute() or not daily.is_dir() or not archive.is_dir():
        raise ValueError("Kiểm tra thư mục Google Drive của Ốc 11.")

    marker = get_data_dir() / "last_pos_export.txt"
    today = business_day(stamp)
    if check_yesterday:
        day = (today - timedelta(days=1)).isoformat()
        if (daily / f"oc11_daily_{day}.csv").exists():
            return {"status": "exists"}
        rows, negative = snapshot(stamp)
        if day not in rows:
            return {"status": "empty"}
        # Do not publish an in-progress day or advance the last close marker.
        if not (daily / f"oc11_daily_{today}.csv").exists():
            history = {k: v for k, v in rows.items() if k <= day}
            content = summary_text(history, negative, stamp)
            publish(daily / SUMMARY, content, content.splitlines()[0])
        save_day(daily, day, rows[day], negative, stamp)
        return {"status": "saved", "business_date": day}

    since = date.fromisoformat(marker.read_text(encoding="ascii")) if marker.exists() else today - timedelta(days=1)
    if since > stamp.date():
        raise ValueError("Kiểm tra đồng hồ máy POS.")
    since = min(since, today)  # A later cutoff can move today back by one day.
    rows, negative = snapshot(stamp)
    if not rows:
        return {"status": "empty"}

    # Refresh the last open CSV once more after rollover, including sales
    # made after its last export. save_day protects closed and newer files.
    for day, values in rows.items():
        if since.isoformat() <= day <= today.isoformat():
            save_day(daily, day, values, negative, stamp)
    content = summary_text(rows, negative, stamp)
    publish(daily / SUMMARY, content, content.splitlines()[0])
    reports(archive, rows, negative, stamp, since, today)
    # Advance only after the full batch is on disk. A retry can safely repeat an interrupted batch.
    pending = marker.with_suffix(".tmp")
    pending.write_text(today.isoformat(), encoding="ascii")
    os.replace(pending, marker)
    return {"status": "saved", "as_of": stamp.isoformat()}


def export_pos(*, check_yesterday=False):
    with _export_lock:
        try:
            root = drive_root()
            if root is None:
                return {"status": "disabled"}
            return refresh(root, datetime.now(VN), check_yesterday=check_yesterday)
        except Exception:
            logging.getLogger(__name__).exception("Không thể lưu báo cáo POS vào thư mục Drive")
            return {"status": "error"}

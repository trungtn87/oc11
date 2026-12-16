#!/usr/bin/env python3
"""Exercise the real debug APK on a disposable emulator and keep native screenshots.

Usage: python3 mobile-app/tools/ui_smoke.py path/to/app-debug.apk
Only Python's standard library and the Android SDK's adb are needed. This script
refuses physical devices, clears ONLY the emulator's OC11 app, and seeds QA data.
It never presses Sync. A local HTTP recorder makes unwanted syncs fail the test.
"""

import argparse
import http.server
import json
import os
from pathlib import Path
import re
import shlex
import sqlite3
import subprocess
import tempfile
import threading
import time
import traceback
import unicodedata
import uuid
import xml.etree.ElementTree as ET


PACKAGE = "com.oc11.purchase"
DB_NAME = "oc11_mobile.db"
OUTPUT = Path("mobile-app/build/ui-smoke")
REQUESTS = []
SERIAL = None
WIDTH, HEIGHT = 1080, 1920


def adb(*args, raw=False, data=None, check=True, timeout=35):
    command = ["adb"] + (["-s", SERIAL] if SERIAL else []) + list(args)
    result = subprocess.run(command, input=data, capture_output=True, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError(
            f"adb {' '.join(args)} failed: "
            + result.stdout.decode(errors="replace")
            + result.stderr.decode(errors="replace")
        )
    return result.stdout if raw else result.stdout.decode(errors="replace").strip()


def shell(command, **kwargs):
    return adb("shell", command, **kwargs)


def normalize(value):
    return " ".join(unicodedata.normalize("NFC", value or "").split())


def bounds(node):
    values = [int(n) for n in re.findall(r"-?\d+", node.get("bounds", ""))]
    return tuple(values) if len(values) == 4 else (0, 0, 0, 0)


def visible(node):
    left, top, right, bottom = bounds(node)
    return right > left and bottom > top and left >= 0 and top >= 0 and right <= WIDTH and bottom <= HEIGHT


def hierarchy():
    for attempt in range(4):
        try:
            shell("uiautomator dump /sdcard/oc11-ui-smoke.xml", timeout=25)
            xml = adb("exec-out", "cat", "/sdcard/oc11-ui-smoke.xml", raw=True)
            tree = ET.fromstring(xml)
            (OUTPUT / "last-ui.xml").write_bytes(xml)
            return tree
        except (ET.ParseError, RuntimeError, subprocess.TimeoutExpired):
            if attempt == 3:
                raise
            time.sleep(0.6)


def matching(tree, text=None, contains=None, cls=None):
    result = []
    for node in tree.iter("node"):
        if not visible(node):
            continue
        if cls and not node.get("class", "").endswith(cls):
            continue
        actual = normalize(node.get("text"))
        if text is not None and actual != normalize(text):
            continue
        if contains is not None and normalize(contains) not in actual:
            continue
        result.append(node)
    return result


def swipe(up=True):
    tree = hierarchy()
    scrolls = [n for n in tree.iter("node") if n.get("scrollable") == "true" and visible(n)]
    if not scrolls:
        raise AssertionError("No visible scroll container")
    node = max(scrolls, key=lambda n: (bounds(n)[2] - bounds(n)[0]) * (bounds(n)[3] - bounds(n)[1]))
    left, top, right, bottom = bounds(node)
    x = (left + right) // 2
    low = top + int((bottom - top) * 0.82)
    high = top + int((bottom - top) * 0.22)
    start, end = (low, high) if up else (high, low)
    shell(f"input swipe {x} {start} {x} {end} 320")
    time.sleep(0.25)


def find(text=None, contains=None, cls=None, scroll=False, last=False):
    for attempt in range(14 if scroll else 3):
        nodes = matching(hierarchy(), text, contains, cls)
        if nodes:
            return nodes[-1] if last else nodes[0]
        if scroll:
            # A previous keyboard focus may have moved the form below this
            # control. Search upward first, then through the full form.
            swipe(up=attempt >= 3)
        else:
            time.sleep(0.3)
    raise AssertionError(f"Missing visible control: text={text!r}, contains={contains!r}, class={cls!r}")


def tap_node(node):
    assert visible(node), "Cannot tap an invisible control"
    left, top, right, bottom = bounds(node)
    shell(f"input tap {(left + right) // 2} {(top + bottom) // 2}")
    time.sleep(0.35)


def tap(text=None, contains=None, cls=None, scroll=False, last=False):
    assert text != "Đồng bộ với máy tính", "The smoke flow must stay offline"
    tap_node(find(text, contains, cls, scroll, last))


def field(label, cls="EditText"):
    for attempt in range(14):
        nodes = list(hierarchy().iter("node"))
        labels = [i for i, node in enumerate(nodes)
                  if normalize(node.get("text")) == normalize(label) and visible(node)]
        for index in labels:
            for node in nodes[index + 1:]:
                if node.get("class", "").endswith(cls) and visible(node):
                    return node
                # A following field label means this field's input is offscreen.
                if node.get("label-for"):
                    break
        swipe(up=attempt >= 3)
    raise AssertionError(f"Input for {label!r} was not reachable")


def replace(node, value):
    assert value.isascii(), "adb input text fixtures must be ASCII"
    tap_node(node)
    # API 35 supports keycombination; selecting all avoids assumptions about
    # existing suggested values and does not rely on long-press timing.
    shell("input keycombination 113 29")  # CTRL+A
    shell("input keyevent 67")  # DEL
    if value:
        shell("input text " + shlex.quote(value.replace(" ", "%s")))
    time.sleep(0.35)


def keyboard_visible():
    details = shell("dumpsys input_method")
    # InputMethodManager owns visibility. The IME service can still report
    # mIsInputViewShown=true after its window is hidden; using that stale flag
    # would send another BACK and dismiss the app's current dialog.
    state = re.search(r"(?:^|\s)mInputShown\s*=\s*(true|false)\b", details)
    if state is None:
        raise AssertionError("Cannot determine keyboard visibility: mInputShown is missing")
    return state.group(1) == "true"


def hide_keyboard():
    for _ in range(3):
        if not keyboard_visible():
            return
        shell("input keyevent 4")
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if not keyboard_visible():
                return
            time.sleep(0.15)
    if keyboard_visible():
        raise AssertionError("Software keyboard stayed visible after three BACK attempts")


def snapshot(name):
    print(f"Screenshot: {name}", flush=True)
    if "keyboard" in name:
        assert keyboard_visible(), "Expected visible software keyboard for " + name
    tree = hierarchy()
    ET.ElementTree(tree).write(OUTPUT / f"{name}.xml", encoding="utf-8", xml_declaration=True)
    (OUTPUT / f"{name}.png").write_bytes(adb("exec-out", "screencap", "-p", raw=True))
    (OUTPUT / f"{name}-ime.txt").write_text(shell("dumpsys input_method"))
    return tree


def launch():
    shell(f"am force-stop {PACKAGE}")
    shell(f"am start -W -n {PACKAGE}/.MainActivity")
    time.sleep(0.5)
    find("Nhập hàng", cls="TextView")


def write_private(relative_path, content):
    assert re.fullmatch(r"[a-zA-Z0-9_./-]+", relative_path)
    command = f"run-as {PACKAGE} sh -c 'cat > {relative_path}'"
    adb("shell", "-T", command, data=content)


def read_database():
    path = OUTPUT / "emulator-qa.db"
    for suffix in ("-wal", "-shm"):
        Path(str(path) + suffix).unlink(missing_ok=True)
    path.write_bytes(adb("exec-out", "run-as", PACKAGE, "cat", f"databases/{DB_NAME}", raw=True))
    # Android may enable compatibility WAL even without explicit app setup.
    # Copy committed pages from the journal too; SQLite rebuilds its local SHM.
    try:
        # shell -T uses a binary-safe pipe and propagates the remote exit code;
        # exec-out may report success even when the optional file is absent.
        wal = adb("shell", "-T", f"run-as {PACKAGE} cat databases/{DB_NAME}-wal", raw=True)
    except RuntimeError:
        wal = b""  # An absent journal is normal for rollback-journal databases.
    if wal:
        assert wal[:4] in (b"\x37\x7f\x06\x82", b"\x37\x7f\x06\x83"), "Invalid SQLite WAL header"
        Path(str(path) + "-wal").write_bytes(wal)
    return path


def payloads(table):
    assert table in ("receipts", "stocktakes")
    connection = sqlite3.connect(read_database())
    try:
        return [(row[0], json.loads(row[1]), row[2]) for row in connection.execute(
            f"SELECT id, payload, synced FROM {table} ORDER BY id")]
    finally:
        connection.close()


def make_inventory():
    return [
        {"item_id": 1, "item_name": "Oc huong", "smallest_unit_name": "kg",
         "stock_quantity": 2, "stock_revision": 7, "is_stock_tracked": True, "is_active": True},
        {"item_id": 2, "item_name": "Ngheu", "smallest_unit_name": "kg",
         "stock_quantity": 9, "stock_revision": 11, "is_stock_tracked": True, "is_active": True},
        {"item_id": 3, "item_name": "Hang ngung theo doi", "smallest_unit_name": "kg",
         "stock_quantity": 0, "stock_revision": 4, "is_stock_tracked": False, "is_active": True},
    ]


def seed():
    # Schema mirrors LocalStore version 2. All content is synthetic QA data.
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / DB_NAME
        with sqlite3.connect(path) as connection:
            connection.executescript("""
                PRAGMA user_version=2;
                CREATE TABLE cache (cache_key TEXT PRIMARY KEY, json_value TEXT NOT NULL, updated_at TEXT);
                CREATE TABLE receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL,
                    created_at TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0, server_code TEXT, error TEXT);
                CREATE TABLE stocktakes (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL,
                    created_at TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0, server_code TEXT, error TEXT);
            """)
            caches = {
                "suppliers": [{"id": 1, "name": "Binh Loc (QA)", "is_active": True}],
                "items": [
                    {"id": 1, "name": "Oc huong", "is_active": True, "default_unit_id": 11,
                     "smallest_unit_id": 11, "conversions": [
                         {"unit_id": 11, "unit_name": "kg", "quantity_in_smallest_unit": 1, "is_active": True},
                         {"unit_id": 12, "unit_name": "tui 500 g", "quantity_in_smallest_unit": 0.5, "is_active": True}]},
                    {"id": 2, "name": "Ngheu", "is_active": True, "default_unit_id": 11,
                     "smallest_unit_id": 11, "conversions": [
                         {"unit_id": 11, "unit_name": "kg", "quantity_in_smallest_unit": 1, "is_active": True}]},
                ],
                "fund_accounts": [{"id": 1, "name": "BIDV", "type": "BANK", "is_active": True},
                                  {"id": 3, "name": "Di cho", "type": "CASH", "is_active": True}],
                "inventory": make_inventory(),
                "item_groups": [],
                "purchase_defaults": [{"item_id": 1, "last_purchase_receipt_code": "QA0001",
                    "unit_prices": [{"unit_id": 11, "suggested_unit_price": 150000},
                                    {"unit_id": 12, "suggested_unit_price": 75000}]}],
            }
            for key, value in caches.items():
                connection.execute("INSERT INTO cache VALUES (?, ?, ?)",
                                   (key, json.dumps(value), "08/12 18:36"))
            samples = [
                ("2026-12-08T18:30:00", "2026-12-08T18:30:00", "BANK", 1, 30000, 1, "QA0001"),
                ("2026-12-08T08:00:00", "2026-12-09T08:00:00", "CASH", 3, 20000, 0, None),
                (None, "2026-12-07T23:59:59", "BANK", 1, 11000, 1, "QA0003"),
            ]
            for time_on_receipt, created_at, payment_type, fund, amount, synced, code in samples:
                sample = {"supplier_id": 1, "payment_status": "PAID", "client_sync_id": str(uuid.uuid4()),
                          "payment": {"account_type": payment_type, "fund_account_id": fund},
                          "items": [{"item_id": 2, "unit_id": 11, "quantity": 1, "unit_price": amount}]}
                if time_on_receipt is not None:
                    sample["receipt_time"] = time_on_receipt
                connection.execute("INSERT INTO receipts(payload,created_at,synced,server_code) VALUES (?,?,?,?)",
                                   (json.dumps(sample), created_at, synced, code))
        shell(f"run-as {PACKAGE} mkdir -p databases shared_prefs")
        write_private(f"databases/{DB_NAME}", path.read_bytes())
    write_private("shared_prefs/oc11_mobile_prefs.xml", b'''<?xml version="1.0" encoding="utf-8"?>
<map><string name="api_url">http://10.0.2.2:8765</string></map>''')


def header_is_reachable():
    title = find("Nhập hàng", cls="TextView")
    settings = find("Cài đặt", cls="Button")
    a, b = bounds(title), bounds(settings)
    overlap = min(a[2], b[2]) > max(a[0], b[0]) and min(a[3], b[3]) > max(a[1], b[1])
    assert not overlap, "Home title overlaps the connection button"


def scanner_flow():
    # Go through the actual home button and the library Activity. A successful
    # compilation alone does not guarantee its permission helpers exist in DEX.
    before = payloads("receipts")
    shell(f"pm grant {PACKAGE} android.permission.CAMERA")
    tap("Quét mã PC", cls="Button", scroll=True)
    find("Quét mã trên máy thu ngân")
    snapshot("01c-qr-camera")
    assert "FATAL EXCEPTION" not in adb("logcat", "-d", "-b", "crash"), "Camera crashed"
    shell("input keyevent 4")
    find("Quét mã PC", cls="Button", scroll=True)
    assert before == payloads("receipts"), "Opening the scanner changed the queue"


def receipt_layout_preferences():
    def choose_layout(label):
        tap("Cài đặt", cls="Button", scroll=True)
        find("Tùy chỉnh tổng quan")
        tap_node(field("Bố cục phiếu nhập", "Spinner"))
        tap(label, last=True)
        tap("Lưu", cls="Button")

    latest = "08/12/2026 · 2 phiếu"
    choose_layout("Thu gọn tất cả")
    button = find(contains=latest, cls="Button", scroll=True)
    assert "mở phiếu nhập" in button.get("content-desc", "")
    find("50,000 đ", cls="TextView", scroll=True)
    launch()
    button = find(contains=latest, cls="Button", scroll=True)
    assert "mở phiếu nhập" in button.get("content-desc", "")
    tap_node(button)
    find(contains="QA0001", scroll=True)
    launch()
    choose_layout("Mở ngày mới nhất")
    launch()
    button = find(contains=latest, cls="Button", scroll=True)
    assert "thu gọn phiếu nhập" in button.get("content-desc", "")
    launch()


def daily_receipt_history():
    # The pending receipt was inserted with a later creation date, but must use
    # its receipt date and share that day's total with the synced receipt.
    find(contains="08/12/2026 · 2 phiếu", cls="Button", scroll=True)
    find("Di cho · Tiền mặt", cls="TextView", scroll=True)
    find("BIDV · Chuyển khoản", cls="TextView", scroll=True)
    find(contains="QA0001", scroll=True)
    snapshot("01b-receipts-grouped-by-day")

    older = find(contains="07/12/2026 · 1 phiếu", cls="Button", scroll=True)
    assert "mở phiếu nhập" in older.get("content-desc", "")
    tap_node(older)
    find(contains="QA0003", scroll=True)
    tap(contains="07/12/2026 · 1 phiếu", cls="Button", scroll=True)

    # Change the only pending receipt from cash to BIDV, then delete it on the phone.
    tap("Sửa", cls="Button", scroll=True)
    find("Sửa phiếu nhập")
    tap(contains="Chuyển khoản", cls="Button", scroll=True)
    tap("Lưu phiếu", cls="Button")
    find(contains="08/12/2026 · 2 phiếu", cls="Button", scroll=True)
    find("50,000 đ", cls="TextView", scroll=True)
    pending = [payload for _, payload, synced in payloads("receipts") if not synced]
    assert len(pending) == 1 and pending[0]["payment"]["fund_account_id"] == 1

    tap("Xóa", cls="Button", scroll=True)
    find("Xóa phiếu chưa đồng bộ?")
    tap("Xóa", cls="Button", last=True)
    find(contains="08/12/2026 · 1 phiếu", cls="Button", scroll=True)
    find("30,000 đ", cls="TextView", scroll=True)
    assert len(payloads("receipts")) == 2


def receipt_flow():
    before = len(payloads("receipts"))
    tap("Cài đặt", cls="Button")
    find("Kết nối máy tính", scroll=True)
    snapshot("02-settings-360dp")
    tap("Hủy", cls="Button")
    tap(contains="Tạo phiếu nhập", cls="Button")
    snapshot("03-receipt-360dp")
    tap("Lưu phiếu", cls="Button")
    find("Tạo phiếu nhập")  # validation must keep the form open
    assert len(payloads("receipts")) == before
    tap(contains="Chuyển khoản", cls="Button", scroll=True)
    tap("+ Thêm hàng hóa", cls="Button", scroll=True)
    find("Thêm hàng hóa")
    tap("Thêm vào phiếu", cls="Button")
    find("Thêm hàng hóa")  # invalid empty line stays open

    replace(find(cls="AutoCompleteTextView"), "Oc huong")
    suggestions = matching(hierarchy(), text="Oc huong", cls="TextView")
    suggestions = [node for node in suggestions if not node.get("class", "").endswith("AutoCompleteTextView")]
    if suggestions:
        tap_node(suggestions[-1])
    hide_keyboard()
    find("Thêm hàng hóa", cls="TextView")  # hiding the IME must not dismiss the dialog
    assert field("Đơn giá (đ)").get("text") == "150000", "Default kg price not applied"
    tap_node(field("Đơn vị nhập", "Spinner"))
    tap("tui 500 g", last=True)
    assert field("Đơn giá (đ)").get("text") == "75000", "Price did not follow the selected unit"
    tap_node(field("Đơn vị nhập", "Spinner"))
    tap("kg", last=True)
    assert field("Đơn giá (đ)").get("text") == "150000"
    replace(field("Số lượng"), "0")
    hide_keyboard()
    tap("Thêm vào phiếu", cls="Button")
    find("Thêm hàng hóa")  # quantity zero remains invalid for receipts
    replace(field("Số lượng"), "2")
    hide_keyboard()
    replace(field("Đơn giá (đ)"), "175000")
    snapshot("04-add-line-keyboard-360dp")
    find("Thêm vào phiếu", cls="Button")
    hide_keyboard()
    unit = field("Đơn vị nhập", "Spinner")
    assert matching(unit, text="kg", cls="TextView"), "Expected kg before reselecting the current unit"
    tap_node(unit)
    popup = find(cls="ListView")
    assert popup.get("focused") == "true", "Unit popup must own keyboard focus"
    snapshot("04b-selected-unit-popup-360dp")
    # The native checked row stays accessible when selecting the same unit again.
    tap("kg", last=True)
    find("Thêm hàng hóa", cls="TextView")
    assert field("Đơn giá (đ)").get("text") == "175000", "Same-unit callback overwrote manual price"
    tap("Thêm vào phiếu", cls="Button")
    find("Tạo phiếu nhập")
    snapshot("05-receipt-filled-360dp")
    tap("Lưu phiếu", cls="Button")
    find("Nhập hàng", cls="TextView")
    rows = payloads("receipts")
    assert len(rows) == before + 1
    _, payload, synced = rows[-1]
    assert synced == 0
    assert payload["payment"] == {"account_type": "BANK", "fund_account_id": 1}
    assert payload["supplier_id"] == 1 and payload["payment_status"] == "PAID"
    assert payload["shipping_fee"] == 0 and payload["description"] is None
    assert len(payload["items"]) == 1
    line = payload["items"][0]
    assert (line["item_id"], line["unit_id"], line["quantity"], line["unit_price"]) == (1, 11, 2, 175000)
    uuid.UUID(payload["client_sync_id"])
    (OUTPUT / "receipt-payload.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2))


def edit_stocktake():
    # Stocktake cards occur after receipt cards. Scrolling to the bottom and
    # choosing the final Edit button avoids relying on generated view IDs.
    for _ in range(6):
        swipe()
    tap("Sửa", cls="Button", last=True)
    find("Sửa phiếu kiểm")


def stocktake_flow():
    launch()
    tap("Kiểm kho", cls="Button")
    snapshot("06-stocktake-360dp")
    replace(field("Tìm mặt hàng"), "Oc huong")
    hide_keyboard()
    replace(field("Số thực tế (kg)"), "0")
    snapshot("07-stocktake-keyboard-360dp")
    tap("Lưu phiếu kiểm kho", cls="Button")
    find("Nhập hàng", cls="TextView")
    rows = payloads("stocktakes")
    assert len(rows) == 1
    record_id, original, synced = rows[0]
    assert synced == 0 and len(original["items"]) == 1, "Blank stock lines must not be submitted"
    line = original["items"][0]
    assert line == {"item_id": 1, "actual_quantity": 0, "expected_quantity": 2, "expected_revision": 7}

    # Simulate a newer downloaded snapshot without invoking any network sync.
    # The edited document must keep its original reference until confirmation.
    shell(f"am force-stop {PACKAGE}")
    path = read_database()
    inventory = make_inventory()
    inventory[0].update(stock_quantity=3, stock_revision=8)
    connection = sqlite3.connect(path)
    try:
        connection.execute("UPDATE cache SET json_value=? WHERE cache_key='inventory'", (json.dumps(inventory),))
        connection.commit()
        checkpoint = connection.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        assert checkpoint[0] == 0, "Could not consolidate the emulator database journal"
    finally:
        connection.close()
    shell(f"run-as {PACKAGE} rm -f databases/{DB_NAME}-wal databases/{DB_NAME}-shm")
    write_private(f"databases/{DB_NAME}", path.read_bytes())
    launch()
    edit_stocktake()
    snapshot("08-stocktake-edit-360dp")
    tap(contains="Lấy mốc tồn mới", cls="Button", scroll=True)
    find("Làm mới mốc tồn?")
    snapshot("09-reference-confirmation-360dp")
    tap("Hủy", cls="Button")
    tap(contains="Lấy mốc tồn mới", cls="Button", scroll=True)
    tap("Dùng tồn mới", cls="Button")
    replace(field("Tìm mặt hàng"), "Oc huong")
    hide_keyboard()
    replace(field("Số thực tế (kg)"), "-1")
    hide_keyboard()
    tap("Lưu thay đổi phiếu kiểm", cls="Button")
    find("Chưa lưu được phiếu kiểm")
    snapshot("10-stocktake-error-360dp")
    tap("Đóng", cls="Button")
    replace(field("Số thực tế (kg)"), "0")
    hide_keyboard()
    tap("Lưu thay đổi phiếu kiểm", cls="Button")
    # Returning from an edited stocktake preserves the home's scroll position.
    find("Nhập hàng", cls="TextView", scroll=True)
    rows = payloads("stocktakes")
    assert len(rows) == 1 and rows[0][0] == record_id
    saved = rows[0][1]
    assert saved["client_sync_id"] != original["client_sync_id"]
    assert saved["items"] == [{"item_id": 1, "actual_quantity": 0, "expected_quantity": 3, "expected_revision": 8}]
    (OUTPUT / "stocktake-payload.json").write_text(json.dumps(saved, ensure_ascii=False, indent=2))


def narrow_screens():
    global WIDTH
    WIDTH = 960  # density 480 => 320 dp, font scale 1.3
    shell("wm size 960x1920")
    shell("settings put system font_scale 1.3")
    launch()
    header_is_reachable()
    snapshot("11-home-320dp-font130")
    tap("Cài đặt", cls="Button")
    snapshot("12-settings-320dp-font130")
    tap("Hủy", cls="Button")
    tap(contains="Tạo phiếu nhập", cls="Button")
    snapshot("13-receipt-320dp-font130")
    tap("+ Thêm hàng hóa", cls="Button", scroll=True)
    replace(find(cls="AutoCompleteTextView"), "Oc huong")
    snapshot("14-add-line-keyboard-320dp-font130")
    find("Thêm vào phiếu", cls="Button")
    launch()
    edit_stocktake()
    replace(field("Tìm mặt hàng"), "Oc huong")
    hide_keyboard()
    replace(field("Số thực tế (kg)"), "0")
    snapshot("15-stocktake-keyboard-320dp-font130")
    find("Lưu thay đổi phiếu kiểm", cls="Button")


class Recorder(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        REQUESTS.append({"method": self.command, "path": self.path})
        self.send_response(503)
        self.end_headers()
        self.wfile.write(b'{"detail":"Smoke test must not access the network"}')

    do_POST = do_GET

    def log_message(self, *_):
        pass


def main():
    global SERIAL
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    args = parser.parse_args()
    assert args.apk.is_file(), f"APK not found: {args.apk}"
    OUTPUT.mkdir(parents=True, exist_ok=True)
    requested = os.environ.get("ANDROID_SERIAL")
    devices = [line.split()[0] for line in adb("devices").splitlines()[1:]
               if len(line.split()) == 2 and line.split()[1] == "device"]
    emulators = [device for device in devices if device.startswith("emulator-")]
    if requested:
        assert requested in emulators, "ANDROID_SERIAL must identify a connected emulator"
        SERIAL = requested
    else:
        assert len(emulators) == 1, f"Expected one disposable emulator, got {emulators}"
        SERIAL = emulators[0]
    assert shell("getprop ro.kernel.qemu") == "1", "Refusing to modify a physical device"

    server = http.server.ThreadingHTTPServer(("0.0.0.0", 8765), Recorder)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        print(f"Running UI smoke on {SERIAL}; fixture data only", flush=True)
        adb("install", "-r", str(args.apk), timeout=90)
        shell(f"pm clear {PACKAGE}")
        shell("wm size 1080x1920")
        shell("wm density 480")
        shell("settings put system font_scale 1.0")
        shell("settings put secure show_ime_with_hard_keyboard 1")
        shell("input keyevent 82")
        adb("logcat", "-c")
        adb("logcat", "-b", "crash", "-c")
        seed()
        launch()
        header_is_reachable()
        # Reinstall the same signed APK over a populated database, without clearing it.
        queued = payloads("receipts")
        assert any(row[2] == 0 for row in queued), "No pending receipt in upgrade fixture"
        adb("install", "-r", str(args.apk), timeout=90)
        launch()
        assert payloads("receipts") == queued, "Reinstall changed offline receipts"
        print("Reinstall with matching signature preserved pending receipts", flush=True)
        snapshot("01-home-360dp")
        failures = {}
        scenario_results = {}

        def run_scenario(name, scenario):
            print(f"Scenario: {name}", flush=True)
            try:
                # Each scenario starts independently of the previous dialog or IME.
                launch()
                scenario()
                scenario_results[name] = {"status": "PASS"}
                print(f"Scenario PASS: {name}", flush=True)
            except Exception:
                failure = traceback.format_exc()
                failures[name] = failure
                scenario_results[name] = {"status": "FAIL", "details": f"failure-{name}.txt"}
                (OUTPUT / f"failure-{name}.txt").write_text(failure)
                print(f"Scenario FAIL: {name}\n{failure}", flush=True)
                try:
                    snapshot(f"failure-{name}")
                except Exception:
                    (OUTPUT / f"failure-{name}-snapshot.txt").write_text(traceback.format_exc())
            finally:
                for suffix, capture in (
                    ("logcat", lambda: adb("logcat", "-d", "-v", "threadtime")),
                    ("window", lambda: shell("dumpsys window windows")),
                ):
                    try:
                        (OUTPUT / f"{name}-{suffix}.txt").write_text(capture())
                    except Exception:
                        (OUTPUT / f"{name}-{suffix}-error.txt").write_text(traceback.format_exc())

        run_scenario("qr-camera", scanner_flow)
        run_scenario("receipt-layout", receipt_layout_preferences)
        run_scenario("daily-receipt-history", daily_receipt_history)
        run_scenario("receipt", receipt_flow)
        run_scenario("stocktake", stocktake_flow)
        try:
            has_stocktake = bool(payloads("stocktakes"))
        except Exception:
            has_stocktake = False
            failures["narrow-precondition"] = traceback.format_exc()
            (OUTPUT / "failure-narrow-precondition.txt").write_text(failures["narrow-precondition"])
        if has_stocktake:
            run_scenario("narrow", narrow_screens)
        else:
            reason = "No saved stocktake exists for the narrow-screen edit scenario"
            scenario_results["narrow"] = {"status": "SKIPPED", "reason": reason}
            failures.setdefault("narrow-precondition", reason)
            print(f"Scenario SKIPPED: narrow — {reason}", flush=True)
        if REQUESTS:
            failures["offline-network"] = f"Unexpected API requests during offline UI actions: {REQUESTS}"
        (OUTPUT / "scenario-results.json").write_text(json.dumps(scenario_results, indent=2))
        if failures:
            summary = "FAIL: native Android UI smoke scenarios: " + ", ".join(failures)
            (OUTPUT / "result.txt").write_text(summary + "\n")
            raise AssertionError(summary)
        (OUTPUT / "result.txt").write_text(
            "PASS: native Android 15 UI smoke at 360dp and 320dp/font 1.3.\n"
            "Validated daily receipt summary, offline edit/delete, BANK/fund 1, unit prices/manual edit, validation retention,\n"
            "zero-vs-blank stocktake, reference confirmation, error dialog, and zero API requests.\n"
            "Screenshots use synthetic QA fixtures, not production data.\n")
        print((OUTPUT / "result.txt").read_text(), flush=True)
    except Exception:
        (OUTPUT / "failure.txt").write_text(traceback.format_exc())
        try:
            snapshot("failure")
        except Exception:
            pass
        raise
    finally:
        (OUTPUT / "api-requests.json").write_text(json.dumps(REQUESTS, indent=2))
        try:
            (OUTPUT / "logcat.txt").write_text(adb("logcat", "-d", "-v", "threadtime"))
            (OUTPUT / "window.txt").write_text(shell("dumpsys window windows"))
        finally:
            server.shutdown()


if __name__ == "__main__":
    main()

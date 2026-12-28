"""Exercise all Manager reports with a disposable database and local HTTP server."""

import os
import tempfile
import threading
import time
from datetime import date
from pathlib import Path
import uvicorn
from playwright.sync_api import sync_playwright


def run(pw, connect, port):
    b = pw.chromium.launch(executable_path=os.getenv("OC11_TEST_CHROMIUM"))
    p = b.new_page(viewport={"width": 1366, "height": 900}, accept_downloads=True)
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.on("response", lambda r: errors.append((r.status, r.url)) if r.status >= 400 else None)
    p.set_default_timeout(10000)

    def click(label):
        p.get_by_text(label, exact=True).first.click()

    def nav(label):
        p.locator(".ant-menu-submenu").filter(has=p.get_by_text("Báo cáo", exact=True)).get_by_text(
            label, exact=True
        ).click()

    def check(text):
        p.get_by_text(text, exact=True).first.wait_for()

    def close():
        p.locator(".ant-drawer-close").last.click()
        p.locator(".ant-drawer-content").last.wait_for(state="hidden")

    try:
        assert p.request.post(f"http://127.0.0.1:{port}/api/auth/setup",
                              headers={"X-OC11-Local": "1"}, data={"pin": "001234"}).ok
        p.goto(f"http://127.0.0.1:{port}/")
        click("Báo cáo")
        nav("Doanh thu")
        check("BH02")
        print("sales loaded", flush=True)
        assert "89%" in p.locator(".rp-donut").inner_text()
        assert p.pdf(prefer_css_page_size=True, print_background=True).startswith(b"%PDF")
        click("BH02")
        check("Đơn BH02")
        close()
        click("Món bán")
        check("Ốc hương rang muối")
        p.get_by_label("Tìm trong báo cáo").fill("oc huong")
        with p.expect_download() as dl:
            click("Xuất CSV")
        assert "Ốc hương" in Path(dl.value.path()).read_text()
        click("Ốc hương rang muối")
        check("BH01")
        nav("Nhập hàng")
        check("PN01")
        click("PN01")
        check("Phiếu PN01")
        assert (
            "PC01" in p.locator(".ant-drawer-body").inner_text()
            and "PC02" in p.locator(".ant-drawer-body").inner_text()
        )
        p.locator(".rp-link").filter(has_text="PC02").click()
        check("Chứng từ PC02")
        close()
        print("sales, CSV, purchases and linked payments PASS", flush=True)
        nav("Tồn kho")
        check("Ốc hương")
        click("Ốc hương")
        check("Biến động trong kỳ")
        close()
        nav("Thu chi")
        check("PC03")
        click("Theo quỹ")
        check("HDK")
        click("HDK")
        check("PC01")
        nav("Lợi nhuận")
        check("Lãi ước tính")
        click("Loại chi vận hành")
        check("Gas")
        click("Gas")
        click("Lưu lựa chọn")
        print("inventory, funds, category selection PASS", flush=True)
        nav("Chốt ngày")
        check("Lưu chốt ngày")
        p.get_by_label("Thực tế Quán").fill("1240000")
        p.get_by_label("Thực tế Quán").fill("")
        p.get_by_label("Thực tế HDK").fill("400000")
        p.get_by_label("Ghi chú chốt ngày").fill("Thử xóa số")
        assert p.get_by_text("Lưu chốt ngày", exact=True).first.locator("..").is_disabled()
        p.get_by_label("Thực tế Quán").fill("1240000")
        p.get_by_label("Ghi chú chốt ngày").fill("Đã kiểm")
        assert p.pdf(prefer_css_page_size=True, print_background=True).startswith(b"%PDF")
        click("Lưu chốt ngày")
        click("Lưu biên bản")
        check("Lịch sử chốt (1)")
        click("Lịch sử chốt (1)")
        check("Ghi chú · Đã kiểm")
        close()
        with connect() as db:
            db.execute("UPDATE fund_transactions SET is_void=1 WHERE reference_code='PC03'")
        click("Tải lại")
        p.get_by_text("Số liệu đã thay đổi sau lần chốt", exact=False).wait_for()
        print("closing + history + stale snapshot PASS", flush=True)
        p.set_viewport_size({"width": 1024, "height": 768})
        nav("Doanh thu")
        check("BH01")
        assert p.evaluate("document.documentElement.scrollWidth") <= 1024
        p.locator(".ant-picker-range input").first.click()
        p.locator(".ant-picker-presets").get_by_text("Hôm nay", exact=True).click()
        check("BH02")
        p.get_by_text("BH01", exact=True).wait_for(state="hidden")
        nav("Nhập hàng")
        check("PN02")
        assert not p.get_by_text("PN01", exact=True).count()
        with connect() as db:
            db.executemany(
                "INSERT INTO sales_orders(order_code,order_time,status,settlement_status,total_amount) VALUES (?,?,?, ?,?)",
                [
                    (f"TEST{i:04}", date.today().isoformat() + "T19:42", "PAID", "DEBT", 1000)
                    for i in range(517)
                ],
            )
        nav("Doanh thu")
        check("TEST0516")
        p.get_by_label("Tìm trong báo cáo").fill("TEST")
        p.get_by_text("517 dòng", exact=False).first.wait_for()
        with p.expect_download() as dl:
            click("Xuất CSV")
        data = Path(dl.value.path()).read_text()
        assert (
            data.count("TEST") == 517
            and "BH02" not in data
            and data.index("TEST0516") < data.index("TEST0000")
        )
        print("one day + remember range + CSV over 500 filtered rows PASS")
        assert not errors, errors
    finally:
        b.close()


if __name__ == "__main__":
    tmp = tempfile.TemporaryDirectory()
    os.environ.update(
        OC11_DB_PATH=tmp.name + "/test.db",
        OC11_DATA_DIR=tmp.name,
        OC11_ANDROID_SYNC="0",
        OC11_STATIC_DIR=str(Path(__file__).resolve().parents[2] / "manager-web" / "dist"),
    )
    from backend.app.main import app
    from backend.app.database import init_db, connect
    from backend.tests.test_reports import seed

    assert (Path(os.environ["OC11_STATIC_DIR"]) / "index.html").is_file(), "Build manager-web first"
    init_db()
    seed(date.today().isoformat())
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning", proxy_headers=False)
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for i in range(80):
            if server.started:
                break
            time.sleep(0.1)
        assert server.started
        port = server.servers[0].sockets[0].getsockname()[1]
        with sync_playwright() as pw:
            run(pw, connect, port)
    finally:
        server.should_exit = True
        thread.join(timeout=4)

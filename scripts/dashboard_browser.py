"""Exercise the production build through FastAPI, using only temporary SQLite files."""
import argparse
from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
from time import sleep
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright
from benchmark_dashboard import DAY, seed
from backend.app.database import connect


@contextmanager
def server(count):
    with tempfile.TemporaryDirectory() as temp:
        os.environ["OC11_DB_PATH"] = str(Path(temp) / "browser.db")
        os.environ["OC11_DATA_DIR"] = temp
        seed(count)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        url = f"http://127.0.0.1:{port}"
        dist = Path("manager-web/dist").resolve()
        assert (dist / "index.html").exists(), "Build manager-web first"
        proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "backend.app.main:app", "--port", str(port)],
                                env={**os.environ, "OC11_STATIC_DIR": str(dist)},
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(200):
                try:
                    with urlopen(url + "/api/health", timeout=1):
                        break
                except OSError:
                    if proc.poll() is not None:
                        raise RuntimeError("FastAPI terminated")
                    sleep(0.05)
            yield url
        finally:
            proc.terminate()
            proc.wait(timeout=10)


def sign_in(page, url):
    # Each benchmark uses its own disposable database, shared by several fresh browsers.
    headers = {"X-OC11-Local": "1"}
    status = page.request.get(url + "/api/auth/session", headers=headers).json()
    path = "/api/auth/setup" if status["setup_required"] else "/api/auth/login"
    assert page.request.post(url + path, headers=headers, data={"pin": "001234"}).ok


def first_display(browser, url, size, mode):
    page = browser.new_page(locale="vi-VN", timezone_id="Asia/Ho_Chi_Minh")
    sign_in(page, url)
    page.clock.set_fixed_time(datetime.fromisoformat(DAY + "T05:00:00+00:00"))
    scripts = []
    page.on("response", lambda r: scripts.append(int(r.headers.get("content-length", 0)))
            if r.request.resource_type == "script" else None)
    page.goto(url + ("/?mode=pos" if mode == "pos" else "/"), wait_until="commit")
    selector = ".pos-dashboard-metric strong" if mode == "pos" else ".metric-green .ant-statistic-content-value"
    expected = f"{size // 10 * 100:,}".replace(",", ".")
    # Observe the first frame with the expected nonzero revenue, including JS and network time.
    elapsed = page.evaluate("""([selector, expected]) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Revenue missing')), 30000);
      function sample() {
        if (document.querySelector(selector)?.textContent.trim().split(' ')[0] === expected) {
          clearTimeout(timeout);
          resolve(performance.now());
        } else requestAnimationFrame(sample);
      }
      sample();
    })""", [selector, expected])
    js = sum(scripts)
    page.close()
    return elapsed, js


def exercise(browser, url):
    with connect() as db:
        db.execute("INSERT INTO menu_groups(name) VALUES ('Menu')")
        db.execute("INSERT INTO menu_items(name,menu_group_id,sale_unit_id,base_price) VALUES ('Ốc',1,1,100)")
        db.execute("UPDATE sales_order_items SET menu_item_id=1")
        db.execute("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,direction,amount,
                      source_type,source_id) VALUES (1,?,'NORMAL','OUT',5,'PURCHASE_RECEIPT','1')""", (DAY,))
    page = browser.new_page(locale="vi-VN", timezone_id="Asia/Ho_Chi_Minh")
    sign_in(page, url)
    page.clock.set_fixed_time(datetime.fromisoformat(DAY + "T05:00:00+00:00"))
    page.set_default_timeout(6000)
    page.goto(url)
    status = page.get_by_role("status").filter(has_text="Cập nhật lúc")
    expect(status).to_be_visible()
    manager_revenue = page.locator(".metric-green .ant-statistic-content-value").inner_text()
    summary_url = "**/api/dashboard/summary?*"
    page.route(summary_url, lambda r: r.fulfill(status=503, json={"detail": "Thử lỗi mạng"}))
    page.get_by_role("button", name="Làm mới").click()
    expect(page.get_by_role("status")).to_contain_text("Đang hiển thị dữ liệu cũ lúc")
    expect(page.locator(".metric-green")).to_contain_text(manager_revenue)
    page.reload()
    expect(page.get_by_role("status")).to_contain_text("Thử lỗi mạng")
    expect(page.locator(".metric-green")).to_have_count(0)
    page.unroute(summary_url)
    page.get_by_role("button", name="Làm mới").click()
    expect(status).to_be_visible()
    page.locator(".dashboard-heading .ant-select").click()
    page.locator(".ant-select-item-option").get_by_text("Tùy chọn").click()
    expect(page.get_by_role("status")).to_contain_text("Chọn đủ")
    page.get_by_label("Từ ngày").fill("2024-01-01")
    page.get_by_label("Đến ngày").fill("2024-01-02")
    expect(page.locator(".metric-green .ant-statistic-content-value")).to_have_text("0")
    delayed = []
    page.route("**/api/dashboard/summary?from_date=2024-01-01&to_date=2024-01-03", lambda route: delayed.append(route))
    with page.expect_request(lambda r: "to_date=2024-01-03" in r.url):
        page.get_by_label("Đến ngày").fill("2024-01-03")
    page.get_by_label("Đến ngày").fill(DAY)
    expect(page.locator(".metric-green .ant-statistic-content-value")).not_to_have_text("0")
    expect(status).to_be_visible()
    # Return the old period after the newer request completed.
    delayed[0].fulfill(response=delayed[0].fetch())
    expect(page.locator(".metric-green .ant-statistic-content-value")).not_to_have_text("0")
    page.locator(".ant-menu-submenu-title").get_by_text("Hàng hóa", exact=True).click()
    page.get_by_role("menuitem", name="Nhóm hàng hóa").click()
    expect(page.locator(".topbar-title")).to_have_text("Nhóm hàng hóa")
    page.get_by_role("menuitem", name="Danh sách hàng hóa").click()
    page.get_by_role("button", name="Sửa", exact=True).first.click()
    expect(page.get_by_role("dialog")).to_contain_text("Quy đổi")
    page.get_by_role("dialog").locator(".ant-modal-close").click()
    page.locator(".ant-menu-submenu-title").get_by_text("Thu chi", exact=True).click()
    ledger = page.get_by_role("menuitem", name="Sổ tiền mặt - Sổ tiền gửi")
    ledger.click()
    page.locator("button[title='P4']").click()
    expect(page.get_by_role("dialog")).to_contain_text("Phiếu nhập P4")
    page.get_by_role("dialog").get_by_role("button", name="Trả nợ").click()
    voucher = page.get_by_role("dialog")
    expect(voucher).to_contain_text("Phiếu chi")
    expect(voucher.locator("input").filter(visible=True).first).to_be_visible()
    assert "P4" in voucher.evaluate("el => [...el.querySelectorAll('input, textarea')].map(i=>i.value).join(' ')")
    page.get_by_role("dialog").locator(".ant-modal-close").click()
    page.locator("button[title='S4']").click()
    expect(page.get_by_role("dialog")).to_contain_text("Đơn bán S4")
    page.get_by_role("dialog").get_by_role("button", name="Sửa", exact=True).click()
    expect(page.get_by_role("heading", name="Sửa đơn S4")).to_be_visible()
    draft = page.locator(".sales-cart-qty input").first
    draft.fill("3")
    draft.press("Tab")
    page.get_by_role("menuitem", name="Tổng quan").click()
    if not page.get_by_role("menuitem", name="Đơn bán hàng").is_visible():
        page.locator(".ant-menu-submenu-title").get_by_text("Bán hàng", exact=True).click()
    page.locator(".ant-menu-item").get_by_text("Bán hàng", exact=True).click()
    expect(draft).to_have_value("3")
    expect(page.get_by_text("Hóa đơn điện tử", exact=True)).to_have_count(0)
    page.get_by_role("button", name="Đơn bán hàng", exact=True).click()
    page.locator(".ant-menu-item").get_by_text("Bán hàng", exact=True).click()
    expect(page.get_by_role("heading", name="Sửa đơn S4")).to_have_count(0)
    pos_assets = []
    page.on("response", lambda r: pos_assets.append(r.url) if "/assets/" in r.url else None)
    page.goto(url + "/?mode=pos")
    expect(page.locator(".pos-dashboard-metric strong").first).to_have_text(manager_revenue + " đ")
    assert any("/PosApp-" in asset and asset.endswith(".css") for asset in pos_assets)
    assert not any("/App-" in asset and asset.endswith(".js") for asset in pos_assets)
    page.get_by_role("button", name="Menu", exact=True).click()
    page.get_by_role("button", name="Cấu hình in bếp").click()
    modal = page.get_by_role("dialog")
    expect(modal).to_be_visible()
    assert modal.evaluate("el => !!el.closest('body.oc11-pos-mode') && !el.closest('#root')")
    page.get_by_role("dialog").locator(".ant-modal-close").click()
    # Resume a tab after the calendar day changed.
    page.clock.set_fixed_time(datetime.fromisoformat("2025-01-06T05:00:00+00:00"))
    with page.expect_response(lambda r: "/dashboard/summary?from_date=2025-01-06" in r.url):
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    page.close()

    overnight = browser.new_page(timezone_id="Asia/Ho_Chi_Minh")
    sign_in(overnight, url)
    overnight.clock.install(time=datetime.fromisoformat("2025-01-05T23:59:50+07:00"))
    overnight.goto(url + "/?mode=pos")
    expect(overnight.get_by_role("status")).to_contain_text("Cập nhật lúc")
    with overnight.expect_response(lambda r: "/dashboard/summary?from_date=2025-01-06" in r.url):
        overnight.clock.fast_forward(12000)
    overnight.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", action="store_true")
    parser.add_argument("--sizes", nargs="+", type=int, default=[100, 1000, 5000])
    args = parser.parse_args()
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH") or shutil.which("chromium") or None)
        if args.benchmark:
            for size in args.sizes:
                with server(size) as url:
                    for mode in ("manager", "pos"):
                        runs = [first_display(browser, url, size, mode) for _ in range(3)]
                        print(json.dumps(dict(size=size, mode=mode, ms=round(statistics.median(x[0] for x in runs), 1),
                                              js_bytes=runs[-1][1])), flush=True)
        else:
            with server(200) as url:
                exercise(browser, url)
            print("Dashboard browser checks passed.")

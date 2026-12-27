import React from "react";
import ReactDOM from "react-dom/client";
import "antd/dist/reset.css";
import ModuleBoundary from "./ModuleBoundary";
import "./styles.css";

const mode = new URLSearchParams(window.location.search).get("mode");
// The body flag also covers dialogs rendered outside the app root.
document.body.classList.toggle("oc11-pos-mode", mode === "pos");
if (mode === "pos") {
  const reportUrl = "/api/backup/pos-reports";
  const reportRequest = { method: "POST", headers: { "X-OC11-Local": "1", "X-OC11-Channel": "POS" } };
  // The desktop launcher exits before the POS window closes. Ask the running backend
  // to save on page exit and catch up after interrupted sessions on the next open.
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    void fetch(reportUrl, { ...reportRequest, keepalive: true }).catch(() => {});
  });
  window.addEventListener("pageshow", () => {
    void fetch(reportUrl + "?check_yesterday=true", reportRequest)
      .then(async response => {
        if (!response.ok || (await response.json()).status === "error") {
          throw new Error("Không thể lưu báo cáo POS. Kiểm tra thư mục Google Drive.");
        }
      })
      .catch(error => console.warn(error));
  });
}
const root = ReactDOM.createRoot(document.getElementById("root")!);

const entries = {
  manager: () => import("./App"),
  pos: () => import("./PosApp")
};

function openApp() {
  root.render(<p role="status">Đang mở giao diện…</p>);
  const entry = entries[mode === "pos" ? "pos" : "manager"]();
  entry.then(({ default: App }) => {
    root.render(<React.StrictMode><ModuleBoundary><App /></ModuleBoundary></React.StrictMode>);
  }).catch(() => {
    root.render(<p role="alert">Không tải được giao diện. <button onClick={() => location.reload()}>Tải lại trang</button></p>);
  });
}

openApp();

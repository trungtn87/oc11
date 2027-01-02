import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  ClockCircleOutlined, ExportOutlined, ImportOutlined, MenuOutlined,
  LogoutOutlined, MoonOutlined, PrinterOutlined, ProfileOutlined, SwapOutlined, WalletOutlined
} from "@ant-design/icons";

import { useAccess } from "./SessionGate";

type Props = {
  dark: boolean;
  onToggleTheme: () => void;
  onAttendance: () => void;
  onAdvance: () => void;
  onTransfer: () => void;
  onPurchase: () => void;
  onKitchen: () => void;
  onPrinters: () => void;
};

export default function PosUtilityMenu(props: Props) {
  const { user, logout } = useAccess();
  const manager = user.role === "MANAGER";
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function closeOutside(event: Event) {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [open]);

  function handleKey(event: KeyboardEvent) {
    if (event.key === "Escape" && open) {
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const down = event.key === "ArrowDown";
    function move() {
      const buttons = Array.from(panel.current?.querySelectorAll("button") ?? []);
      const index = buttons.findIndex(button => button === document.activeElement);
      const next = index < 0 ? (down ? 0 : buttons.length - 1) : index + (down ? 1 : -1);
      buttons[(next + buttons.length) % buttons.length]?.focus();
    }
    if (open) move();
    else {
      setOpen(true);
      requestAnimationFrame(move);
    }
  }

  function run(action: () => void) {
    setOpen(false);
    trigger.current?.focus();
    action();
  }

  return (
    <div className="pos-menu-wrap" ref={wrapper} onKeyDown={handleKey}>
      <button type="button" className="pos-menu-button" aria-label="Menu"
        ref={trigger} aria-expanded={open} aria-controls={open ? "pos-utilities" : undefined}
        onClick={() => setOpen(value => !value)}>
        <MenuOutlined aria-hidden="true" />
      </button>
      {open && (
        <div id="pos-utilities" className="pos-menu-popup" ref={panel} role="group" aria-label="Tiện ích POS">
          <div className="pos-username">{user.name} · {manager ? "Quản lý" : "Thu ngân"}</div>
          <div role="group" aria-label="Thao tác nhanh">
            <button type="button" onClick={() => run(props.onAttendance)}>
              <ClockCircleOutlined aria-hidden /> Chấm công
            </button>
            <button type="button" onClick={() => run(props.onAdvance)}>
              <WalletOutlined aria-hidden /> Ứng lương
            </button>
            {manager && <>
              <button type="button" onClick={() => run(props.onTransfer)}>
                <SwapOutlined aria-hidden /> Chuyển tiền đi chợ
              </button>
              <button type="button" onClick={() => run(props.onPurchase)}>
                <ImportOutlined aria-hidden /> Nhập hàng nhanh
              </button>
            </>}
          </div>
          {manager && <div role="group" aria-label="In ấn">
            <button type="button" onClick={() => run(props.onKitchen)}>
              <ProfileOutlined aria-hidden /> Cấu hình in bếp
            </button>
            <button type="button" onClick={() => run(props.onPrinters)}>
              <PrinterOutlined aria-hidden /> Cài đặt máy in
            </button>
          </div>}
          <div role="group" aria-label="Hệ thống">
            {manager && <button type="button" onClick={() => run(() => window.open("/", "_blank", "noopener,noreferrer"))}>
              <ExportOutlined aria-hidden /> Đến Web quản lý
            </button>}
            <button type="button" onClick={() => run(logout)}>
              <LogoutOutlined aria-hidden /> Đăng xuất
            </button>
            <button type="button" aria-pressed={props.dark} onClick={props.onToggleTheme}>
              <MoonOutlined aria-hidden /> Chế độ tối
              <span aria-hidden="true" className="pos-theme-switch" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

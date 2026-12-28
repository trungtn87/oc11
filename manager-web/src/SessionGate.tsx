import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, clientHeaders, request } from "./api";
import { oc11LogoDataUri } from "./oc11LogoData";
import "./SessionGate.css";

export type User = { id: number; name: string; role: "MANAGER" | "CASHIER" };
type Session = { user: User | null; setup_required: boolean; local: boolean };
type Access = { user: User; local: boolean; logout: () => void };
const AccessContext = createContext<Access | null>(null);

export function useAccess() {
  const access = useContext(AccessContext);
  if (!access) throw new Error("Chưa đăng nhập.");
  return access;
}

function saveReports(yesterday = false) {
  const url = "/api/backup/pos-reports" + (yesterday ? "?check_yesterday=true" : "");
  return fetch(url, { method: "POST", headers: clientHeaders, keepalive: !yesterday })
    .then(async reply => {
      if (!reply.ok || (await reply.json()).status === "error") {
        throw new Error("Không thể lưu báo cáo POS. Kiểm tra thư mục Google Drive.");
      }
    }).catch(error => console.warn(error));
}

export function SessionGate({ pos, children }: { pos: boolean; children: ReactNode }) {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const user = session?.user;
  const leaving = useRef(false);

  function enter(next: Session) {
    if (!pos && next.user?.role === "CASHIER") {
      location.replace("/?mode=pos");
      return;
    }
    setSession(next);
  }

  useEffect(() => {
    request<Session>("/api/auth/session").then(enter).catch(() => setError(true));
    // Web and POS tabs on this browser share one HttpOnly session cookie.
    const updates = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("oc11.access") : null;
    channel.current = updates;
    if (updates) updates.onmessage = () => location.reload();
    return () => updates?.close();
  }, []);

  useEffect(() => {
    if (!user) return;
    const reload = () => location.reload();
    async function verify() {
      try {
        const current = await request<Session>("/api/auth/session");
        if (current.user?.id !== user?.id || current.user?.role !== user?.role) reload();
      } catch { /* A network interruption alone must not discard an open order. */ }
    }
    const timer = window.setInterval(verify, 30000);
    window.addEventListener("focus", verify);
    window.addEventListener("oc11-session-ended", reload);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", verify);
      window.removeEventListener("oc11-session-ended", reload);
    };
  }, [user]);

  useEffect(() => {
    if (!user || !pos || !session?.local) return;
    // The desktop launcher exits before the POS window closes.
    const save = (event: PageTransitionEvent) => {
      if (!event.persisted && !leaving.current) void saveReports();
    };
    void saveReports(true);
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [user, pos, session?.local]);

  async function logout() {
    if (leaving.current || !window.confirm("Đăng xuất trên trình duyệt này? Thay đổi chưa lưu sẽ bị mất.")) return;
    leaving.current = true;
    try {
      if (pos && session?.local) void saveReports();
      await request("/api/auth/logout", { method: "POST" });
      channel.current?.postMessage("logout");
      location.reload();
    } catch {
      leaving.current = false;
      window.alert("Chưa đăng xuất được. Kiểm tra kết nối và thử lại.");
    }
  }

  if (session && user) {
    return <AccessContext.Provider value={{ user, local: session.local, logout }}>
      {children}
    </AccessContext.Provider>;
  }

  return <main className="pin-screen">
    <section className="pin-panel" aria-label="Đăng nhập Ốc 11">
      <div className="pin-brand"><img src={oc11LogoDataUri} alt="" />Quán Ốc 11</div>
      {error || (session?.setup_required && !session.local)
        ? <><p role="alert">{error ? "Không kết nối được với máy chủ."
          : "Hãy tạo tài khoản quản lý đầu tiên trên máy thu ngân."}</p>
          <button className="pin-primary" onClick={() => location.reload()}>Thử lại</button></>
        : !session ? <p role="status">Đang kết nối…</p>
        : <PinForm setup={session.setup_required} onSuccess={next => {
          channel.current?.postMessage("login");
          enter(next);
        }} />}
    </section>
  </main>;
}

function PinForm({ setup, onSuccess }: { setup: boolean; onSuccess: (session: Session) => void }) {
  const [name, setName] = useState("Quản lý");
  const [pin, setPin] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);

  async function submit(value: string) {
    if (submitting.current || value.length !== 6) return;
    if (setup && repeat !== value) {
      setError("Hai mã PIN chưa khớp.");
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await request<Session>(setup ? "/api/auth/setup" : "/api/auth/login", {
        method: "POST", body: JSON.stringify(setup ? { name: name.trim(), pin: value } : { pin: value })
      });
      onSuccess(next);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Không thể kết nối. Hãy thử lại.");
      setPin("");
      setRepeat("");
      setBusy(false);
      submitting.current = false;
      input.current?.focus();
    }
  }

  function type(value: string) {
    if (busy || !/^[0-9]{0,6}$/.test(value)) return;
    setPin(value);
    setError("");
    if (!setup && value.length === 6) void submit(value);
  }

  return <form onSubmit={event => { event.preventDefault(); void submit(pin); }} autoComplete="off">
    <h1>{setup ? "Tạo tài khoản quản lý" : "Nhập mã PIN"}</h1>
    <p>{setup ? "Đặt mã PIN gồm 6 chữ số để đăng nhập." : "Nhập đủ 6 số để đăng nhập."}</p>
    {setup ? <div className="pin-setup">
      <label>Tên quản lý<input required maxLength={60} value={name} onChange={e => setName(e.target.value)} /></label>
      <label>Mã PIN<input type="password" inputMode="numeric" autoComplete="new-password" ref={input}
        maxLength={6} value={pin} onChange={e => type(e.target.value)} /></label>
      <label>Nhập lại mã PIN<input type="password" inputMode="numeric" autoComplete="new-password"
        maxLength={6} value={repeat} onChange={e => {
          if (/^[0-9]*$/.test(e.target.value)) setRepeat(e.target.value);
          setError("");
        }} /></label>
      <button className="pin-primary" disabled={busy || !name.trim() || pin.length !== 6 || repeat.length !== 6}>
        {busy ? "Đang tạo…" : "Tạo và đăng nhập"}
      </button>
    </div> : <>
      <div className="pin-digits">
        <input type="password" aria-label="Mã PIN" inputMode="none" autoComplete="off" autoFocus
          ref={input} readOnly={busy} maxLength={6} value={pin} onChange={e => type(e.target.value)} />
        {Array.from({ length: 6 }, (_, index) =>
          <span key={index} aria-hidden className={index === pin.length ? "current" : ""}>{index < pin.length ? "●" : ""}</span>)}
      </div>
      <div className="pin-keypad">
        {["1","2","3","4","5","6","7","8","9","Xóa","0","⌫"].map(key =>
          <button type="button" key={key} disabled={busy} aria-label={key === "⌫" ? "Xóa một số" : key}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              type(key === "Xóa" ? "" : key === "⌫" ? pin.slice(0, -1) : pin + key);
              input.current?.focus();
            }}>{key}</button>)}
      </div>
    </>}
    <div className="pin-feedback" aria-live="polite">
      {error ? <span role="alert">{error}</span> : !setup && busy ? "Đang đăng nhập…" : null}
    </div>
  </form>;
}

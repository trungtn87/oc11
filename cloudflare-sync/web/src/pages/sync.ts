import { apiRequest, openModal, showToast, type ManagerUser } from "../api";
import { escapeHtml, fmtDateTime } from "../format";
import { renderQrSvg } from "../qr";

interface AndroidStatus {
  mode: string;
  name: string;
  pc: string;
  seconds: number;
  qr: Record<string, unknown> | null;
  pending: { id: string; model: string } | null;
  devices: Record<string, string>;
}

interface QuotaStatus {
  utc_day: string;
  mode: "NORMAL" | "CONSERVE" | "PROTECT";
  rows_read_est: number;
  rows_written_est: number;
  rows_read_limit: number;
  rows_written_limit: number;
  read_pct: number;
  write_pct: number;
  worker_requests: number;
  push_ops: number;
  skipped_unchanged: number;
  deferred_ops: number;
  resets_at_utc: string;
}

interface BackupStatus {
  last_backup_at: string | null;
  last_backup_drive_file: string | null;
  last_backup_sha256: string | null;
  last_backup_drill_ok: boolean | null;
  last_backup_bytes: number | null;
  stale_hours: number | null;
  is_stale: boolean;
}

interface SyncOverview {
  store_id: string;
  latest_seq: number;
  open_conflicts: number;
  devices: Array<{
    device_id: string;
    role: string;
    name: string;
    status: string;
    last_seen_at: string | null;
  }>;
  history: Array<{
    run_id: string;
    device_id: string;
    step: string;
    http_status: number;
    elapsed_ms: number;
    received_count: number;
    error: string | null;
    created_at: string;
  }>;
  android: AndroidStatus;
  quota?: QuotaStatus;
  backup?: BackupStatus;
}

interface ConflictRow {
  id: number;
  conflict_type: string;
  entity_type: string;
  entity_ref: string;
  device_id: string;
  status: string;
  created_at: string;
  local_payload: Record<string, unknown>;
  server_state: Record<string, unknown>;
}

let pollTimer: number | null = null;

export function stopSyncPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

export async function renderSyncPage(
  container: HTMLElement,
  user: ManagerUser,
  onLogout: () => Promise<void>,
): Promise<void> {
  stopSyncPolling();
  container.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Đồng bộ, Android & Tài khoản</h2>
        <p>Giám sát POS, ghép nối app Android qua Cloud và xử lý xung đột</p>
      </div>
      <div style="display:flex;gap:8px;">
        <button class="btn btn-sm" id="sync-refresh">Làm mới</button>
        <button class="btn btn-sm" id="btn-change-pw">Đổi mật khẩu</button>
        <button class="btn btn-sm btn-danger" id="btn-logout">Đăng xuất</button>
      </div>
    </div>
    <div id="sync-body"><div class="card empty-state">Đang tải trạng thái đồng bộ…</div></div>
  `;

  const paintAndroidQr = async (android: AndroidStatus, qrContainer: HTMLElement) => {
    if (android.pending) {
      qrContainer.innerHTML = `
        <div class="banner banner-warn" style="width:100%;margin-bottom:0;">
          <span>Thiết bị <strong>${escapeHtml(android.pending.model)}</strong> đang chờ duyệt ghép nối.</span>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-sm btn-primary" id="and-approve" data-id="${escapeHtml(android.pending.id)}">Duyệt</button>
            <button class="btn btn-sm" id="and-cancel">Hủy</button>
          </div>
        </div>`;
      qrContainer.querySelector("#and-approve")?.addEventListener("click", async (ev) => {
        const id = (ev.currentTarget as HTMLElement).dataset.id || "";
        await apiRequest(`/api/manager/sync/android/approve?identifier=${encodeURIComponent(id)}`, { method: "POST" });
        showToast("Đã duyệt thiết bị Android!", "ok");
        void load();
      });
      qrContainer.querySelector("#and-cancel")?.addEventListener("click", async () => {
        await apiRequest("/api/manager/sync/android/cancel", { method: "POST" });
        void load();
      });
      return;
    }

    if (android.qr) {
      const svg = await renderQrSvg(JSON.stringify(android.qr));
      qrContainer.innerHTML = `
        <div class="qr-wrap">
          ${svg}
          <div><strong>Mở app Ốc 11 Android → Quét mã kết nối Cloud</strong></div>
          <div class="muted" style="font-size:12px;">Hết hạn sau <strong id="qr-secs">${android.seconds}</strong> giây</div>
          <button class="btn btn-sm" id="and-cancel">Hủy mã QR</button>
        </div>
      `;
      qrContainer.querySelector("#and-cancel")?.addEventListener("click", async () => {
        await apiRequest("/api/manager/sync/android/cancel", { method: "POST" });
        void load();
      });
      return;
    }

    qrContainer.innerHTML = `
      <div class="muted" style="font-size:13px;margin-bottom:10px;">
        App Android nhập hàng & kiểm kho sẽ đồng bộ trực tiếp HTTPS qua Cloudflare (không cần chung Wi-Fi quán).
      </div>
      <button class="btn btn-primary" id="and-new">Tạo mã QR ghép Android (120s)</button>
    `;
    qrContainer.querySelector("#and-new")?.addEventListener("click", async () => {
      try {
        await apiRequest("/api/manager/sync/android/new", { method: "POST" });
        void load();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "err");
      }
    });
  };

  const load = async () => {
    stopSyncPolling();
    const body = container.querySelector("#sync-body") as HTMLElement;
    try {
      const [overview, conflictRes] = await Promise.all([
        apiRequest<SyncOverview>("/api/manager/sync/overview"),
        apiRequest<{ conflicts: ConflictRow[] }>("/api/manager/conflicts?status=OPEN"),
      ]);

      const roleLabel = (role: string) =>
        role === "POS_NODE" ? "Máy POS" : role === "ANDROID_PURCHASE" ? "Android" : "Manager Web";

      const quota = overview.quota;
      const backup = overview.backup;
      const pctBar = (pct: number) => {
        const clamped = Math.min(100, Math.max(0, pct));
        const color = clamped >= 85 ? "#dc2626" : clamped >= 50 ? "#d97706" : "#16a34a";
        return `<div style="height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;margin-top:4px;">
          <div style="height:100%;width:${clamped.toFixed(1)}%;background:${color};"></div>
        </div>`;
      };
      const modeBadge = quota
        ? quota.mode === "PROTECT"
          ? `<span class="badge badge-danger">PROTECT (≥85%)</span>`
          : quota.mode === "CONSERVE"
            ? `<span class="badge badge-warn">CONSERVE (≥50%)</span>`
            : `<span class="badge badge-ok">NORMAL</span>`
        : "";
      const backupCard = backup
        ? `<div class="card">
            <h3 class="card-title">
              <span>Sao lưu 3-2-1 (Google Drive)</span>
              <span class="badge ${backup.is_stale ? "badge-danger" : backup.last_backup_drill_ok ? "badge-ok" : "badge-warn"}">
                ${backup.is_stale ? "Quá hạn >26h" : backup.last_backup_drill_ok ? "Khỏe mạnh" : "Chưa kiểm chứng"}
              </span>
            </h3>
            <div style="font-size:13px;line-height:1.6;">
              <div><strong>Bản gần nhất:</strong> ${escapeHtml(backup.last_backup_at ? fmtDateTime(backup.last_backup_at) : "Chưa có heartbeat")} ${backup.stale_hours !== null ? `<span class="muted">(${backup.stale_hours} giờ trước)</span>` : ""}</div>
              <div><strong>Tệp Drive:</strong> ${escapeHtml(backup.last_backup_drive_file || "—")} ${backup.last_backup_bytes ? `<span class="muted">(${Math.round(backup.last_backup_bytes / 1024)} KB)</span>` : ""}</div>
              <div><strong>Restore drill:</strong> ${backup.last_backup_drill_ok === true ? "Đạt (integrity + FK OK)" : backup.last_backup_drill_ok === false ? "Thất bại" : "—"}</div>
              <div class="muted" style="font-size:12px;margin-top:4px;">Xuất qua D1 Export API (0 rows_written), giữ 30 ngày + 12 tháng.</div>
            </div>
          </div>`
        : "";
      const quotaCard = quota
        ? `<div class="card">
            <h3 class="card-title">
              <span>Hạn mức D1 Free (${escapeHtml(quota.utc_day)} UTC)</span>
              ${modeBadge}
            </h3>
            <div style="font-size:13px;">
              <div style="margin-bottom:10px;">
                <div style="display:flex;justify-content:space-between;"><span>Ghi dòng (rows_written)</span><strong>${quota.rows_written_est.toLocaleString("vi-VN")} / ${quota.rows_written_limit.toLocaleString("vi-VN")} (${quota.write_pct}%)</strong></div>
                ${pctBar(quota.write_pct)}
              </div>
              <div style="margin-bottom:10px;">
                <div style="display:flex;justify-content:space-between;"><span>Đọc dòng (rows_read)</span><strong>${quota.rows_read_est.toLocaleString("vi-VN")} / ${quota.rows_read_limit.toLocaleString("vi-VN")} (${quota.read_pct}%)</strong></div>
                ${pctBar(quota.read_pct)}
              </div>
              <div class="muted" style="font-size:12px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;align-items:center;">
                <span>Push: ${quota.push_ops} · Bỏ qua không đổi: ${quota.skipped_unchanged} · Hoãn: ${quota.deferred_ops}</span>
                <button class="btn btn-sm" id="btn-compact">Dọn bảng (tối đa 200 dòng)</button>
              </div>
            </div>
          </div>`
        : "";

      body.innerHTML = `
        ${quota || backup ? `<div class="two-col" style="margin-bottom:14px;">${quotaCard}${backupCard}</div>` : ""}
        <div class="two-col">
          <div class="card">
            <h3 class="card-title">
              <span>Thiết bị kết nối</span>
              <span class="badge badge-info">Oplog #${overview.latest_seq}</span>
            </h3>
            <div class="row-list">
              ${overview.devices
                .map(
                  (d) => `
                <div class="row-item">
                  <div>
                    <strong>${escapeHtml(d.name)}</strong>
                    <div class="muted" style="font-size:12px;">
                      ${roleLabel(d.role)} · ID: <code>${escapeHtml(d.device_id)}</code> · Lần cuối: ${escapeHtml(fmtDateTime(d.last_seen_at))}
                    </div>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <span class="badge ${d.status === "ACTIVE" ? "badge-ok" : "badge-muted"}">${d.status === "ACTIVE" ? "Hoạt động" : "Đã ngắt"}</span>
                    ${
                      d.role === "ANDROID_PURCHASE" && d.status === "ACTIVE"
                        ? `<button class="btn btn-sm btn-danger" data-revoke="${escapeHtml(d.device_id)}">Ngắt</button>`
                        : ""
                    }
                  </div>
                </div>`,
                )
                .join("")}
            </div>
          </div>

          <div class="card">
            <h3 class="card-title">Ghép nối app Android (Cloud)</h3>
            <div id="android-qr-slot"></div>
          </div>
        </div>

        <div class="card" style="margin-bottom:14px;">
          <h3 class="card-title">
            <span>Xung đột đồng bộ đang mở</span>
            <span class="badge ${conflictRes.conflicts.length ? "badge-danger" : "badge-ok"}">${conflictRes.conflicts.length}</span>
          </h3>
          ${
            conflictRes.conflicts.length
              ? conflictRes.conflicts
                  .map(
                    (c) => `
                <div style="padding:12px 0;border-bottom:1px solid #e2e8f0;">
                  <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center;">
                    <div>
                      <strong>${escapeHtml(c.conflict_type)}</strong> · ${escapeHtml(c.entity_type)} <code>${escapeHtml(c.entity_ref)}</code>
                      <div class="muted" style="font-size:12px;">Thiết bị: ${escapeHtml(c.device_id)} · ${escapeHtml(fmtDateTime(c.created_at))}</div>
                    </div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button class="btn btn-sm" data-res-id="${c.id}" data-res-st="RESOLVED_KEEP_SERVER">Giữ bản Cloud</button>
                      <button class="btn btn-sm" data-res-id="${c.id}" data-res-st="RESOLVED_MANUAL">Đánh dấu đã xử lý</button>
                    </div>
                  </div>
                  <div class="code-block">Local: ${escapeHtml(JSON.stringify(c.local_payload))}</div>
                  <div class="code-block">Server: ${escapeHtml(JSON.stringify(c.server_state))}</div>
                </div>`,
                  )
                  .join("")
              : `<div class="empty-state">Không có xung đột đồng bộ nào đang mở.</div>`
          }
        </div>

        <div class="card">
          <h3 class="card-title">
            <span>Lịch sử đồng bộ gần nhất</span>
            <span class="muted" style="font-size:12px;font-weight:500;">Tài khoản: ${escapeHtml(user.display_name)} (${escapeHtml(user.username)})</span>
          </h3>
          <div class="table-wrap">
            <table class="tbl">
              <thead><tr><th>Thời gian</th><th>Thiết bị</th><th>Bước</th><th class="r">HTTP</th><th class="r">ms</th><th>Ghi chú</th></tr></thead>
              <tbody>
                ${overview.history
                  .slice(0, 20)
                  .map(
                    (h) => `<tr>
                      <td class="muted">${escapeHtml(fmtDateTime(h.created_at))}</td>
                      <td><code>${escapeHtml(h.device_id)}</code></td>
                      <td>${escapeHtml(h.step)}</td>
                      <td class="r"><span class="badge ${h.http_status >= 400 ? "badge-danger" : "badge-ok"}">${h.http_status}</span></td>
                      <td class="r num">${h.elapsed_ms}</td>
                      <td class="muted">${h.error ? escapeHtml(h.error) : `${h.received_count} bản ghi`}</td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;

      const qrSlot = body.querySelector("#android-qr-slot") as HTMLElement;
      await paintAndroidQr(overview.android, qrSlot);

      // Live poll while QR or pending request is active
      if (overview.android.qr || overview.android.pending) {
        pollTimer = window.setInterval(async () => {
          try {
            const st = await apiRequest<AndroidStatus>("/api/manager/sync/android/status", { method: "POST" });
            if (Boolean(st.pending) !== Boolean(overview.android.pending) || Boolean(st.qr) !== Boolean(overview.android.qr)) {
              void load();
              return;
            }
            const secEl = qrSlot.querySelector("#qr-secs");
            if (secEl) secEl.textContent = String(st.seconds);
          } catch {
            // Silent transient retry
          }
        }, 2000);
      }

      body.querySelectorAll("[data-revoke]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = (btn as HTMLElement).dataset.revoke || "";
          if (!window.confirm("Ngắt kết nối thiết bị Android này?")) return;
          await apiRequest(`/api/manager/sync/android/revoke?identifier=${encodeURIComponent(id)}`, { method: "POST" });
          showToast("Đã ngắt kết nối thiết bị Android.", "ok");
          void load();
        });
      });

      body.querySelectorAll("[data-res-id]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = (btn as HTMLElement).dataset.resId;
          const st = (btn as HTMLElement).dataset.resSt;
          await apiRequest(`/api/manager/conflicts/${id}/resolve`, {
            method: "POST",
            body: { status: st, resolution_note: `Xử lý từ Manager Online bởi ${user.username}` },
          });
          showToast("Đã xử lý xung đột.", "ok");
          void load();
        });
      });

      body.querySelector("#btn-compact")?.addEventListener("click", async () => {
        try {
          const res = await apiRequest<{ skipped?: boolean; reason?: string; deleted?: Record<string, number> }>(
            "/api/manager/sync/compact",
            { method: "POST" },
          );
          if (res.skipped) {
            showToast(res.reason || "Đã tạm hoãn dọn bảng để bảo vệ hạn mức D1.", "err");
          } else {
            const sum = Object.values(res.deleted || {}).reduce((a, b) => a + b, 0);
            showToast(`Đã dọn ${sum} dòng cũ/hết hạn.`, "ok");
          }
          void load();
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), "err");
        }
      });
    } catch (err) {
      body.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  container.querySelector("#sync-refresh")?.addEventListener("click", () => void load());
  container.querySelector("#btn-logout")?.addEventListener("click", () => {
    stopSyncPolling();
    void onLogout();
  });
  container.querySelector("#btn-change-pw")?.addEventListener("click", () => {
    openModal(
      `
      <div class="modal-head">
        <h3>Đổi mật khẩu Manager Online</h3>
        <button class="btn btn-sm" data-modal-close>Đóng</button>
      </div>
      <div id="pw-err"></div>
      <form id="pw-form">
        <div class="field">
          <label for="pw-cur">Mật khẩu hiện tại</label>
          <input class="input" id="pw-cur" type="password" required autocomplete="current-password" />
        </div>
        <div class="field">
          <label for="pw-new">Mật khẩu mới (tối thiểu 8 ký tự)</label>
          <input class="input" id="pw-new" type="password" minlength="8" required autocomplete="new-password" />
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-primary">Cập nhật mật khẩu</button>
        </div>
      </form>
      `,
      (backdrop, close) => {
        const form = backdrop.querySelector("#pw-form") as HTMLFormElement;
        const errEl = backdrop.querySelector("#pw-err") as HTMLElement;
        form.addEventListener("submit", async (ev) => {
          ev.preventDefault();
          errEl.innerHTML = "";
          try {
            await apiRequest("/api/manager/auth/password", {
              method: "POST",
              body: {
                current_password: (backdrop.querySelector("#pw-cur") as HTMLInputElement).value,
                new_password: (backdrop.querySelector("#pw-new") as HTMLInputElement).value,
              },
            });
            showToast("Đã đổi mật khẩu thành công!", "ok");
            close();
          } catch (err) {
            errEl.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
          }
        });
      },
    );
  });

  await load();
}

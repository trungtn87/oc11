import { apiRequest } from "../api";
import { addDays, escapeHtml, fmtDate, fmtDateTime, fmtQty, fmtVnd, vnToday } from "../format";

interface DashboardData {
  from: string;
  to: string;
  as_of: string;
  sales: { count: number; revenue: number; collected: number; debt_count: number; debt: number };
  outstanding: {
    open_orders: number;
    customer_debt_count: number;
    customer_debt: number;
    supplier_debt_count: number;
    supplier_debt: number;
  };
  purchases: { count: number; total: number; shipping: number; paid: number; debt_count: number; debt: number };
  cash: { income: number; expense: number; net: number };
  profit_summary: {
    revenue: number;
    cost: number | null;
    gross: number | null;
    operating: number;
    unclassified: number;
    profit: number | null;
    missing_lines: number;
    orders_without_lines: number;
  };
  funds: {
    total_balance: number;
    accounts: Array<{
      id: number;
      name: string;
      type: string;
      bank_name: string | null;
      current_balance: number;
      is_active: boolean;
    }>;
  };
  daily: Array<{ day: string; orders: number; revenue: number; income: number; expense: number; purchases: number }>;
  top_dishes: Array<{ dish: string; unit: string; quantity: number; revenue: number }>;
  stock: {
    positive: number;
    zero: number;
    negative: number;
    reorder_count: number;
    estimated_value: number;
    unpriced: number;
    alerts: Array<{ id: number; name: string; quantity: number; unit: string }>;
  };
  sync: {
    latest_seq: number;
    open_conflicts: number;
    devices: Array<{ device_id: string; role: string; name: string; last_seen_at: string | null }>;
  };
  quota?: {
    mode: "NORMAL" | "CONSERVE" | "PROTECT";
    write_pct: number;
    read_pct: number;
  };
  backup?: {
    last_backup_at: string | null;
    stale_hours: number | null;
    is_stale: boolean;
  };
}

let state = {
  preset: "7d" as "1d" | "7d" | "30d" | "custom",
  from: addDays(vnToday(), -6),
  to: vnToday(),
};

function renderBarChart(daily: DashboardData["daily"]): string {
  if (!daily.length) return `<div class="empty-state">Chưa có dữ liệu trong khoảng ngày này.</div>`;
  const maxVal = Math.max(1, ...daily.map((d) => Math.max(d.revenue, d.expense)));
  const w = Math.max(320, daily.length * 42);
  const h = 180;
  const padB = 28;
  const padT = 18;
  const plotH = h - padB - padT;
  const slotW = w / daily.length;
  const barW = Math.min(20, Math.max(6, slotW * 0.36));

  const bars = daily
    .map((d, i) => {
      const cx = i * slotW + slotW / 2;
      const revH = Math.round((d.revenue / maxVal) * plotH);
      const expH = Math.round((d.expense / maxVal) * plotH);
      const label = daily.length <= 14 || i % Math.ceil(daily.length / 8) === 0 ? fmtDate(d.day) : "";
      return `
        <g>
          <title>${escapeHtml(fmtDate(d.day))}: Doanh thu ${escapeHtml(fmtVnd(d.revenue))} | Chi ${escapeHtml(fmtVnd(d.expense))}</title>
          <rect x="${(cx - barW - 1).toFixed(1)}" y="${(padT + plotH - revH).toFixed(1)}" width="${barW.toFixed(1)}" height="${revH}" rx="3" fill="#ea580c" />
          <rect x="${(cx + 1).toFixed(1)}" y="${(padT + plotH - expH).toFixed(1)}" width="${barW.toFixed(1)}" height="${expH}" rx="3" fill="#94a3b8" />
          ${label ? `<text x="${cx.toFixed(1)}" y="${h - 8}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(label)}</text>` : ""}
        </g>
      `;
    })
    .join("");

  return `
    <div class="chart-box">
      <svg class="bar-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Biểu đồ doanh thu và chi phí theo ngày">
        <line x1="0" y1="${padT + plotH}" x2="${w}" y2="${padT + plotH}" stroke="#e2e8f0" />
        ${bars}
      </svg>
    </div>
    <div style="display:flex;gap:14px;font-size:12px;color:#64748b;margin-top:4px;">
      <span><span style="display:inline-block;width:10px;height:10px;background:#ea580c;border-radius:2px;margin-right:4px;"></span>Doanh thu bán hàng</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:#94a3b8;border-radius:2px;margin-right:4px;"></span>Chi dòng tiền</span>
    </div>
  `;
}

export async function renderDashboardPage(
  container: HTMLElement,
  navigate: (route: string) => void,
): Promise<void> {
  container.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Tổng quan kinh doanh</h2>
        <p>Số liệu trực tiếp từ Cloudflare D1 — Quán Ốc 11</p>
      </div>
      <div class="date-pair">
        <input class="input" type="date" id="dash-from" value="${escapeHtml(state.from)}" />
        <span class="muted">→</span>
        <input class="input" type="date" id="dash-to" value="${escapeHtml(state.to)}" />
      </div>
    </div>
    <div class="toolbar">
      <div class="chips">
        <button class="chip ${state.preset === "1d" ? "active" : ""}" data-preset="1d">Hôm nay</button>
        <button class="chip ${state.preset === "7d" ? "active" : ""}" data-preset="7d">7 ngày</button>
        <button class="chip ${state.preset === "30d" ? "active" : ""}" data-preset="30d">30 ngày</button>
      </div>
      <button class="btn btn-sm" id="dash-refresh">Làm mới</button>
    </div>
    <div id="dash-body"><div class="card empty-state">Đang tải số liệu…</div></div>
  `;

  const reload = async () => {
    const body = container.querySelector("#dash-body");
    if (!body) return;
    body.innerHTML = `<div class="card empty-state">Đang tải số liệu…</div>`;
    try {
      const data = await apiRequest<DashboardData>(
        `/api/manager/dashboard?from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`,
      );
      const posDevice = data.sync.devices.find((d) => d.role === "POS_NODE");
      const conflictBanner =
        data.sync.open_conflicts > 0
          ? `<div class="banner banner-danger">
              <span><strong>${data.sync.open_conflicts} xung đột đồng bộ</strong> cần kiểm tra.</span>
              <button class="btn btn-sm" data-go="/sync">Xem xung đột</button>
            </div>`
          : "";

      const quotaPctMax = data.quota ? Math.max(data.quota.write_pct, data.quota.read_pct) : 0;
      const quotaBanner =
        data.quota && quotaPctMax >= 70
          ? `<div class="banner ${quotaPctMax >= 85 ? "banner-danger" : "banner-warn"}">
              <span><strong>Hạn mức D1 Free hôm nay:</strong> ghi ${data.quota.write_pct}% · đọc ${data.quota.read_pct}% (chế độ ${escapeHtml(data.quota.mode)}).</span>
              <button class="btn btn-sm" data-go="/sync">Xem chi tiết</button>
            </div>`
          : "";

      const backupBanner =
        data.backup && data.backup.last_backup_at !== null && data.backup.is_stale
          ? `<div class="banner banner-danger">
              <span><strong>Cảnh báo sao lưu:</strong> bản Google Drive gần nhất đã quá ${data.backup.stale_hours} giờ.</span>
              <button class="btn btn-sm" data-go="/sync">Kiểm tra backup</button>
            </div>`
          : "";

      const profitNoteParts: string[] = [];
      if (data.profit_summary.missing_lines > 0) {
        profitNoteParts.push(`${data.profit_summary.missing_lines} dòng món thiếu giá vốn`);
      }
      if (data.profit_summary.orders_without_lines > 0) {
        profitNoteParts.push(`${data.profit_summary.orders_without_lines} đơn chưa có dòng món`);
      }
      if (data.profit_summary.unclassified > 0) {
        profitNoteParts.push(`chi chưa phân loại ${fmtVnd(data.profit_summary.unclassified)}`);
      }
      const profitBanner = profitNoteParts.length
        ? `<div class="banner banner-warn">
            <span>Lưu ý lợi nhuận: chưa tính trọn do ${escapeHtml(profitNoteParts.join(", "))} (không tự coi dữ liệu thiếu = 0).</span>
          </div>`
        : "";

      body.innerHTML = `
        ${conflictBanner}
        ${quotaBanner}
        ${backupBanner}
        ${profitBanner}
        <div class="kpi-grid">
          <div class="kpi">
            <div class="kpi-label">Doanh thu (đơn PAID)</div>
            <div class="kpi-val">${escapeHtml(fmtVnd(data.sales.revenue))}</div>
            <div class="kpi-sub">${data.sales.count} đơn · Đã thu ${escapeHtml(fmtVnd(data.sales.collected))}</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Dòng tiền thuần</div>
            <div class="kpi-val">${escapeHtml(fmtVnd(data.cash.net))}</div>
            <div class="kpi-sub">Thu ${escapeHtml(fmtVnd(data.cash.income))} · Chi ${escapeHtml(fmtVnd(data.cash.expense))}</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Lợi nhuận ròng kỳ</div>
            <div class="kpi-val">${escapeHtml(fmtVnd(data.profit_summary.profit))}</div>
            <div class="kpi-sub">Giá vốn: ${escapeHtml(fmtVnd(data.profit_summary.cost))} · VH: ${escapeHtml(fmtVnd(data.profit_summary.operating))}</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Tổng số dư các quỹ</div>
            <div class="kpi-val">${escapeHtml(fmtVnd(data.funds.total_balance))}</div>
            <div class="kpi-sub">${data.funds.accounts.length} quỹ đang quản lý</div>
          </div>
        </div>

        <div class="kpi-grid">
          <div class="kpi">
            <div class="kpi-label">Công nợ phải trả NCC</div>
            <div class="kpi-val" style="color:${data.outstanding.supplier_debt > 0 ? "#b91c1c" : "inherit"}">${escapeHtml(fmtVnd(data.outstanding.supplier_debt))}</div>
            <div class="kpi-sub">${data.outstanding.supplier_debt_count} phiếu chưa trả (gồm cắt lẻ)</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Khách nợ (chưa thu)</div>
            <div class="kpi-val">${escapeHtml(fmtVnd(data.outstanding.customer_debt))}</div>
            <div class="kpi-sub">${data.outstanding.customer_debt_count} đơn nợ · ${data.outstanding.open_orders} đơn đang mở</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Tiền nhập hàng kỳ</div>
            <div class="kpi-val">${escapeHtml(fmtVnd(data.purchases.total))}</div>
            <div class="kpi-sub">${data.purchases.count} phiếu · Phí ship ${escapeHtml(fmtVnd(data.purchases.shipping))}</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Kho & Cảnh báo</div>
            <div class="kpi-val" style="color:${data.stock.negative > 0 ? "#b91c1c" : "inherit"}">${data.stock.negative} âm · ${data.stock.zero} hết</div>
            <div class="kpi-sub">${data.stock.positive} còn hàng · ${data.stock.reorder_count} chạm định mức</div>
          </div>
        </div>

        <div class="two-col">
          <div class="card">
            <h3 class="card-title">
              <span>Doanh thu & Chi theo ngày</span>
              <button class="btn btn-sm" data-go="/orders">Xem đơn</button>
            </h3>
            ${renderBarChart(data.daily)}
          </div>
          <div class="card">
            <h3 class="card-title">
              <span>Số dư các quỹ</span>
              <span class="badge badge-muted">Sync #${data.sync.latest_seq}</span>
            </h3>
            <div class="row-list">
              ${data.funds.accounts
                .map(
                  (a) => `
                <div class="row-item">
                  <div>
                    <strong>${escapeHtml(a.name)}</strong>
                    <div class="muted" style="font-size:12px;">${a.type === "BANK" ? escapeHtml(a.bank_name || "Ngân hàng") : "Tiền mặt"}</div>
                  </div>
                  <strong class="num">${escapeHtml(fmtVnd(a.current_balance))}</strong>
                </div>`,
                )
                .join("")}
            </div>
            <div style="margin-top:12px;padding-top:10px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <span>POS gần nhất: ${escapeHtml(posDevice?.last_seen_at ? fmtDateTime(posDevice.last_seen_at) : "Chưa kết nối")}</span>
              <button class="btn btn-sm" data-go="/sync">Đồng bộ</button>
            </div>
          </div>
        </div>

        <div class="two-col">
          <div class="card">
            <h3 class="card-title">
              <span>Món bán chạy trong kỳ</span>
              <button class="btn btn-sm" data-go="/menu">Sửa giá</button>
            </h3>
            ${
              data.top_dishes.length
                ? `<div class="table-wrap"><table class="tbl">
                    <thead><tr><th>Món</th><th class="r">SL</th><th class="r">Doanh thu</th></tr></thead>
                    <tbody>
                      ${data.top_dishes
                        .slice(0, 8)
                        .map(
                          (d) => `<tr>
                            <td>${escapeHtml(d.dish)}</td>
                            <td class="r num">${escapeHtml(fmtQty(d.quantity))} ${escapeHtml(d.unit)}</td>
                            <td class="r num"><strong>${escapeHtml(fmtVnd(d.revenue))}</strong></td>
                          </tr>`,
                        )
                        .join("")}
                    </tbody>
                  </table></div>`
                : `<div class="empty-state">Chưa có món bán trong kỳ.</div>`
            }
          </div>

          <div class="card">
            <h3 class="card-title">
              <span>Cảnh báo tồn âm / hết hàng</span>
              <button class="btn btn-sm" data-go="/inventory">Xem kho</button>
            </h3>
            ${
              data.stock.alerts.length
                ? `<div class="row-list">
                    ${data.stock.alerts
                      .slice(0, 10)
                      .map(
                        (a) => `<div class="row-item">
                          <span>${escapeHtml(a.name)}</span>
                          <span class="badge ${a.quantity < 0 ? "badge-danger" : "badge-warn"} num">${escapeHtml(fmtQty(a.quantity))} ${escapeHtml(a.unit)}</span>
                        </div>`,
                      )
                      .join("")}
                  </div>`
                : `<div class="empty-state">Không có mặt hàng tồn âm hoặc hết hàng.</div>`
            }
          </div>
        </div>
      `;

      body.querySelectorAll("[data-go]").forEach((el) => {
        el.addEventListener("click", () => navigate((el as HTMLElement).dataset.go || "/"));
      });
    } catch (err) {
      body.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  container.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = (btn as HTMLElement).dataset.preset as "1d" | "7d" | "30d";
      const today = vnToday();
      state.preset = preset;
      state.to = today;
      state.from = preset === "1d" ? today : preset === "7d" ? addDays(today, -6) : addDays(today, -29);
      void renderDashboardPage(container, navigate);
    });
  });

  const fromInput = container.querySelector("#dash-from") as HTMLInputElement;
  const toInput = container.querySelector("#dash-to") as HTMLInputElement;
  const applyCustom = () => {
    if (fromInput.value && toInput.value) {
      state.preset = "custom";
      state.from = fromInput.value;
      state.to = toInput.value;
      void reload();
    }
  };
  fromInput.addEventListener("change", applyCustom);
  toInput.addEventListener("change", applyCustom);
  container.querySelector("#dash-refresh")?.addEventListener("click", () => void reload());

  await reload();
}

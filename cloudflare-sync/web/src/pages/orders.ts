import { apiRequest, openModal } from "../api";
import { addDays, escapeHtml, fmtDateTime, fmtQty, fmtVnd, vnToday } from "../format";

interface OrdersResponse {
  from: string;
  to: string;
  orders: Array<{
    id: number;
    order_code: string;
    order_time: string;
    status: string;
    settlement_status: string;
    total_amount: number;
    collected: number;
    debt: number;
    customer_name: string;
    table_name: string;
    fund_name: string | null;
  }>;
}

let statusFilter = "ALL";
let from = addDays(vnToday(), -6);
let to = vnToday();

async function openOrderDetail(id: number): Promise<void> {
  const data = await apiRequest<{
    order: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
  }>(`/api/manager/orders/${id}`);
  const o = data.order;
  openModal(`
    <div class="modal-head">
      <h3>Đơn ${escapeHtml(o.order_code)}</h3>
      <button class="btn btn-sm" data-modal-close>Đóng</button>
    </div>
    <div style="font-size:13px;margin-bottom:12px;display:grid;gap:4px;">
      <div><strong>Bàn / Hình thức:</strong> ${escapeHtml(o.table_name)} · ${escapeHtml(o.customer_name)}</div>
      <div><strong>Giờ tạo:</strong> ${escapeHtml(fmtDateTime(String(o.order_time ?? "")))}</div>
      <div><strong>Quỹ:</strong> ${escapeHtml(o.fund_name ?? "Chưa chọn")}</div>
      ${o.note ? `<div><strong>Ghi chú:</strong> ${escapeHtml(o.note)}</div>` : ""}
    </div>
    <div class="table-wrap">
      <table class="tbl">
        <thead><tr><th>Món</th><th class="r">SL</th><th class="r">Đơn giá</th><th class="r">Thành tiền</th></tr></thead>
        <tbody>
          ${data.items
            .map(
              (l) => `<tr>
                <td>${escapeHtml(l.item_name_snapshot)}${l.option_name_snapshot ? ` <span class="muted">· ${escapeHtml(l.option_name_snapshot)}</span>` : ""}</td>
                <td class="r num">${escapeHtml(fmtQty(Number(l.quantity)))} ${escapeHtml(l.unit_name_snapshot)}</td>
                <td class="r num">${escapeHtml(fmtVnd(Number(l.unit_price)))}</td>
                <td class="r num"><strong>${escapeHtml(fmtVnd(Number(l.line_total)))}</strong></td>
              </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>
    <div style="margin-top:12px;padding-top:10px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;font-size:15px;">
      <span>Tổng tiền đơn</span>
      <strong class="num">${escapeHtml(fmtVnd(Number(o.total_amount ?? 0)))}</strong>
    </div>
  `);
}

export async function renderOrdersPage(container: HTMLElement): Promise<void> {
  container.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Đơn bán hàng</h2>
        <p>Tra cứu đơn bán từ POS theo khoảng ngày</p>
      </div>
      <div class="date-pair">
        <input class="input" type="date" id="ord-from" value="${escapeHtml(from)}" />
        <span class="muted">→</span>
        <input class="input" type="date" id="ord-to" value="${escapeHtml(to)}" />
      </div>
    </div>
    <div class="toolbar">
      <div class="chips">
        <button class="chip ${statusFilter === "ALL" ? "active" : ""}" data-st="ALL">Tất cả</button>
        <button class="chip ${statusFilter === "PAID" ? "active" : ""}" data-st="PAID">Đã chốt (PAID)</button>
        <button class="chip ${statusFilter === "OPEN" ? "active" : ""}" data-st="OPEN">Đang mở</button>
        <button class="chip ${statusFilter === "DEBT" ? "active" : ""}" data-st="DEBT">Khách nợ</button>
      </div>
      <button class="btn btn-sm" id="ord-refresh">Làm mới</button>
    </div>
    <div id="ord-body"><div class="card empty-state">Đang tải đơn hàng…</div></div>
  `;

  const load = async () => {
    const body = container.querySelector("#ord-body") as HTMLElement;
    body.innerHTML = `<div class="card empty-state">Đang tải đơn hàng…</div>`;
    try {
      const data = await apiRequest<OrdersResponse>(
        `/api/manager/orders?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&status=${encodeURIComponent(statusFilter)}`,
      );
      if (!data.orders.length) {
        body.innerHTML = `<div class="card empty-state">Chưa có đơn hàng nào trong khoảng ngày này.</div>`;
        return;
      }
      body.innerHTML = `
        <div class="card">
          <div class="table-wrap">
            <table class="tbl">
              <thead>
                <tr>
                  <th>Mã đơn</th>
                  <th>Bàn / Khách</th>
                  <th>Thời gian</th>
                  <th class="r">Tổng</th>
                  <th>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                ${data.orders
                  .map((o) => {
                    const badge =
                      o.status === "OPEN"
                        ? `<span class="badge badge-info">Đang mở</span>`
                        : o.status === "VOID"
                          ? `<span class="badge badge-muted">Đã hủy</span>`
                          : o.settlement_status === "DEBT"
                            ? `<span class="badge badge-danger">Nợ ${escapeHtml(fmtVnd(o.debt))}</span>`
                            : `<span class="badge badge-ok">Đã thu</span>`;
                    return `<tr class="clickable" data-oid="${o.id}">
                      <td><strong>${escapeHtml(o.order_code)}</strong></td>
                      <td>${escapeHtml(o.table_name)}<div class="muted" style="font-size:12px;">${escapeHtml(o.customer_name)}</div></td>
                      <td class="muted">${escapeHtml(fmtDateTime(o.order_time))}</td>
                      <td class="r num"><strong>${escapeHtml(fmtVnd(o.total_amount))}</strong></td>
                      <td>${badge}</td>
                    </tr>`;
                  })
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
      body.querySelectorAll("[data-oid]").forEach((tr) => {
        tr.addEventListener("click", () => void openOrderDetail(Number((tr as HTMLElement).dataset.oid)));
      });
    } catch (err) {
      body.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  container.querySelectorAll("[data-st]").forEach((btn) => {
    btn.addEventListener("click", () => {
      statusFilter = (btn as HTMLElement).dataset.st || "ALL";
      void renderOrdersPage(container);
    });
  });
  const fromEl = container.querySelector("#ord-from") as HTMLInputElement;
  const toEl = container.querySelector("#ord-to") as HTMLInputElement;
  fromEl.addEventListener("change", () => {
    from = fromEl.value;
    void load();
  });
  toEl.addEventListener("change", () => {
    to = toEl.value;
    void load();
  });
  container.querySelector("#ord-refresh")?.addEventListener("click", () => void load());
  await load();
}

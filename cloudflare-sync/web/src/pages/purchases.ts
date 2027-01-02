import { apiRequest, openModal } from "../api";
import { addDays, escapeHtml, fmtDateTime, fmtQty, fmtVnd, vnToday } from "../format";

interface PurchasesResponse {
  from: string;
  to: string;
  receipts: Array<{
    id: number;
    receipt_code: string;
    source: "ANDROID" | "POS";
    receipt_time: string;
    supplier_name: string;
    description: string | null;
    goods_total: number;
    goods_rounding_amount: number;
    shipping_fee: number;
    total_amount: number;
    paid: number;
    due: number;
    payment_status: string;
  }>;
  supplier_debts: Array<{
    supplier_id: number;
    supplier_name: string;
    debt_receipts: number;
    debt_amount: number;
  }>;
}

let tab: "receipts" | "debts" = "receipts";
let statusFilter = "ALL";
let from = addDays(vnToday(), -29);
let to = vnToday();

async function openReceiptDetail(id: number): Promise<void> {
  const data = await apiRequest<{
    receipt: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
  }>(`/api/manager/purchases/${id}`);
  const r = data.receipt;
  const rounding = Number(r.goods_rounding_amount ?? 0);
  const due =
    String(r.payment_status) === "DEBT"
      ? Number(r.total_amount ?? 0) + rounding - Number(r.paid ?? 0)
      : 0;

  openModal(`
    <div class="modal-head">
      <h3>Phiếu nhập ${escapeHtml(r.receipt_code)}</h3>
      <button class="btn btn-sm" data-modal-close>Đóng</button>
    </div>
    <div style="font-size:13px;margin-bottom:12px;display:grid;gap:4px;">
      <div><strong>Nhà cung cấp:</strong> ${escapeHtml(r.supplier_name)}</div>
      <div><strong>Thời gian:</strong> ${escapeHtml(fmtDateTime(String(r.receipt_time ?? "")))}</div>
      ${r.description ? `<div><strong>Ghi chú:</strong> ${escapeHtml(r.description)}</div>` : ""}
    </div>
    <div class="table-wrap">
      <table class="tbl">
        <thead><tr><th>Mặt hàng</th><th class="r">SL</th><th class="r">Đơn giá</th><th class="r">Thành tiền</th></tr></thead>
        <tbody>
          ${data.items
            .map(
              (l) => `<tr>
                <td>${escapeHtml(l.item_name)}</td>
                <td class="r num">${escapeHtml(fmtQty(Number(l.quantity)))} ${escapeHtml(l.unit_name)}</td>
                <td class="r num">${escapeHtml(fmtVnd(Number(l.unit_price)))}</td>
                <td class="r num"><strong>${escapeHtml(fmtVnd(Number(l.line_total)))}</strong></td>
              </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>
    <div style="margin-top:12px;padding-top:10px;border-top:1px solid #e2e8f0;display:grid;gap:4px;font-size:13px;">
      <div style="display:flex;justify-content:space-between;"><span>Tiền hàng</span><strong class="num">${escapeHtml(fmtVnd(Number(r.goods_total ?? 0)))}</strong></div>
      <div style="display:flex;justify-content:space-between;"><span>Phí vận chuyển</span><strong class="num">${escapeHtml(fmtVnd(Number(r.shipping_fee ?? 0)))}</strong></div>
      ${rounding !== 0 ? `<div style="display:flex;justify-content:space-between;"><span>Cắt lẻ tiền hàng</span><strong class="num">${escapeHtml(fmtVnd(rounding))}</strong></div>` : ""}
      <div style="display:flex;justify-content:space-between;font-size:15px;"><span>Tổng phiếu</span><strong class="num">${escapeHtml(fmtVnd(Number(r.total_amount ?? 0)))}</strong></div>
      <div style="display:flex;justify-content:space-between;"><span>Đã trả</span><span class="num">${escapeHtml(fmtVnd(Number(r.paid ?? 0)))}</span></div>
      ${due > 0 ? `<div style="display:flex;justify-content:space-between;color:#b91c1c;"><span>Còn nợ</span><strong class="num">${escapeHtml(fmtVnd(due))}</strong></div>` : ""}
    </div>
  `);
}

export async function renderPurchasesPage(container: HTMLElement): Promise<void> {
  container.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Phiếu nhập & Công nợ NCC</h2>
        <p>Gồm cả phiếu nhập từ POS và Android online (<code>NK-MB-...</code>)</p>
      </div>
      <div class="date-pair">
        <input class="input" type="date" id="pur-from" value="${escapeHtml(from)}" />
        <span class="muted">→</span>
        <input class="input" type="date" id="pur-to" value="${escapeHtml(to)}" />
      </div>
    </div>
    <div class="toolbar">
      <div class="chips">
        <button class="chip ${tab === "receipts" ? "active" : ""}" data-tab="receipts">Danh sách phiếu</button>
        <button class="chip ${tab === "debts" ? "active" : ""}" data-tab="debts">Công nợ NCC</button>
      </div>
      ${
        tab === "receipts"
          ? `<div class="chips">
              <button class="chip ${statusFilter === "ALL" ? "active" : ""}" data-st="ALL">Tất cả</button>
              <button class="chip ${statusFilter === "DEBT" ? "active" : ""}" data-st="DEBT">Còn nợ</button>
              <button class="chip ${statusFilter === "PAID" ? "active" : ""}" data-st="PAID">Đã trả</button>
            </div>`
          : ""
      }
      <button class="btn btn-sm" id="pur-refresh">Làm mới</button>
    </div>
    <div id="pur-body"><div class="card empty-state">Đang tải dữ liệu…</div></div>
  `;

  const load = async () => {
    const body = container.querySelector("#pur-body") as HTMLElement;
    body.innerHTML = `<div class="card empty-state">Đang tải dữ liệu…</div>`;
    try {
      const data = await apiRequest<PurchasesResponse>(
        `/api/manager/purchases?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&status=${encodeURIComponent(statusFilter)}`,
      );

      if (tab === "debts") {
        const totalDebt = data.supplier_debts.reduce((s, d) => s + d.debt_amount, 0);
        body.innerHTML = `
          <div class="banner ${totalDebt > 0 ? "banner-danger" : "banner-ok"}">
            <span>Tổng công nợ phải trả NCC (tính theo <code>total_amount + goods_rounding_amount - đã trả</code>):</span>
            <strong class="num">${escapeHtml(fmtVnd(totalDebt))}</strong>
          </div>
          <div class="card">
            ${
              data.supplier_debts.length
                ? `<div class="table-wrap"><table class="tbl">
                    <thead><tr><th>Nhà cung cấp</th><th class="r">Số phiếu nợ</th><th class="r">Còn nợ</th></tr></thead>
                    <tbody>
                      ${data.supplier_debts
                        .map(
                          (d) => `<tr>
                            <td><strong>${escapeHtml(d.supplier_name)}</strong></td>
                            <td class="r num">${d.debt_receipts}</td>
                            <td class="r num" style="color:#b91c1c;"><strong>${escapeHtml(fmtVnd(d.debt_amount))}</strong></td>
                          </tr>`,
                        )
                        .join("")}
                    </tbody>
                  </table></div>`
                : `<div class="empty-state">Hiện không còn công nợ nhà cung cấp.</div>`
            }
          </div>
        `;
        return;
      }

      if (!data.receipts.length) {
        body.innerHTML = `<div class="card empty-state">Không có phiếu nhập nào trong khoảng ngày này.</div>`;
        return;
      }

      body.innerHTML = `
        <div class="card">
          <div class="table-wrap">
            <table class="tbl">
              <thead>
                <tr>
                  <th>Mã phiếu</th>
                  <th>Nguồn</th>
                  <th>NCC</th>
                  <th>Thời gian</th>
                  <th class="r">Tổng</th>
                  <th class="r">Còn nợ</th>
                </tr>
              </thead>
              <tbody>
                ${data.receipts
                  .map(
                    (r) => `<tr class="clickable" data-rid="${r.id}">
                      <td><strong>${escapeHtml(r.receipt_code)}</strong></td>
                      <td><span class="badge ${r.source === "ANDROID" ? "badge-info" : "badge-muted"}">${r.source === "ANDROID" ? "Android" : "POS"}</span></td>
                      <td>${escapeHtml(r.supplier_name)}</td>
                      <td class="muted">${escapeHtml(fmtDateTime(r.receipt_time))}</td>
                      <td class="r num">${escapeHtml(fmtVnd(r.total_amount))}</td>
                      <td class="r num">${r.due > 0 ? `<strong style="color:#b91c1c;">${escapeHtml(fmtVnd(r.due))}</strong>` : `<span class="badge badge-ok">Đã trả</span>`}</td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;

      body.querySelectorAll("[data-rid]").forEach((tr) => {
        tr.addEventListener("click", () => {
          void openReceiptDetail(Number((tr as HTMLElement).dataset.rid));
        });
      });
    } catch (err) {
      body.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  container.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      tab = (btn as HTMLElement).dataset.tab as "receipts" | "debts";
      void renderPurchasesPage(container);
    });
  });
  container.querySelectorAll("[data-st]").forEach((btn) => {
    btn.addEventListener("click", () => {
      statusFilter = (btn as HTMLElement).dataset.st || "ALL";
      void renderPurchasesPage(container);
    });
  });
  const fromEl = container.querySelector("#pur-from") as HTMLInputElement;
  const toEl = container.querySelector("#pur-to") as HTMLInputElement;
  fromEl.addEventListener("change", () => {
    from = fromEl.value;
    void load();
  });
  toEl.addEventListener("change", () => {
    to = toEl.value;
    void load();
  });
  container.querySelector("#pur-refresh")?.addEventListener("click", () => void load());

  await load();
}

import { useEffect, useMemo, useRef, useState } from "react";
import { Checkbox, InputNumber, message } from "antd";
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CheckOutlined,
  InfoCircleOutlined,
  SafetyCertificateOutlined,
  ScissorOutlined,
  SearchOutlined,
  TeamOutlined
} from "@ant-design/icons";
import { getSaleOrder, splitSaleOrder } from "./api";
import type { PosKitchenStatus, TableSplitInput, TableSplitResult } from "./api";
import type { RestaurantArea, RestaurantTable, SaleOrder, SaleOrderItem } from "./types";
import "./PosTableSplit.css";

type Props = {
  sourceOrder: SaleOrder;
  kitchenStatus: PosKitchenStatus;
  areas: RestaurantArea[];
  tables: RestaurantTable[];
  initialAreaId: number | null;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  refresh: () => Promise<void>;
  onCancel: () => void;
  onSuccess: (result: TableSplitResult) => void;
};

const QTY_EPS = 1e-6;
const money = (value: number) => `${new Intl.NumberFormat("vi-VN").format(Math.round(value))} đ`;
const normalize = (s: string) =>
  s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f\s]/g, "").replace(/đ/g, "d");
const roundQty = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
const fmtQty = (value: number) =>
  Number.isInteger(roundQty(value))
    ? String(roundQty(value))
    : roundQty(value).toLocaleString("vi-VN", { maximumFractionDigits: 6 });

// Plain HTTP over LAN may not expose crypto.randomUUID.
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sentIdentity(
  id: number | null | undefined,
  optionId: number | null | undefined,
  name: string,
  option: string | null
) {
  return JSON.stringify(id == null ? [name.trim(), (option ?? "").trim()] : [id, optionId ?? null]);
}

function lineMoney(quantity: number, unitPrice: number) {
  return Math.round(quantity * unitPrice);
}

export default function PosTableSplit({
  sourceOrder,
  kitchenStatus,
  areas,
  tables,
  initialAreaId,
  busy,
  setBusy,
  refresh,
  onCancel,
  onSuccess
}: Props) {
  const [selectedQty, setSelectedQty] = useState<Record<number, number>>({});
  const [targetAreaId, setTargetAreaId] = useState<number | null>(
    sourceOrder.area_id ?? initialAreaId ?? areas[0]?.id ?? null
  );
  const [targetSearch, setTargetSearch] = useState("");
  const [targetTableId, setTargetTableId] = useState<number | null>(null);
  const [guestCount, setGuestCount] = useState<number>(0);
  const [messageApi, contextHolder] = message.useMessage();
  const sending = useRef(false);

  useEffect(() => {
    setSelectedQty({});
    setTargetTableId(null);
    setTargetSearch("");
    setGuestCount(0);
    setTargetAreaId(sourceOrder.area_id ?? initialAreaId ?? areas[0]?.id ?? null);
  }, [sourceOrder.id]);

  // Match backend kitchen allocation order: exact menu/option ID first, then legacy name-only.
  const sentByLineId = useMemo(() => {
    const pool = new Map<string, number>();
    for (const entry of kitchenStatus.sent_items) {
      const key = sentIdentity(entry.menu_item_id, entry.menu_item_option_id, entry.name, entry.option);
      pool.set(key, (pool.get(key) ?? 0) + entry.quantity);
    }
    const result = new Map<number, number>();
    for (const line of sourceOrder.items) {
      let remaining = line.quantity;
      let sent = 0;
      const keys = [
        sentIdentity(line.menu_item_id, line.menu_item_option_id, line.item_name_snapshot, line.option_name_snapshot),
        sentIdentity(null, null, line.item_name_snapshot, line.option_name_snapshot)
      ];
      for (const key of keys) {
        const available = Math.max(0, pool.get(key) ?? 0);
        const used = Math.min(remaining, available);
        pool.set(key, available - used);
        remaining -= used;
        sent += used;
      }
      result.set(line.id, roundQty(sent));
    }
    return result;
  }, [sourceOrder.items, kitchenStatus.sent_items]);

  const orderSurchargeTotal = useMemo(
    () => sourceOrder.surcharges.reduce((sum, extra) => sum + extra.amount, 0),
    [sourceOrder.surcharges]
  );

  const summary = useMemo(() => {
    let selectedLineCount = 0;
    let selectedTotalQty = 0;
    let newTotal = 0;
    let remainingLineCount = 0;
    let remainingGross = orderSurchargeTotal;
    const movedPreview: Array<{ line: SaleOrderItem; qty: number; amount: number; surchargesMoved: boolean }> = [];

    for (const line of sourceOrder.items) {
      const raw = selectedQty[line.id] ?? 0;
      const qty = Math.min(line.quantity, Math.max(0, roundQty(raw)));
      const isFull = qty > QTY_EPS && Math.abs(line.quantity - qty) <= QTY_EPS;
      const rem = isFull ? 0 : roundQty(line.quantity - qty);
      const lineExtras = line.surcharges.reduce((sum, extra) => sum + extra.amount, 0);

      if (qty > QTY_EPS) {
        selectedLineCount += 1;
        selectedTotalQty = roundQty(selectedTotalQty + qty);
        const movedAmt = lineMoney(qty, line.unit_price) + (isFull ? lineExtras : 0);
        newTotal += movedAmt;
        movedPreview.push({ line, qty, amount: movedAmt, surchargesMoved: isFull && lineExtras > 0 });
      }
      if (rem > QTY_EPS) {
        remainingLineCount += 1;
        remainingGross += lineMoney(rem, line.unit_price) + lineExtras;
      }
    }

    const discount = sourceOrder.discount_amount ?? 0;
    const remainingTotal = Math.max(0, remainingGross - discount);
    const discountTooHigh = remainingLineCount > 0 && discount > remainingGross;
    const allSelected = sourceOrder.items.length > 0 && remainingLineCount === 0;

    return {
      selectedLineCount,
      selectedTotalQty,
      newTotal,
      remainingLineCount,
      remainingGross,
      remainingTotal,
      discount,
      discountTooHigh,
      allSelected,
      movedPreview
    };
  }, [sourceOrder.items, sourceOrder.discount_amount, selectedQty, orderSurchargeTotal]);

  const available = (t: RestaurantTable) => !t.open_order_id && t.id !== sourceOrder.table_id;
  const areaTables = useMemo(
    () =>
      tables
        .filter((t) => t.area_id === targetAreaId)
        .sort((a, b) => a.display_order - b.display_order || a.id - b.id),
    [tables, targetAreaId]
  );
  const freeInArea = useMemo(() => areaTables.filter(available), [areaTables, sourceOrder.table_id]);
  const term = normalize(targetSearch);
  const visibleFreeTables = useMemo(
    () =>
      term
        ? freeInArea.filter((t) => {
            const name = normalize(t.name);
            return name.includes(term) || name.replace(/^ban0+/, "ban").includes(term);
          })
        : freeInArea,
    [freeInArea, term]
  );
  const targetTable = visibleFreeTables.find((t) => t.id === targetTableId) ?? null;

  function setLineQty(line: SaleOrderItem, next: number) {
    if (!Number.isFinite(next)) return;
    const clamped = Math.min(line.quantity, Math.max(0, roundQty(next)));
    setSelectedQty((prev) => {
      if (clamped <= QTY_EPS) {
        if (!(line.id in prev)) return prev;
        const copy = { ...prev };
        delete copy[line.id];
        return copy;
      }
      return { ...prev, [line.id]: clamped };
    });
  }

  function toggleLine(line: SaleOrderItem, checked: boolean) {
    if (checked) {
      setLineQty(line, line.quantity >= 1 ? 1 : line.quantity);
    } else {
      setLineQty(line, 0);
    }
  }

  const canConfirm =
    !busy &&
    summary.selectedLineCount > 0 &&
    !summary.allSelected &&
    !summary.discountTooHigh &&
    targetTable !== null;

  async function confirmSplit() {
    if (!canConfirm || !targetTable || !sourceOrder.table_id || sending.current) return;
    const itemsPayload = sourceOrder.items
      .map((line) => ({
        sales_order_item_id: line.id,
        quantity: roundQty(selectedQty[line.id] ?? 0)
      }))
      .filter((entry) => entry.quantity > QTY_EPS);

    const payload: TableSplitInput = {
      request_id: requestId(),
      expected_version: sourceOrder.version,
      from_table_id: sourceOrder.table_id,
      to_table_id: targetTable.id,
      guest_count: Math.max(0, Math.round(guestCount || 0)),
      items: itemsPayload
    };

    sending.current = true;
    setBusy(true);
    try {
      const result = await splitSaleOrder(sourceOrder.id, payload).catch((error) => {
        // Reuse the same request_id if the response dropped after commit.
        if (error instanceof TypeError || error instanceof SyntaxError) {
          return splitSaleOrder(sourceOrder.id, payload);
        }
        throw error;
      });
      onSuccess(result);
    } catch (error) {
      messageApi.error(
        error instanceof Error && !(error instanceof TypeError)
          ? error.message
          : "Chưa xác nhận được kết quả tách bàn. Hãy làm mới sơ đồ trước khi thử lại."
      );
      try {
        const [latest] = await Promise.all([getSaleOrder(sourceOrder.id), refresh()]);
        if (latest.status !== "OPEN" || latest.table_id !== payload.from_table_id || latest.version !== payload.expected_version) {
          onCancel();
        }
      } catch {
        onCancel();
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="pos-split">
      {contextHolder}
      <main className="pos-split-main">
        <div className="pos-split-head">
          <div className="pos-split-head-left">
            <button
              type="button"
              className="pos-split-back"
              aria-label="Quay lại sơ đồ"
              disabled={busy}
              onClick={onCancel}
            >
              <ArrowLeftOutlined aria-hidden="true" />
            </button>
            <h1>Tách bàn</h1>
            <span className="pos-split-code">{sourceOrder.order_code}</span>
            <span className="pos-split-safety">
              <SafetyCertificateOutlined aria-hidden="true" />
              Không gửi lại bếp · Không in phiếu giảm
            </span>
          </div>
          <div className="pos-split-breadcrumb" aria-hidden="true">
            Sơ đồ bàn &rsaquo; {sourceOrder.table_name} &rsaquo; <b>Tách bàn</b>
          </div>
        </div>

        <div className="pos-split-layout">
          <section className="pos-split-panel" aria-label="Chọn món cần tách">
            <div className="pos-split-panel-head">
              <h2>
                1. Chọn món cần tách · {sourceOrder.area_name} / {sourceOrder.table_name}
              </h2>
              <div className="pos-split-head-tools">
                <span className="pos-split-selected-pill">
                  Đã chọn: {summary.selectedLineCount} món (SL {fmtQty(summary.selectedTotalQty)}) ·{" "}
                  {money(summary.newTotal)}
                </span>
                <button
                  type="button"
                  className="pos-split-clear"
                  disabled={busy || summary.selectedLineCount === 0}
                  onClick={() => setSelectedQty({})}
                >
                  Bỏ chọn
                </button>
              </div>
            </div>

            <div className="pos-split-items">
              {sourceOrder.items.map((line) => {
                const chosen = roundQty(selectedQty[line.id] ?? 0);
                const isSelected = chosen > QTY_EPS;
                const isFull = isSelected && Math.abs(line.quantity - chosen) <= QTY_EPS;
                const sentQty = sentByLineId.get(line.id) ?? 0;
                const isFullySent = sentQty + QTY_EPS >= line.quantity;
                const isPartiallySent = sentQty > QTY_EPS && !isFullySent;
                const lineExtras = line.surcharges.reduce((sum, extra) => sum + extra.amount, 0);
                const displaySubtotal = isSelected
                  ? lineMoney(chosen, line.unit_price) + (isFull ? lineExtras : 0)
                  : 0;
                const step = Number.isInteger(line.quantity) ? 1 : 0.5;

                return (
                  <div
                    key={line.id}
                    className={`pos-split-row${isSelected ? " selected" : ""}`}
                  >
                    <Checkbox
                      checked={isSelected}
                      disabled={busy}
                      aria-label={`Chọn ${line.item_name_snapshot}`}
                      onChange={(event) => toggleLine(line, event.target.checked)}
                    />
                    <div className="pos-split-item-info">
                      <div className="pos-split-item-title">
                        <strong>{line.item_name_snapshot}</strong>
                        {line.option_name_snapshot && (
                          <span className="pos-split-option">{line.option_name_snapshot}</span>
                        )}
                        <span className="pos-split-unit-price">· {money(line.unit_price)}</span>
                      </div>
                      <div className="pos-split-item-meta">
                        <span
                          className={`pos-split-kitchen-pill ${
                            isFullySent || isPartiallySent ? "sent" : "unsent"
                          }`}
                        >
                          {isFullySent
                            ? `Đã gửi bếp (${fmtQty(sentQty)}/${fmtQty(line.quantity)})`
                            : isPartiallySent
                              ? `Đã gửi một phần (${fmtQty(sentQty)}/${fmtQty(line.quantity)})`
                              : `Chưa gửi bếp (0/${fmtQty(line.quantity)})`}
                        </span>
                        {line.note && <small className="pos-split-note">{line.note}</small>}
                        {line.surcharges.map((extra) => (
                          <small key={extra.id} className="pos-split-extra">
                            + {extra.name}: {money(extra.amount)}
                          </small>
                        ))}
                        {isSelected && !isFull && lineExtras > 0 && (
                          <small className="pos-split-partial-warn">
                            Phụ thu giữ ở bàn gốc khi tách một phần
                          </small>
                        )}
                      </div>
                    </div>

                    <div className="pos-split-stepper">
                      <button
                        type="button"
                        aria-label={`Giảm số lượng tách ${line.item_name_snapshot}`}
                        disabled={busy || chosen <= QTY_EPS}
                        onClick={() => setLineQty(line, chosen - step)}
                      >
                        −
                      </button>
                      <div className="pos-split-qty-value">
                        <InputNumber<number>
                          min={0}
                          max={line.quantity}
                          step={step}
                          controls={false}
                          disabled={busy}
                          aria-label={`Số lượng tách ${line.item_name_snapshot}`}
                          value={chosen}
                          onChange={(value) => setLineQty(line, Number(value ?? 0))}
                        />
                        <span>/ {fmtQty(line.quantity)}</span>
                      </div>
                      <button
                        type="button"
                        aria-label={`Tăng số lượng tách ${line.item_name_snapshot}`}
                        disabled={busy || chosen + QTY_EPS >= line.quantity}
                        onClick={() => setLineQty(line, chosen + step)}
                      >
                        +
                      </button>
                      {line.quantity > 1 && (
                        <button
                          type="button"
                          className="pos-split-all-btn"
                          disabled={busy || isFull}
                          onClick={() => setLineQty(line, line.quantity)}
                        >
                          Hết
                        </button>
                      )}
                    </div>

                    <strong className="pos-split-row-total">
                      {isSelected ? money(displaySubtotal) : "—"}
                    </strong>
                  </div>
                );
              })}
            </div>

            <div className="pos-split-panel-foot">
              <span>
                Bàn gốc còn lại: <b>{summary.remainingLineCount} món</b> ·{" "}
                <b>{money(summary.remainingTotal)}</b>
                {summary.discount > 0 && ` (đã trừ giảm giá ${money(summary.discount)})`}
              </span>
              {summary.allSelected && (
                <span className="pos-split-inline-warning" role="alert">
                  Bàn gốc phải còn ít nhất 1 món — hãy dùng <b>Chuyển bàn</b> để chuyển toàn bộ đơn.
                </span>
              )}
              {summary.discountTooHigh && (
                <span className="pos-split-inline-warning" role="alert">
                  Giảm giá ({money(summary.discount)}) lớn hơn phần còn lại ({money(summary.remainingGross)}). Hãy điều chỉnh giảm giá trước khi tách.
                </span>
              )}
            </div>
          </section>

          <aside className="pos-split-panel pos-split-right" aria-label="Chọn bàn trống và xác nhận">
            <h2>2. Chọn bàn trống &amp; Xác nhận</h2>

            <div className="pos-split-route">
              <div className="pos-split-route-box from">
                <span>Bàn gốc</span>
                <b>{sourceOrder.table_name}</b>
                <small>
                  {sourceOrder.area_name} · Còn {money(summary.remainingTotal)}
                </small>
              </div>
              <ArrowRightOutlined className="pos-split-route-arrow" aria-hidden="true" />
              <div className={`pos-split-route-box ${targetTable ? "to" : "blank"}`}>
                <span>Đơn mới</span>
                <b>{targetTable?.name ?? "Chưa chọn"}</b>
                <small>
                  {targetTable ? `${targetTable.area_name} · ${money(summary.newTotal)}` : "—"}
                </small>
              </div>
            </div>

            <div className="pos-split-area-bar">
              <div className="pos-split-area-tabs" role="group" aria-label="Khu vực">
                {areas.map((area) => {
                  const all = tables.filter((t) => t.area_id === area.id);
                  const freeCount = all.filter(available).length;
                  return (
                    <button
                      key={area.id}
                      type="button"
                      aria-pressed={targetAreaId === area.id}
                      disabled={busy}
                      onClick={() => {
                        setTargetAreaId(area.id);
                        setTargetTableId(null);
                      }}
                    >
                      {area.name} ({freeCount}/{all.length})
                    </button>
                  );
                })}
              </div>
              <label className="pos-split-search">
                <SearchOutlined aria-hidden="true" />
                <input
                  type="search"
                  placeholder="Tìm bàn trống..."
                  aria-label="Tìm bàn trống"
                  disabled={busy}
                  value={targetSearch}
                  onChange={(event) => {
                    setTargetSearch(event.target.value);
                    setTargetTableId(null);
                  }}
                />
              </label>
            </div>

            <div className="pos-split-table-grid">
              {visibleFreeTables.map((table) => {
                const chosen = table.id === targetTable?.id;
                return (
                  <button
                    key={table.id}
                    type="button"
                    aria-pressed={chosen}
                    disabled={busy}
                    className={`pos-split-table-btn${chosen ? " selected" : ""}`}
                    onClick={() => setTargetTableId(chosen ? null : table.id)}
                  >
                    <TeamOutlined aria-hidden="true" />
                    <span>
                      {table.name}
                      {table.seats ? ` (${table.seats} chỗ)` : ""}
                    </span>
                    {chosen && (
                      <span className="pos-split-tick">
                        <CheckOutlined aria-hidden="true" />
                      </span>
                    )}
                  </button>
                );
              })}
              {!visibleFreeTables.length && (
                <div className="pos-split-no-table">
                  {term ? "Không tìm thấy bàn trống phù hợp." : "Khu vực này đã hết bàn trống."}
                </div>
              )}
            </div>

            <div className="pos-split-summary-box">
              <div className="pos-split-summary-head">
                <strong>
                  Tóm tắt đơn mới{targetTable ? ` (${targetTable.name})` : ""}
                </strong>
                <label className="pos-split-guest">
                  Khách
                  <InputNumber
                    min={0}
                    max={100}
                    precision={0}
                    placeholder="—"
                    aria-label="Số khách bàn mới"
                    disabled={busy}
                    value={guestCount || null}
                    onChange={(value) => setGuestCount(value ?? 0)}
                  />
                </label>
              </div>
              {summary.movedPreview.length ? (
                <div className="pos-split-summary-lines">
                  {summary.movedPreview.map(({ line, qty, amount, surchargesMoved }) => (
                    <div key={line.id} className="pos-split-summary-line">
                      <span>
                        {fmtQty(qty)}× {line.item_name_snapshot}
                        {line.option_name_snapshot ? ` · ${line.option_name_snapshot}` : ""}
                        {surchargesMoved ? " (+ phụ thu)" : ""}
                      </span>
                      <b>{money(amount)}</b>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="pos-split-summary-empty">Chưa chọn món nào để tách.</div>
              )}
              <div className="pos-split-summary-total">
                <span>Tổng đơn mới</span>
                <strong>{money(summary.newTotal)}</strong>
              </div>
            </div>

            <div className="pos-split-tip" role="status">
              <InfoCircleOutlined aria-hidden="true" />
              <span>
                Các món đã gửi bếp được giữ nguyên trạng thái sang đơn mới — không in phiếu bếp,
                không in phiếu giảm món.
              </span>
            </div>

            <button
              type="button"
              className="pos-split-confirm"
              disabled={!canConfirm}
              onClick={() => void confirmSplit()}
            >
              <ScissorOutlined aria-hidden="true" />
              {busy ? "Đang tách bàn…" : "Xác nhận tách bàn"}
            </button>
          </aside>
        </div>
      </main>
    </div>
  );
}

import ReceiptImageButton from "../ReceiptImageButton";
import { useEffect, useState, type ReactNode } from "react";
import { Alert, Button, Drawer, Spin } from "antd";
import { getInventoryItemHistory, getPurchaseReceipt, getSaleOrder, request } from "../api";
import { dateText, fmt, labels, money, n, Range, Row, tables, Target } from "./model";

type Props = {
  target: Target;
  period: Range;
  onOpen: (t: Target) => void;
  onClose: () => void;
  back?: () => void;
};
export function Pair({ name, value }: { name: ReactNode; value: ReactNode }) {
  return (
    <div className="rp-pair">
      <span>{name}</span>
      <b>{value}</b>
    </div>
  );
}
export default function Details({ target, period, onOpen, onClose, back }: Props) {
  const [body, setBody] = useState<ReactNode>();
  const [title, setTitle] = useState("Chi tiết");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function read() {
      if (target.type === "row") {
        const { row: r, view } = target;
        if (view === "flows" || view === "operating") {
          const source = r.source_type,
            id = Number(r.source_id);
          return {
            name: "Chứng từ " + r.code,
            content: (
              <>
                <Pair name="Thời gian" value={dateText(String(r.stamp))} />
                <Pair name={r.flow + " · " + r.kind} value={money(Number(r.net))} />
                <Pair name="Quỹ" value={r.account} />
                <Pair name="Nội dung" value={r.description || "—"} />
                <Pair name="Ghi chú" value={r.note || "—"} />
                {source === "PURCHASE_RECEIPT_BATCH" && <Pair name="Phiếu nhập" value={r.origin} />}
                {(source === "SALE" || source === "PURCHASE_RECEIPT") && id > 0 && (
                  <Button block onClick={() => onOpen({ type: source, id })}>
                    Mở chứng từ gốc {r.origin}
                  </Button>
                )}
              </>
            ),
          };
        }
        if (view === "stock" || view === "alerts") {
          const history = await getInventoryItemHistory(Number(r.id), { from: period.start, to: period.end });
          return {
            name: String(r.item),
            content: (
              <>
                <p>
                  {history.item_group_name} · Đơn vị {r.unit}
                </p>
                {["opening", "incoming", "outgoing", "adjustment", "closing", "valuation"].map((k) => (
                  <Pair key={k} name={labels[k]} value={fmt(k, r[k])} />
                ))}
                <h3>Biến động trong kỳ</h3>
                {!history.items.length && <p>Không có biến động.</p>}
                {history.items.map((x) => {
                  const type =
                    x.source_type === "PURCHASE_RECEIPT"
                      ? "PURCHASE_RECEIPT"
                      : x.source_type === "SALE"
                        ? "SALE"
                        : null;
                  const delta = x.quantity_delta / Number(r.factor);
                  return (
                    <Pair
                      key={x.id}
                      name={
                        <>
                          {dateText(x.movement_time)}
                          <br />
                          {x.movement_label}{" "}
                          {type && x.source_id ? (
                            <Button
                              type="link"
                              size="small"
                              onClick={() => onOpen({ type, id: Number(x.source_id) })}
                            >
                              {x.reference_code || x.source_id}
                            </Button>
                          ) : (
                            x.reference_code
                          )}
                        </>
                      }
                      value={(delta > 0 ? "+" : "") + n(delta) + " " + r.unit}
                    />
                  );
                })}
              </>
            ),
          };
        }
        return {
          name: dateText(String(r.day)),
          content: (
            <>
              {tables[view][1]
                .split(" ")
                .slice(1)
                .map((k) => (
                  <Pair key={k} name={labels[k]} value={fmt(k, r[k])} />
                ))}
              {view === "profitDay" && <Pair name="Phần ngoài dòng món" value={money(Number(r.surcharge))} />}
            </>
          ),
        };
      }
      const payments = await request<Row[]>("/api/reports/payments/" + target.type + "/" + target.id);
      const entries = (
        <>
          <h3>Giao dịch liên kết</h3>
          {!payments.length && <p>Không có phiếu tiền liên kết còn hiệu lực.</p>}
          {payments.map((p) => (
            <button
              key={p.id}
              className="rp-link"
              onClick={() => onOpen({ type: "row", view: "flows", row: p })}
            >
              <span>
                {p.code} · {p.kind}
                {p.source_type === "PURCHASE_RECEIPT_BATCH" && <small>Tổng chi cho {p.origin}</small>}
                <small>
                  {dateText(String(p.stamp))} · {p.account}
                </small>
              </span>
              <b>{money(Math.abs(Number(p.net)))}</b>
            </button>
          ))}
        </>
      );
      if (target.type === "SALE") {
        const sale = await getSaleOrder(target.id);
        return {
          name: "Đơn " + sale.order_code,
          content: (
            <>
              <p>
                {dateText(sale.order_time)} · {sale.table_name || "Mang về"} ·{" "}
                {sale.customer_name || "Khách lẻ"}
              </p>
              {sale.items.map((l) => (
                <Pair
                  key={l.id}
                  name={
                    <>
                      {l.item_name_snapshot} {l.option_name_snapshot}
                      <small>
                        {n(l.quantity)} {l.unit_name_snapshot} × {money(l.unit_price)}
                        {l.cost_total_snapshot == null
                          ? " · Thiếu giá vốn"
                          : " · Vốn " + money(l.cost_total_snapshot)}
                      </small>
                    </>
                  }
                  value={money(l.total_with_surcharges)}
                />
              ))}
              {sale.surcharges.map((s, i) => (
                <Pair key={i} name={s.name} value={money(s.amount)} />
              ))}
              <Pair name="Tổng đơn" value={money(sale.total_amount)} />
              <Pair
                name="Đã thu"
                value={money(sale.actual_received_amount ?? (sale.settlement_status === "DEBT" ? 0 : sale.total_amount))}
              />
              {sale.settlement_status === "DEBT" && (
                <Pair name="Còn nợ" value={money(sale.debt_remaining ?? sale.total_amount)} />
              )}
              <ReceiptImageButton order={sale} />
              {entries}
            </>
          ),
        };
      }
      const receipt = await getPurchaseReceipt(target.id);
      return {
        name: "Phiếu " + receipt.receipt_code,
        content: (
          <>
            <p>
              {dateText(receipt.receipt_time)} · {receipt.supplier_name}
            </p>
            {receipt.items.map((l) => (
              <Pair
                key={l.id}
                name={
                  <>
                    {l.item_name}
                    <small>
                      {n(l.quantity)} {l.unit_name} × {money(l.unit_price)}
                    </small>
                  </>
                }
                value={money(l.line_total)}
              />
            ))}
            <h3>Thanh toán</h3>
            <Pair name="Tiền hàng" value={money(receipt.goods_total)} />
            <Pair name="Phí vận chuyển" value={money(receipt.shipping_fee)} />
            <Pair name="Tổng nhập" value={money(receipt.total_amount)} />
            <Pair
              name={receipt.payment_status === "DEBT" ? "Còn nợ" : "Đã trả"}
              value={money(
                receipt.payment_status === "DEBT"
                  ? receipt.total_amount - payments.reduce((a, p) => a + Number(p.expense), 0)
                  : (receipt.actual_paid_amount ??
                      (payments.length
                        ? payments.reduce((a, p) => a + Number(p.expense), 0)
                        : receipt.total_amount)),
              )}
            />
            {entries}
          </>
        ),
      };
    }
    read()
      .then((r) => {
        if (!cancelled) {
          setBody(r.content);
          setTitle(r.name);
        }
      })
      .catch((e) => {
        if (!cancelled)
          setBody(
            <Alert
              type="error"
              message={e.message}
              action={<Button onClick={() => retry((v) => v + 1)}>Thử lại</Button>}
            />,
          );
      });
    return () => {
      cancelled = true;
    };
  }, [target, attempt, period.start, period.end]);
  return (
    <Drawer
      width={490}
      title={title}
      open
      onClose={onClose}
      extra={back && <Button onClick={back}>Quay lại</Button>}
    >
      <div className="rp-detail">{body || <Spin />}</div>
    </Drawer>
  );
}

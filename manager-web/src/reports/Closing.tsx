import { useState, type ReactNode } from "react";
import { Alert, Button, Drawer, Input, Modal, Select, Spin, Tag, message } from "antd";
import { CheckCircleOutlined, DownloadOutlined, HistoryOutlined } from "@ant-design/icons";
import { request } from "../api";
import { DongInput, parseDong } from "../DongInput";
import { dateText, exportCSV, money, n, query, Row, Target, useRead } from "./model";
import Results from "./Results";
import Details, { Pair } from "./Details";

type Counts = Record<number, number | null>;
type Draft = { token: string; inputs: Record<number, string>; note: string };
type Fund = {
  id: number;
  name: string;
  type: string;
  is_active: number;
  opening: number;
  income: number;
  expense: number;
  transfer: number;
  adjustment: number;
  closing: number;
};
type Snapshot = { day: string; accounts: Fund[]; totals: Row };
type Entry = {
  id: number;
  recorded_at: string;
  counts: Counts;
  snapshot: Snapshot;
  note: string;
  changed: boolean;
  reopened_at: string | null;
  reopen_reason: string | null;
};
type ClosingData = Snapshot & {
  token: string;
  history: Entry[];
  is_closed: boolean;
  open_orders: {
    order_code: string;
    order_time: string;
    table_name: string | null;
    area_name: string | null;
  }[];
};
const keys = ["opening", "income", "expense", "transfer", "adjustment", "closing"] as const;
const names = [
  "Quỹ / tài khoản",
  "Đầu ngày",
  "Thu",
  "Chi",
  "Chuyển ròng",
  "Đầu kỳ / cân đối",
  "Cuối ngày",
  "Thực tế",
  "Lệch",
];
const diff = (a: Fund, c: Counts) => (c[a.id] == null ? null : Number(c[a.id]) - a.closing);
function tableRows(accounts: Fund[], counts: Counts) {
  return accounts.map((a) => [a.name, ...keys.map((k) => a[k]), counts[a.id] ?? null, diff(a, counts)]);
}
function FundTable({
  accounts,
  counts,
  renderInput,
}: {
  accounts: Fund[];
  counts: Counts;
  renderInput?: (account: Fund) => ReactNode;
}) {
  const sum = (fn: (a: Fund) => number) => accounts.reduce((s, a) => s + fn(a), 0);
  const complete = accounts.length && accounts.every((a) => counts[a.id] != null);
  return (
    <div className="rp-scroll">
      <table>
        <thead>
          <tr>
            {names.map((label, i) => (
              <th key={label} className={i ? "numeric" : ""}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {accounts.map((a) => {
            const delta = diff(a, counts);
            return (
              <tr key={a.id}>
                <td>
                  <b>{a.name}</b>
                  <small>
                    {a.type === "CASH" ? "Tiền mặt" : "Ngân hàng"}
                    {!a.is_active ? " · Đã ngừng" : ""}
                  </small>
                </td>
                {keys.map((k) => (
                  <td className="numeric" key={k}>
                    {n(a[k])}
                  </td>
                ))}
                <td className="numeric">
                  {renderInput?.(a)}
                  <span className={renderInput ? "rp-onlyprint" : ""}>
                    {counts[a.id] != null ? n(Number(counts[a.id])) : "—"}
                  </span>
                </td>
                <td className={"numeric " + (delta === null ? "" : delta === 0 ? "rp-green" : "rp-red")}>
                  {delta === null ? "—" : (delta > 0 ? "+" : "") + n(delta)}
                </td>
              </tr>
            );
          })}
          <tr className="rp-sum">
            <td>Tổng cộng</td>
            {keys.map((k) => (
              <td key={k} className="numeric">
                {n(sum((a) => a[k]))}
              </td>
            ))}
            <td className="numeric">{complete ? n(sum((a) => Number(counts[a.id]))) : "—"}</td>
            <td className="numeric">{complete ? n(sum((a) => diff(a, counts)!)) : "—"}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
function Overview({ totals: t }: { totals: Row }) {
  const show = (name: string, k: string) => <Pair name={name} value={money(Number(t[k]))} />;
  return (
    <div className="rp-overview">
      <div className="rp-panel">
        <h3>Bán hàng · {t.orders} đơn</h3>
        {show("Doanh thu đã chốt", "revenue")}
        {show("Đã thu của đơn trong ngày", "collected")}
        {show("Khách còn nợ", "debt")}
        {show("Chênh lệch thực thu", "difference")}
      </div>
      <div className="rp-panel">
        <h3>Tiền bán thu trong ngày</h3>
        {show("Tiền mặt", "cash_sales")}
        {show("Chuyển khoản", "bank_sales")}
        {show("Trong đó thu nợ bán hàng", "old_debt")}
        {show("Tổng thu trừ tổng chi", "net")}
      </div>
      <div className="rp-panel">
        <h3>Nhập hàng · {t.receipts} phiếu</h3>
        {show("Tiền hàng theo ngày nhập", "goods")}
        {show("Vận chuyển theo ngày nhập", "shipping")}
        {show("Nợ nhà cung cấp", "due")}
        {show("Thực chi từ phiếu nhập", "buying")}
        {show("Trong đó chi riêng vận chuyển", "freight")}
      </div>
    </div>
  );
}
export default function Closing({
  day,
  revision,
  reload,
}: {
  day: string;
  revision: number;
  reload: () => void;
}) {
  const { data, error } = useRead<ClosingData>(query("closing", { day }), revision);
  const [edit, setEdit] = useState<Draft>();
  const [history, setHistory] = useState<Entry>();
  const [reopenId, setReopenId] = useState<number>();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [stack, push] = useState<Target[]>([]);
  const [msg, context] = message.useMessage();
  const [modal, modalContext] = Modal.useModal();
  const [ledger, setLedger] = useState(false);
  if (error) return <Alert type="error" message={error} action={<Button onClick={reload}>Thử lại</Button>} />;
  if (!data) return (
    <>
      {context}
      <Spin />
    </>
  );
  const latest = data.history[0];
  const unchanged = data.is_closed && latest && !latest.changed;
  const draft: Draft =
    edit?.token === data.token
      ? edit
      : {
          token: data.token,
          inputs: unchanged
            ? Object.fromEntries(Object.entries(latest.counts).map(([id, amount]) => [id, String(amount ?? "")]))
            : {},
          note: unchanged ? latest.note : "",
        };
  const counts: Counts = Object.fromEntries(data.accounts.map(({ id }) => [id, parseDong(draft.inputs[id])]));
  const invalid = data.accounts.filter((a) => draft.inputs[a.id] && counts[a.id] === null);
  const changed = data.accounts.filter((a) => diff(a, counts));
  const missing = data.accounts.filter((a) => a.type === "CASH" && a.is_active && !draft.inputs[a.id]);
  const counted = data.accounts.filter((a) => counts[a.id] != null);
  const valid = Boolean(
    !data.totals.open_orders && counted.length && !missing.length && !invalid.length &&
    (!changed.length || draft.note.trim()),
  );
  async function reopen() {
    if (!reopenId || !reason.trim() || busy) return;
    setBusy(true);
    try {
      await request("/api/reports/closing/reopen", {
        method: "POST",
        body: JSON.stringify({ day, reconciliation_id: reopenId, reason: reason.trim() }),
      });
      msg.success("Đã mở lại ngày " + dateText(day) + ".");
      setEdit(undefined);
    } catch (e) {
      msg.error((e as Error).message);
    } finally {
      setReopenId(undefined);
      setBusy(false);
      reload();
    }
  }
  async function save() {
    if (!valid || busy) return;
    const ok = await modal.confirm({
      title: "Lưu biên bản ngày " + dateText(day) + "?",
      content: `Đã đối chiếu ${counted.length}/${data!.accounts.length} quỹ, ${changed.length} quỹ có chênh lệch. Lưu sẽ khóa giao dịch của ngày này và giữ nguyên các biên bản trước.`,
      okText: "Lưu biên bản",
      cancelText: "Quay lại",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await request("/api/reports/closing", {
        method: "POST",
        body: JSON.stringify({
          day,
          token: draft.token,
          note: draft.note,
          counts: Object.fromEntries(counted.map((a) => [a.id, counts[a.id]])),
        }),
      });
      msg.success("Đã lưu biên bản chốt ngày.");
      setEdit(undefined);
      reload();
    } catch (e) {
      msg.error((e as Error).message);
      reload();
    } finally {
      setBusy(false);
    }
  }
  const t = data.totals;
  return (
    <>
      {context}
      {modalContext}
      <div className="rp-flex rp-statusline">
        <span>
          <Tag color={data.is_closed ? "blue" : latest ? "orange" : undefined}>
            {data.is_closed ? "Đang chốt" : latest ? "Đã mở lại" : "Chưa chốt"}
          </Tag>
          {latest && "Bản #" + latest.id + " · " + dateText(latest.reopened_at ?? latest.recorded_at)}
          {edit?.token === data.token ? " · Đang sửa" : ""}
        </span>
        {latest && (
          <div className="rp-flex">
            <Button icon={<HistoryOutlined />} onClick={() => setHistory(latest)}>
              Lịch sử chốt ({data.history.length})
            </Button>
            {data.is_closed && (
              <Button
                disabled={busy}
                onClick={() => {
                  setReason("");
                  setReopenId(latest.id);
                }}
              >
                Mở lại ngày
              </Button>
            )}
          </div>
        )}
      </div>
      <Modal
        title={"Mở lại ngày " + dateText(day) + " · Bản #" + (reopenId ?? latest?.id)}
        open={reopenId !== undefined}
        okText="Xác nhận mở lại"
        cancelText="Hủy"
        confirmLoading={busy}
        okButtonProps={{ disabled: !reason.trim() }}
        onOk={reopen}
        onCancel={() => !busy && setReopenId(undefined)}
      >
        <p>Giao dịch của ngày này có thể thay đổi cho đến khi bạn lưu biên bản mới.</p>
        <label htmlFor="reopen-reason">Lý do mở lại ngày (bắt buộc)</label>
        <Input.TextArea
          id="reopen-reason"
          rows={3}
          maxLength={1000}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Modal>
      {latest?.changed && (
        <Alert
          type="warning"
          showIcon
          message="Số liệu đã thay đổi sau lần chốt gần nhất. Kiểm tra lại và lưu biên bản mới."
        />
      )}
      {!!t.open_orders && (
        <Alert
          type="warning"
          showIcon
          message={`Còn ${t.open_orders} đơn đang mở. Thanh toán hoặc hủy trước khi chốt ngày.`}
          description={
            <ul>
              {data.open_orders.map((order) => (
                <li key={order.order_code}>
                  <strong>{order.table_name ?? "Mang về"}</strong>
                  {order.area_name && " · " + order.area_name}
                  {" · " + order.order_code + " · Mở lúc " + dateText(order.order_time)}
                </li>
              ))}
            </ul>
          }
        />
      )}
      <div className="rp-metrics">
        {[
          ["Số dư đầu ngày", "opening"],
          ["Tổng thu", "income"],
          ["Tổng chi", "expense"],
          ["Số dư cuối ngày", "closing"],
        ].map(([label, k]) => (
          <div className="rp-metric" key={k}>
            <span>{label}</span>
            <strong>{money(Number(t[k]))}</strong>
          </div>
        ))}
      </div>
      <Overview totals={t} />
      <section className="rp-panel rp-closing">
        <div className="rp-flex">
          <h3>Đối chiếu từng quỹ · đồng</h3>
          <Button
            icon={<DownloadOutlined />}
            disabled={invalid.length > 0}
            onClick={() =>
              exportCSV(
                "OC11-chot-ngay-" + day,
                ["Ngày", ...names, "Ghi chú"],
                tableRows(data.accounts, counts).map((r) => [day, ...r, draft.note]),
              )
            }
          >
            Xuất CSV
          </Button>
        </div>
        <p>
          Cuối ngày = đầu ngày + thu − chi + chuyển ròng + số dư đầu kỳ và cân đối phát sinh trong ngày. Lệch =
          thực tế − cuối ngày.
        </p>
        {!data.accounts.length ? (
          <p>Chưa có quỹ để đối chiếu.</p>
        ) : (
          <FundTable
            accounts={data.accounts}
            counts={counts}
            renderInput={(a) => {
              const hasError = invalid.includes(a);
              return (
                <DongInput
                  aria-label={"Thực tế " + a.name}
                  aria-invalid={hasError}
                  aria-describedby={hasError ? "closing-count-error" : undefined}
                  status={hasError ? "error" : undefined}
                  controls={false}
                  placeholder={a.type === "CASH" && a.is_active ? "Bắt buộc" : "Tùy chọn"}
                  value={draft.inputs[a.id] ?? ""}
                  onChange={(text) => setEdit({ ...draft, inputs: { ...draft.inputs, [a.id]: text } })}
                />
              );
            }}
          />
        )}
        {invalid.length > 0 && (
          <Alert
            id="closing-count-error"
            type="error"
            showIcon
            message={`Kiểm tra số thực tế của ${invalid.map((a) => a.name).join(", ")}. Nhập số đồng nguyên từ 0 trở lên, ví dụ 250000 hoặc 250.000.`}
          />
        )}
        <div className="rp-hint">
          {missing.length ? "Cần đếm tiền mặt tại " + missing.map((a) => a.name).join(", ") + ". " : ""}Đã đối
          chiếu {counted.length}/{data.accounts.length} quỹ.{" "}
          {changed.length ? changed.length + " quỹ có chênh lệch. Cần ghi chú lý do." : ""}
        </div>
        <Input.TextArea
          aria-label="Ghi chú chốt ngày"
          value={draft.note}
          maxLength={1000}
          placeholder="Ghi chú bàn giao hoặc lý do chênh lệch"
          onChange={(e) => setEdit({ ...draft, note: e.target.value })}
        />
        <div className="rp-onlyprint">{draft.note}</div>
        <div className="rp-flex rp-save">
          <span>Lưu biên bản sẽ khóa giao dịch của ngày này. Số dư quỹ giữ nguyên.</span>
          <Button type="primary" icon={<CheckCircleOutlined />} loading={busy} disabled={!valid} onClick={save}>
            {latest ? "Lưu lần chốt mới" : "Lưu chốt ngày"}
          </Button>
        </div>
      </section>
      <Button className="rp-no-print" onClick={() => setLedger(!ledger)}>
        {ledger ? "Ẩn" : "Xem"} sổ thu chi trong ngày
      </Button>
      {ledger && (
        <Results
          key={revision}
          selection={{ view: "flows" }}
          views={["flows"]}
          period={{ start: day, end: day }}
          days={[]}
          revision={revision}
          onOpen={(target) => push([target])}
          onSelect={() => setLedger(false)}
          reload={reload}
        />
      )}
      {stack.length > 0 && (
        <Details
          key={stack.length}
          target={stack[stack.length - 1]}
          period={{ start: day, end: day }}
          onOpen={(target) => push((x) => [...x, target])}
          onClose={() => push([])}
          back={stack.length > 1 ? () => push((x) => x.slice(0, -1)) : undefined}
        />
      )}
      {history && (
        <Drawer
          width="min(1120px,96vw)"
          title={"Biên bản ngày " + dateText(day)}
          open
          onClose={() => setHistory(undefined)}
        >
          <div className="rp">
            <Select
              value={history.id}
              onChange={(id) => setHistory(data.history.find((r) => r.id === id))}
              options={data.history.map((h) => ({
                value: h.id,
                label: "#" + h.id + " · " + dateText(h.recorded_at) + (h.reopened_at ? " · Đã mở lại" : ""),
              }))}
            />
            {history.reopened_at && (
              <Alert
                type="info"
                showIcon
                message={"Đã mở lại lúc " + dateText(history.reopened_at)}
                description={history.reopen_reason}
              />
            )}
            <Overview totals={history.snapshot.totals} />
            <FundTable accounts={history.snapshot.accounts} counts={history.counts} />
            <p>Ghi chú · {history.note || "Không có"}</p>
          </div>
        </Drawer>
      )}
    </>
  );
}

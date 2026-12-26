import { useEffect, useRef, useState } from "react";
import { Button, QRCode, Spin } from "antd";

import { getSaleOrderPaymentQr, printSaleOrderPaymentQr } from "./api";
import type { PaymentQr } from "./types";

type Props = {
  orderId: number;
  totalAmount: number;
  fundAccountId: number | undefined;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onRefresh: () => Promise<void>;
};

type QrState = {
  key: string;
  qr: PaymentQr | null;
  error: string | null;
};

const money = (value: number) => new Intl.NumberFormat("vi-VN").format(value) + " đ";

/** A QR belongs to one saved order, total and receiving account only. */
export default function PaymentQrPanel({
  orderId, totalAmount, fundAccountId, busy, onBusyChange, onRefresh
}: Props) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<QrState | null>(null);
  const [printing, setPrinting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [printNotice, setPrintNotice] = useState<{ key: string; error: boolean; text: string } | null>(null);
  const printPending = useRef(false);
  const refreshPending = useRef(false);
  const requestKey = `${orderId}:${fundAccountId ?? ""}:${totalAmount}:${revision}`;

  useEffect(() => {
    let cancelled = false;
    setState(null);
    setPrintNotice(null);
    if (fundAccountId === undefined || totalAmount <= 0) return;
    void getSaleOrderPaymentQr(orderId, {
      fund_account_id: fundAccountId,
      expected_total_amount: totalAmount
    }).then((qr) => {
      if (cancelled) return;
      if (qr.order_id !== orderId || qr.fund_account_id !== fundAccountId ||
          qr.amount !== totalAmount || !qr.qr_payload) {
        throw new Error("Thông tin QR không khớp hóa đơn hoặc tài khoản đã chọn. Hãy tải lại.");
      }
      setState({ key: requestKey, qr, error: null });
    }).catch((error: unknown) => {
      if (!cancelled) setState({
        key: requestKey, qr: null,
        error: error instanceof Error ? error.message : "Không tạo được QR chuyển khoản."
      });
    });
    return () => { cancelled = true; };
  }, [orderId, totalAmount, fundAccountId, revision, requestKey]);

  // Hide the previous response immediately on a selection change, before the
  // effect cleanup runs. A late response must never show the previous account.
  const current = state?.key === requestKey ? state : null;
  const qr = current?.qr ?? null;
  const notice = printNotice?.key === requestKey ? printNotice : null;

  async function refreshQr() {
    if (busy || printPending.current || refreshPending.current) return;
    refreshPending.current = true;
    setRefreshing(true);
    setState(null);
    setPrintNotice(null);
    onBusyChange(true);
    try {
      // Reload the saved order and receiving accounts before requesting another
      // QR. Repeating the previous total would keep a stale-total error stuck.
      await onRefresh();
      setRevision((value) => value + 1);
    } catch (error) {
      setState({
        key: requestKey, qr: null,
        error: error instanceof Error ? error.message : "Không cập nhật được hóa đơn và tài khoản."
      });
    } finally {
      refreshPending.current = false;
      setRefreshing(false);
      onBusyChange(false);
    }
  }

  async function print() {
    if (!qr || busy || printPending.current || refreshPending.current) return;
    printPending.current = true;
    setPrinting(true);
    setPrintNotice(null);
    onBusyChange(true);
    try {
      const result = await printSaleOrderPaymentQr(orderId, {
        fund_account_id: qr.fund_account_id,
        expected_total_amount: qr.amount,
        expected_qr_payload: qr.qr_payload
      });
      setPrintNotice({
        key: requestKey,
        error: result.print_status !== "PRINTED",
        text: result.print_status === "PRINTED"
          ? "Đã gửi phiếu tạm tính có QR đến máy in. Đơn vẫn chưa thanh toán."
          : result.error_message || "Chưa in được phiếu tạm tính. Kiểm tra máy in rồi thử lại."
      });
    } catch (error) {
      // An API rejection may mean the total, order state or account changed.
      // Hide this QR until it has been validated against the server again.
      setState({
        key: requestKey, qr: null,
        error: error instanceof Error ? error.message : "Không in được phiếu tạm tính có QR."
      });
    } finally {
      printPending.current = false;
      setPrinting(false);
      onBusyChange(false);
    }
  }

  if (fundAccountId === undefined) {
    return <div className="pos-payment-qr-message" role="status">
      <p>Chọn tài khoản ngân hàng nhận tiền để tạo QR. Nếu chưa có, thêm tại Thu chi → Tài khoản ngân hàng.</p>
      <Button disabled={busy} loading={refreshing} onClick={() => void refreshQr()}>Tải lại tài khoản</Button>
    </div>;
  }
  if (totalAmount <= 0) {
    return <div className="pos-payment-qr-message" role="status">
      Hóa đơn có tổng tiền bằng 0 nên không cần mã QR chuyển khoản.
    </div>;
  }

  return <section className="pos-payment-qr" aria-label="Mã QR chuyển khoản cho hóa đơn">
    <div className="pos-payment-qr-heading">
      <strong>QR chuyển khoản</strong>
      <span>Đúng tổng hóa đơn · {money(totalAmount)}</span>
    </div>
    {!current && <div className="pos-payment-qr-loading" role="status">
      <Spin size="small" /> <span>Đang tạo QR cho tài khoản đã chọn…</span>
    </div>}
    {current?.error && <div className="pos-payment-qr-error" role="alert">
      <p>{current.error}</p>
      <p>Thông tin QR được cấu hình tại Thu chi → Tài khoản ngân hàng.</p>
      <Button disabled={busy} loading={refreshing} onClick={() => void refreshQr()}>Tải lại QR</Button>
    </div>}
    {qr && <>
      <div className="pos-payment-qr-code" role="img" aria-label={`QR chuyển khoản ${money(qr.amount)} tới ${qr.bank_name}, tài khoản ${qr.account_number}`}>
        <QRCode value={qr.qr_payload} type="svg" size={240} errorLevel="M"
          color="var(--print-ink)" bgColor="var(--paper)" bordered={false} style={{ padding: 24 }} />
      </div>
      <dl className="pos-payment-qr-details">
        <div><dt>Ngân hàng</dt><dd>{qr.bank_name}</dd></div>
        <div><dt>Số tài khoản</dt><dd>{qr.account_number}</dd></div>
        <div><dt>Chủ tài khoản</dt><dd>{qr.account_name}</dd></div>
        <div><dt>Số tiền</dt><dd className="pos-payment-qr-amount">{money(qr.amount)}</dd></div>
        <div><dt>Nội dung</dt><dd>{qr.transfer_content}</dd></div>
      </dl>
      <Button className="pos-payment-qr-print" type="primary" loading={printing}
        disabled={busy && !printing} onClick={() => void print()}>
        In tạm tính có QR
      </Button>
      <p className="pos-payment-qr-help">
        QR điền sẵn tài khoản và tổng tiền hóa đơn. In phiếu không xác nhận đã nhận tiền.
      </p>
    </>}
    {notice && <p className={notice.error ? "pos-payment-qr-error" : "pos-payment-qr-success"}
      role={notice.error ? "alert" : "status"}>{notice.text}</p>}
  </section>;
}

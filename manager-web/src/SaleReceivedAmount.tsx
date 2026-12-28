import { useId } from "react";
import { Typography } from "antd";
import { DongInput, parseDong } from "./DongInput";

const dong = new Intl.NumberFormat("vi-VN");

export function receivedAmount(text: string, total: number | null, remaining?: number) {
  if (total === null) return { text, amount: null, error: "", total, remaining };
  const amount = parseDong(text);
  let error = "";
  if (!text.trim()) error = "Nhập số tiền thực thu.";
  else if (amount === null) error = "Nhập số đồng nguyên, ví dụ 50000 hoặc 50.000.";
  else if (total > 0 && amount === 0) error = "Tiền thực thu phải lớn hơn 0.";
  else if (remaining !== undefined && amount > remaining) error = "Số tiền thu vượt quá số còn nợ.";
  return { text, amount, error, total, remaining };
}

export function SaleReceivedAmount({
  entry, onInput, label = "Tiền thực thu", disabled
}: {
  entry: ReturnType<typeof receivedAmount>;
  onInput: (text: string) => void;
  label?: string;
  disabled?: boolean;
}) {
  const errorId = useId();
  const { text, amount, error, total, remaining } = entry;
  const difference = amount === null || total === null
    ? null
    : remaining !== undefined ? remaining - amount : amount - total;
  return (
    <>
      <div className="sales-actual-row">
        <span>{label}</span>
        <DongInput
          aria-label={label}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          disabled={disabled}
          status={error ? "error" : undefined}
          value={text}
          onChange={onInput}
          addonAfter="đ"
        />
      </div>
      <div className="sales-rounding-row">
        {error && <Typography.Text type="danger" role="alert" id={errorId}>{error}</Typography.Text>}
        {!error && difference !== null && (
          <>
            <Typography.Text type="secondary">
              {remaining !== undefined ? "Còn nợ sau lần thu" : "Chênh lệch làm tròn"}
            </Typography.Text>
            <Typography.Text>{remaining === undefined && difference > 0 ? "+" : ""}{dong.format(difference)} đ</Typography.Text>
          </>
        )}
      </div>
    </>
  );
}

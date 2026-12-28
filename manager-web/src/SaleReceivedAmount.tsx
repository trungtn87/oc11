import { useId } from "react";
import { InputNumber, Typography } from "antd";

const dong = new Intl.NumberFormat("vi-VN");

function parseDong(text: string): number | null {
  // Check the grouping before removing separators. Never turn "-50000" into 50000.
  const digits = text.trim().replace(/(?:đ|₫|VND)$/i, "").trimEnd();
  if (!/^(?:\d+|[1-9]\d{0,2}(?:\.\d{3})+|[1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+)$/.test(digits)) return null;
  const amount = Number(digits.replace(/[.\s]/g, ""));
  return Number.isSafeInteger(amount) ? amount : null;
}

export function receivedAmount(text: string, total: number, remaining?: number) {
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
  const difference = amount === null ? null : remaining !== undefined ? remaining - amount : amount - total;
  return (
    <>
      <div className="sales-actual-row">
        <span>{label}</span>
        <InputNumber<number | "">
          aria-label={label}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          inputMode="numeric"
          keyboard={amount !== null}
          controls={amount !== null}
          disabled={disabled}
          status={error ? "error" : undefined}
          min={0}
          precision={0}
          value={amount}
          parser={(value) => parseDong(value ?? "") ?? ""}
          formatter={(value, info) => {
            if (info.userTyping) return info.input;
            return value == null || value === "" ? text : dong.format(Number(value));
          }}
          onInput={onInput}
          onStep={(value) => onInput(String(value))}
          addonAfter="đ"
        />
      </div>
      <div className="sales-rounding-row">
        {error || difference === null ? (
          <Typography.Text type="danger" role="alert" id={errorId}>{error}</Typography.Text>
        ) : (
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

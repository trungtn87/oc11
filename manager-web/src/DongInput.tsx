import { InputNumber, type InputNumberProps } from "antd";

const dong = new Intl.NumberFormat("vi-VN");

export function parseDong(text?: string | null): number | null {
  if (text == null) return null;
  // Check the grouping before removing separators. Never turn "-50000" into 50000.
  const digits = text.trim().replace(/(?:đ|₫|VND)$/i, "").trimEnd();
  if (!/^(?:\d+|[1-9]\d{0,2}(?:\.\d{3})+|[1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+)$/.test(digits)) return null;
  const amount = Number(digits.replace(/[.\s]/g, ""));
  return Number.isSafeInteger(amount) ? amount : null;
}

export function positiveDong(text?: string | null) {
  const amount = parseDong(text);
  return amount !== null && amount > 0 ? amount : null;
}

export const positiveDongRule = {
  required: true,
  type: "number" as const,
  transform: positiveDong,
  message: "Nhập số đồng nguyên lớn hơn 0, ví dụ 50000 hoặc 50.000."
};

type DongInputProps = Pick<InputNumberProps, "id" | "status" | "disabled" | "readOnly" | "controls" | "step" | "style" | "addonAfter" | "placeholder"> & {
  value?: string | null;
  onChange?: (text: string) => void;
};

// Keep the original text in the form. InputNumber's numeric onChange can skip
// invalid edits or clamp a cleared field to its minimum on blur.
export function DongInput({ value, onChange, controls = true, ...props }: DongInputProps) {
  const amount = parseDong(value);
  const canStep = amount !== null && !props.readOnly;
  return (
    <InputNumber<number | "">
      {...props}
      inputMode="numeric"
      keyboard={canStep}
      controls={canStep && controls}
      min={0}
      precision={0}
      value={amount}
      parser={(input) => parseDong(input) ?? ""}
      formatter={(number, info) => {
        if (info.userTyping) return info.input;
        return number == null || number === "" ? value ?? "" : dong.format(Number(number));
      }}
      onInput={onChange}
      onStep={(number) => onChange?.(String(number))}
    />
  );
}

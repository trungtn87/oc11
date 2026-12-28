import { Input, Typography } from "antd";
import { parseQuantity } from "./quantity";

export function recipeQuantity(text?: string) {
  return parseQuantity(text, 0.000001);
}

export function invalidQuantity(row: { quantity?: string }) {
  return recipeQuantity(row.quantity) === null;
}

export function requireRecipeQuantity(text?: string) {
  const quantity = recipeQuantity(text);
  if (quantity === null) throw new Error("Nhập số lượng từ 0,000001.");
  return quantity;
}

type Props = {
  label: string;
  value?: string;
  onChange: (text: string) => void;
};

export function RecipeQuantityInput({ label, value, onChange }: Props) {
  const invalid = value !== undefined && recipeQuantity(value) === null;
  return (
    <>
      <Input
        aria-label={label}
        aria-invalid={invalid}
        inputMode="decimal"
        placeholder="Ví dụ 0,15"
        status={invalid ? "error" : undefined}
        value={value ?? ""}
        onChange={event => onChange(event.target.value)}
      />
      {invalid && <Typography.Text type="danger">Nhập số từ 0,000001.</Typography.Text>}
    </>
  );
}

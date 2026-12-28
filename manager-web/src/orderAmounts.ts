import { parseQuantity, quantityText } from "./quantity";

export function orderQuantity(value?: number | string) {
  // Keep saved quantities unchanged. Enforce the entry minimum on typed text.
  if (typeof value === "number") return value > 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
  return parseQuantity(value, 0.001);
}

// Shift only the whole part so 1.001 minus one stays exactly 0.001.
export function stepQuantity(quantity: number | null, step: 1 | -1) {
  if (quantity === null) return null;
  if (step === -1 && quantity <= 1) return 0;
  const [whole, fraction] = quantityText.format(quantity).split(".");
  const result = String(Number(whole) + step) + (fraction ? "." + fraction : "");
  return orderQuantity(result);
}

// Match sales.py and purchase_receipts.py: multiply the decimal quantity
// by the integer price and round half up before adding lines. For example,
// 1.001 * 100500 in binary floating point falls just below 100600.5.
export function lineTotal(quantity: number | null, unitPrice: number | null) {
  if (quantity === null || unitPrice === null || !Number.isSafeInteger(unitPrice)) return null;
  const [mantissa, exponent = "0"] = String(quantity).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const scale = fraction.length - Number(exponent);
  const product = BigInt(whole + fraction) * BigInt(unitPrice);
  const divisor = 10n ** BigInt(Math.max(0, scale));
  const rounded = scale < 0
    ? product * 10n ** BigInt(-scale)
    : (product + divisor / 2n) / divisor;
  return rounded <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rounded) : null;
}

export function addDong(left: number | null, right: number | null) {
  if (left === null || right === null) return null;
  const sum = left + right;
  return Number.isSafeInteger(sum) ? sum : null;
}

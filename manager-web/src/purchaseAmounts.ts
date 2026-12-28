import { parseQuantity } from "./quantity";

export function purchaseQuantity(value?: number | string) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  const quantity = parseQuantity(value);
  return quantity !== null && quantity >= 0.001 ? quantity : null;
}

// Match prepare_items in purchase_receipts.py: multiply the decimal quantity
// by the integer price and round half up before adding lines. For example,
// 1.001 * 100500 in binary floating point falls just below 100600.5.
export function purchaseLineTotal(quantity: number | null, unitPrice: number | null) {
  if (quantity === null || unitPrice === null) return null;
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

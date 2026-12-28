// Existing receipts already contain a numeric quantity. For typed quantities,
// both separators are decimal points. Thousands separators are not allowed.
export function purchaseQuantity(value?: number | string) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  const text = value?.trim().replace(",", ".");
  if (!text || !/^(?:\d+|\d*\.\d+)$/.test(text)) return null;
  const quantity = Number(text);
  if (quantity < 0.001 || quantity > Number.MAX_SAFE_INTEGER) return null;
  // Do not silently round a pasted quantity to a different number.
  const [whole, fraction = ""] = text.split(".");
  const decimal = fraction.replace(/0+$/, "");
  const normalized = (whole.replace(/^0+/, "") || "0") + (decimal ? "." + decimal : "");
  return String(quantity) === normalized ? quantity : null;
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

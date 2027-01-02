import { parseQuantity, quantityText } from "./quantity";
import type { SaleOrder } from "./types";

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


export function groupOrderItems(items: SaleOrder["items"]): SaleOrder["items"] {
  const normalizeText = (value: string | null | undefined) =>
    (value ?? "").trim().replace(/\s+/g, " ");
  const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const grouped = new Map<string, SaleOrder["items"][number]>();
  for (const item of items) {
    // Match backend group_cashier_items: merge rows with identical dish, option,
    // unit, unit price, note, and surcharges (ignoring surcharge order).
    const sortedExtras = [...item.surcharges].sort((a, b) =>
      compareText(normalizeText(a.name), normalizeText(b.name)) || a.amount - b.amount
    );
    const key = JSON.stringify([
      item.menu_item_id,
      item.menu_item_option_id,
      normalizeText(item.item_name_snapshot),
      normalizeText(item.option_name_snapshot),
      normalizeText(item.unit_name_snapshot),
      item.unit_price,
      normalizeText(item.note),
      sortedExtras.map((extra) => [normalizeText(extra.name), extra.amount])
    ]);
    const previous = grouped.get(key);
    grouped.set(key, previous
      ? { ...previous,
          quantity: Number((previous.quantity + item.quantity).toFixed(6)),
          line_total: previous.line_total + item.line_total,
          surcharge_total: previous.surcharge_total + item.surcharge_total,
          total_with_surcharges: previous.total_with_surcharges + item.total_with_surcharges,
          surcharges: previous.surcharges.map((extra, index) => ({
            ...extra,
            amount: extra.amount + sortedExtras[index].amount
          })) }
      : { ...item, surcharges: sortedExtras });
  }
  return [...grouped.values()];
}

// Use decimal notation even for small quantities that String() writes as 1e-7.
export const quantityText = new Intl.NumberFormat("en", {
  useGrouping: false,
  maximumSignificantDigits: 17
});

// Typed quantities are non-negative. Both separators are decimal points,
// never thousands separators. Each form applies its own minimum.
export function parseQuantity(value?: string, minimum = 0) {
  const text = value?.trim().replace(",", ".");
  if (!text || !/^(?:\d+|\d*\.\d+)$/.test(text)) return null;
  const quantity = Number(text);
  if (quantity < minimum || quantity > Number.MAX_SAFE_INTEGER) return null;
  // Do not silently round a pasted quantity to a different number.
  const [whole, fraction = ""] = text.split(".");
  const decimal = fraction.replace(/0+$/, "");
  const normalized = (whole.replace(/^0+/, "") || "0") + (decimal ? "." + decimal : "");
  return quantityText.format(quantity) === normalized ? quantity : null;
}

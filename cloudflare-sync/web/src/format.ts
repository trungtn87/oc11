export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmtVnd(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "Chưa đủ dữ liệu";
  }
  return `${Math.round(Number(value)).toLocaleString("vi-VN")} đ`;
}

export function fmtQty(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  const num = Number(value);
  return num.toLocaleString("vi-VN", { maximumFractionDigits: 3 });
}

export function fmtDate(day: string | null | undefined): string {
  if (!day) return "—";
  const d = day.slice(0, 10);
  const parts = d.split("-");
  if (parts.length !== 3) return day;
  return `${parts[2]}/${parts[1]}`;
}

export function fmtDateTime(value: string | null | undefined): string {
  if (!value) return "Chưa có";
  const clean = value.replace("T", " ").replace(/\.\d+$/, "");
  const [datePart, timePart] = clean.split(" ");
  if (!datePart) return clean;
  const [y, m, d] = datePart.split("-");
  if (!y || !m || !d) return clean;
  return timePart ? `${d}/${m} ${timePart.slice(0, 5)}` : `${d}/${m}/${y}`;
}

export function vnToday(): string {
  const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return vn.toISOString().slice(0, 10);
}

export function addDays(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

export function vnFold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .trim();
}

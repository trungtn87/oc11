const VIETNAM_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * Current Vietnam wall-clock time formatted as naive ISO-8601 with microseconds,
 * matching backend/app/business_time.py:vietnam_now().
 */
export function vietnamNow(date: Date = new Date()): string {
  const vn = new Date(date.getTime() + VIETNAM_OFFSET_MS);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const ms = String(vn.getUTCMilliseconds()).padStart(3, "0") + "000";
  return `${vn.getUTCFullYear()}-${pad(vn.getUTCMonth() + 1)}-${pad(vn.getUTCDate())}T${pad(vn.getUTCHours())}:${pad(vn.getUTCMinutes())}:${pad(vn.getUTCSeconds())}.${ms}`;
}

/**
 * Convert an ISO-8601 timestamp string to Vietnam naive ISO format.
 */
export function normalizeVietnamTime(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasZone = /([zZ]|[+-]\d{2}:\d{2})$/.test(trimmed);
  if (hasZone) {
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    return vietnamNow(parsed);
  }
  const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?$/);
  if (!m) return null;
  const datePart = m[1];
  const hh = m[2] ?? "00";
  const mm = m[3] ?? "00";
  if (m[4] === undefined) {
    return `${datePart}T${hh}:${mm}`;
  }
  return `${datePart}T${hh}:${mm}:${m[4]}${m[5] ?? ""}`;
}

export function dayKeyYmd(timestamp: string): string {
  return timestamp.slice(0, 10).replace(/-/g, "");
}

export function businessDayFromTimestamp(timestamp: string, cutoff = "00:00"): string {
  const datePart = timestamp.slice(0, 10);
  const timePart = timestamp.slice(11, 16) || "00:00";
  if (cutoff !== "00:00" && /^\d{2}:\d{2}$/.test(cutoff) && timePart < cutoff) {
    const [y, m, d] = datePart.split("-").map(Number);
    const prev = new Date(Date.UTC(y, m - 1, d - 1));
    return prev.toISOString().slice(0, 10);
  }
  return datePart;
}

export function unixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

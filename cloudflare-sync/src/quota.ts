/**
 * Quota-Aware tracking for Cloudflare D1 Free Tier.
 * Limits reset daily at 00:00 UTC (07:00 Vietnam time).
 *   - rows_written: 100,000 / day
 *   - rows_read:  5,000,000 / day
 *   - storage:       500 MB / DB
 *
 * Usage counters are accumulated per isolate and flushed to `d1_quota_daily`
 * at most every 5 minutes or when pending delta reaches 250 writes / 25,000 reads,
 * so telemetry itself never burns quota.
 */

export const D1_FREE_ROWS_WRITTEN_LIMIT = 100_000;
export const D1_FREE_ROWS_READ_LIMIT = 5_000_000;
export const D1_FREE_STORAGE_LIMIT_BYTES = 500 * 1024 * 1024;

export type QuotaMode = "NORMAL" | "CONSERVE" | "PROTECT";

export interface QuotaStatus {
  utc_day: string;
  mode: QuotaMode;
  rows_read_est: number;
  rows_written_est: number;
  rows_read_limit: number;
  rows_written_limit: number;
  read_pct: number;
  write_pct: number;
  worker_requests: number;
  push_ops: number;
  skipped_unchanged: number;
  deferred_ops: number;
  resets_at_utc: string;
  updated_at: string | null;
}

const FLUSH_INTERVAL_MS = 5 * 60 * 1000;
const FLUSH_WRITE_THRESHOLD = 250;
const FLUSH_READ_THRESHOLD = 25_000;
const STATUS_CACHE_TTL_MS = 60 * 1000;

interface PendingCounters {
  utcDay: string;
  rowsRead: number;
  rowsWritten: number;
  workerRequests: number;
  pushOps: number;
  skippedUnchanged: number;
  deferredOps: number;
  lastFlushMs: number;
}

const pending: PendingCounters = {
  utcDay: "",
  rowsRead: 0,
  rowsWritten: 0,
  workerRequests: 0,
  pushOps: 0,
  skippedUnchanged: 0,
  deferredOps: 0,
  lastFlushMs: 0,
};

let cachedStatus: { fetchedAtMs: number; status: QuotaStatus } | null = null;

export function currentUtcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function nextUtcResetIso(utcDay: string): string {
  const [y, m, d] = utcDay.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1, 0, 0, 0)).toISOString();
}

export function computeQuotaMode(rowsWritten: number, rowsRead: number): QuotaMode {
  const writePct = (rowsWritten / D1_FREE_ROWS_WRITTEN_LIMIT) * 100;
  const readPct = (rowsRead / D1_FREE_ROWS_READ_LIMIT) * 100;
  const maxPct = Math.max(writePct, readPct);
  if (maxPct >= 85) return "PROTECT";
  if (maxPct >= 50) return "CONSERVE";
  return "NORMAL";
}

function resetPendingIfNewDay(day: string): void {
  if (pending.utcDay !== day) {
    pending.utcDay = day;
    pending.rowsRead = 0;
    pending.rowsWritten = 0;
    pending.workerRequests = 0;
    pending.pushOps = 0;
    pending.skippedUnchanged = 0;
    pending.deferredOps = 0;
    pending.lastFlushMs = 0;
    cachedStatus = null;
  }
}

export function resetQuotaStateForTest(): void {
  pending.utcDay = "";
  pending.rowsRead = 0;
  pending.rowsWritten = 0;
  pending.workerRequests = 0;
  pending.pushOps = 0;
  pending.skippedUnchanged = 0;
  pending.deferredOps = 0;
  pending.lastFlushMs = 0;
  cachedStatus = null;
}

export function trackD1Usage(
  db: D1Database,
  ctx: ExecutionContext | null,
  delta: {
    rowsRead?: number;
    rowsWritten?: number;
    workerRequests?: number;
    pushOps?: number;
    skippedUnchanged?: number;
    deferredOps?: number;
  },
  forceFlush = false,
): void {
  const nowMs = Date.now();
  const day = currentUtcDay(new Date(nowMs));
  resetPendingIfNewDay(day);

  pending.rowsRead += Math.max(0, Math.round(delta.rowsRead ?? 0));
  pending.rowsWritten += Math.max(0, Math.round(delta.rowsWritten ?? 0));
  pending.workerRequests += Math.max(0, Math.round(delta.workerRequests ?? 0));
  pending.pushOps += Math.max(0, Math.round(delta.pushOps ?? 0));
  pending.skippedUnchanged += Math.max(0, Math.round(delta.skippedUnchanged ?? 0));
  pending.deferredOps += Math.max(0, Math.round(delta.deferredOps ?? 0));

  const hasData =
    pending.rowsRead > 0 ||
    pending.rowsWritten > 0 ||
    pending.workerRequests > 0 ||
    pending.pushOps > 0 ||
    pending.skippedUnchanged > 0 ||
    pending.deferredOps > 0;
  if (!hasData) return;

  const shouldFlush =
    forceFlush ||
    pending.rowsWritten >= FLUSH_WRITE_THRESHOLD ||
    pending.rowsRead >= FLUSH_READ_THRESHOLD ||
    pending.lastFlushMs === 0 ||
    nowMs - pending.lastFlushMs >= FLUSH_INTERVAL_MS;

  if (!shouldFlush) return;

  const snap = {
    utcDay: day,
    rowsRead: pending.rowsRead,
    rowsWritten: pending.rowsWritten,
    workerRequests: pending.workerRequests,
    pushOps: pending.pushOps,
    skippedUnchanged: pending.skippedUnchanged,
    deferredOps: pending.deferredOps,
  };
  pending.rowsRead = 0;
  pending.rowsWritten = 0;
  pending.workerRequests = 0;
  pending.pushOps = 0;
  pending.skippedUnchanged = 0;
  pending.deferredOps = 0;
  pending.lastFlushMs = nowMs;
  cachedStatus = null;

  const promise = db
    .prepare(
      `INSERT INTO d1_quota_daily (
        utc_day, rows_read_est, rows_written_est, worker_requests,
        push_ops, skipped_unchanged, deferred_ops, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(utc_day) DO UPDATE SET
        rows_read_est = rows_read_est + excluded.rows_read_est,
        rows_written_est = rows_written_est + excluded.rows_written_est,
        worker_requests = worker_requests + excluded.worker_requests,
        push_ops = push_ops + excluded.push_ops,
        skipped_unchanged = skipped_unchanged + excluded.skipped_unchanged,
        deferred_ops = deferred_ops + excluded.deferred_ops,
        updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(
      snap.utcDay,
      snap.rowsRead,
      snap.rowsWritten,
      snap.workerRequests,
      snap.pushOps,
      snap.skippedUnchanged,
      snap.deferredOps,
    )
    .run()
    .catch(() => {});

  if (ctx) {
    ctx.waitUntil(promise);
  }
}

export async function getQuotaStatus(db: D1Database, bypassCache = false): Promise<QuotaStatus> {
  const nowMs = Date.now();
  const day = currentUtcDay(new Date(nowMs));
  resetPendingIfNewDay(day);

  if (!bypassCache && cachedStatus && nowMs - cachedStatus.fetchedAtMs < STATUS_CACHE_TTL_MS && cachedStatus.status.utc_day === day) {
    const base = cachedStatus.status;
    const rowsRead = base.rows_read_est + pending.rowsRead;
    const rowsWritten = base.rows_written_est + pending.rowsWritten;
    return {
      ...base,
      rows_read_est: rowsRead,
      rows_written_est: rowsWritten,
      read_pct: Math.round((rowsRead / D1_FREE_ROWS_READ_LIMIT) * 1000) / 10,
      write_pct: Math.round((rowsWritten / D1_FREE_ROWS_WRITTEN_LIMIT) * 1000) / 10,
      worker_requests: base.worker_requests + pending.workerRequests,
      push_ops: base.push_ops + pending.pushOps,
      skipped_unchanged: base.skipped_unchanged + pending.skippedUnchanged,
      deferred_ops: base.deferred_ops + pending.deferredOps,
      mode: computeQuotaMode(rowsWritten, rowsRead),
    };
  }

  let row: Record<string, unknown> | null = null;
  try {
    row = await db
      .prepare(
        `SELECT utc_day, rows_read_est, rows_written_est, worker_requests,
                push_ops, skipped_unchanged, deferred_ops, updated_at
         FROM d1_quota_daily WHERE utc_day = ?`,
      )
      .bind(day)
      .first<Record<string, unknown>>();
  } catch {
    // Table may not exist yet before migration 004
    row = null;
  }

  const baseStatus: QuotaStatus = {
    utc_day: day,
    mode: "NORMAL",
    rows_read_est: Number(row?.rows_read_est ?? 0),
    rows_written_est: Number(row?.rows_written_est ?? 0),
    rows_read_limit: D1_FREE_ROWS_READ_LIMIT,
    rows_written_limit: D1_FREE_ROWS_WRITTEN_LIMIT,
    read_pct: 0,
    write_pct: 0,
    worker_requests: Number(row?.worker_requests ?? 0),
    push_ops: Number(row?.push_ops ?? 0),
    skipped_unchanged: Number(row?.skipped_unchanged ?? 0),
    deferred_ops: Number(row?.deferred_ops ?? 0),
    resets_at_utc: nextUtcResetIso(day),
    updated_at: row?.updated_at ? String(row.updated_at) : null,
  };
  cachedStatus = { fetchedAtMs: nowMs, status: baseStatus };

  const totalRead = baseStatus.rows_read_est + pending.rowsRead;
  const totalWritten = baseStatus.rows_written_est + pending.rowsWritten;
  return {
    ...baseStatus,
    rows_read_est: totalRead,
    rows_written_est: totalWritten,
    read_pct: Math.round((totalRead / D1_FREE_ROWS_READ_LIMIT) * 1000) / 10,
    write_pct: Math.round((totalWritten / D1_FREE_ROWS_WRITTEN_LIMIT) * 1000) / 10,
    worker_requests: baseStatus.worker_requests + pending.workerRequests,
    push_ops: baseStatus.push_ops + pending.pushOps,
    skipped_unchanged: baseStatus.skipped_unchanged + pending.skippedUnchanged,
    deferred_ops: baseStatus.deferred_ops + pending.deferredOps,
    mode: computeQuotaMode(totalWritten, totalRead),
  };
}

export function extractMetaRows(meta: D1Meta | undefined): { rowsRead: number; rowsWritten: number } {
  return {
    rowsRead: Number(meta?.rows_read ?? 0),
    rowsWritten: Number(meta?.rows_written ?? 0),
  };
}

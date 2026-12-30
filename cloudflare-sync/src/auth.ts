import { sha256Hex, timingSafeEqualStr } from "./hash";
import { ApiError, type DeviceRole, type Env, type SyncDevice } from "./types";

const DEVICE_LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts) return 0;
  const iso = ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export async function authenticateDevice(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  allowedRoles?: ReadonlyArray<DeviceRole>,
): Promise<SyncDevice> {
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) {
    throw new ApiError(401, "Thiếu token xác thực thiết bị.");
  }
  const token = auth.slice(7).trim();
  if (!token || token.length < 32) {
    throw new ApiError(401, "Token thiết bị không hợp lệ.");
  }
  const tokenHash = await sha256Hex(token);
  const device = await env.DB.prepare(
    `SELECT device_id, role, name, token_hash, status, created_at, last_seen_at
     FROM sync_devices
     WHERE token_hash = ? AND status = 'ACTIVE'`,
  )
    .bind(tokenHash)
    .first<SyncDevice>();

  if (!device) {
    throw new ApiError(401, "Thiết bị chưa được cấp quyền hoặc đã bị ngắt kết nối.");
  }
  if (allowedRoles && !allowedRoles.includes(device.role)) {
    throw new ApiError(403, "Thiết bị không có quyền thực hiện thao tác này.");
  }

  // Throttle last_seen_at writes to at most once every 5 minutes to protect D1 rows_written
  const lastSeenMs = parseSqliteUtcMs(device.last_seen_at);
  if (Date.now() - lastSeenMs >= DEVICE_LAST_SEEN_THROTTLE_MS) {
    ctx.waitUntil(
      env.DB.prepare("UPDATE sync_devices SET last_seen_at = CURRENT_TIMESTAMP WHERE device_id = ?")
        .bind(device.device_id)
        .run()
        .catch(() => {}),
    );
  }
  return device;
}

export async function authenticateBootstrapOrPos(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<{ via: "BOOTSTRAP" | "POS_NODE"; device?: SyncDevice }> {
  const secretHeader = request.headers.get("x-oc11-bootstrap-secret");
  if (secretHeader && env.BOOTSTRAP_ADMIN_SECRET) {
    if (timingSafeEqualStr(secretHeader, env.BOOTSTRAP_ADMIN_SECRET)) {
      return { via: "BOOTSTRAP" };
    }
    throw new ApiError(401, "Bootstrap secret không đúng.");
  }
  const device = await authenticateDevice(request, env, ctx, ["POS_NODE", "MANAGER_WEB"]);
  return { via: "POS_NODE", device };
}

export function shouldRecordSyncHistory(entry: {
  step: string;
  httpStatus: number;
  receivedCount: number;
}): boolean {
  if (entry.receivedCount > 0 || entry.httpStatus >= 400) return true;
  if (entry.step.startsWith("purchase/") || entry.step.startsWith("stocktake/") || entry.step.startsWith("transfer/")) return true;
  if (entry.step === "snapshot" || entry.step === "reconcile" || entry.step === "compact") return true;
  return false;
}

export function recordSyncHistory(
  db: D1Database,
  ctx: ExecutionContext,
  entry: {
    runId: string;
    deviceId: string;
    step: string;
    httpStatus: number;
    elapsedMs: number;
    receivedCount: number;
    error?: string | null;
  },
): void {
  if (!shouldRecordSyncHistory(entry)) return;
  ctx.waitUntil(
    db
      .prepare(
        `INSERT INTO sync_history (run_id, device_id, step, http_status, elapsed_ms, received_count, error)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.runId.slice(0, 32),
        entry.deviceId.slice(0, 40),
        entry.step.slice(0, 64),
        entry.httpStatus,
        Math.max(0, Math.round(entry.elapsedMs)),
        Math.max(0, entry.receivedCount),
        entry.error ? entry.error.slice(0, 300) : null,
      )
      .run()
      .catch(() => {}),
  );
}

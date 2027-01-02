import { authenticateBootstrapOrPos } from "./auth";
import { randomHex, randomTokenUrlSafe, sha256Hex } from "./hash";
import { getStoreId, jsonResponse, readJsonBody } from "./http";
import { unixSeconds } from "./time";
import { ApiError, type Env } from "./types";

const TICKET_TTL_SECONDS = 120;

export async function handleRegisterPos(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  await authenticateBootstrapOrPos(request, env, ctx);
  const body = await readJsonBody<{ name?: string; device_id?: string }>(request, 16_384);
  const name = (body.name ?? "Máy thu ngân POS").trim().slice(0, 64) || "Máy thu ngân POS";
  const deviceId =
    (body.device_id ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) ||
    `pos-${randomHex(4)}`;
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);

  await env.DB.prepare(
    `INSERT INTO sync_devices (device_id, role, name, token_hash, status)
     VALUES (?, 'POS_NODE', ?, ?, 'ACTIVE')
     ON CONFLICT(device_id) DO UPDATE SET
       name = excluded.name,
       token_hash = excluded.token_hash,
       status = 'ACTIVE',
       role = 'POS_NODE'`,
  )
    .bind(deviceId, name, tokenHash)
    .run();

  const storeId = await getStoreId(env.DB);
  return jsonResponse(
    {
      device_id: deviceId,
      role: "POS_NODE",
      name,
      store_id: storeId,
      token,
    },
    201,
  );
}

export async function buildDeviceStatus(env: Env, origin: string) {
  const storeId = await getStoreId(env.DB);
  const now = unixSeconds();

  const [ticketsRes, devicesRes, historyRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ticket, pending_device_id, pending_model, pending_token_hash, approved, expires_at
       FROM sync_pair_tickets
       WHERE expires_at > ? AND approved = 0
       ORDER BY created_at DESC LIMIT 1`,
    ).bind(now),
    env.DB.prepare(
      `SELECT device_id, role, name, token_hash, status, last_seen_at
       FROM sync_devices
       WHERE status = 'ACTIVE' AND role = 'ANDROID_PURCHASE'
       ORDER BY created_at DESC`,
    ),
    env.DB.prepare(
      `SELECT run_id, device_id, step, http_status, elapsed_ms, received_count, error, created_at
       FROM sync_history
       ORDER BY id DESC LIMIT 20`,
    ),
  ]);

  const activeTicket = ((ticketsRes.results ?? []) as Array<Record<string, unknown>>)[0] ?? null;
  const devicesMap: Record<string, string> = {};
  for (const d of (devicesRes.results ?? []) as Array<Record<string, unknown>>) {
    devicesMap[String(d.token_hash)] = String(d.name);
  }

  const history = ((historyRes.results ?? []) as Array<Record<string, unknown>>).map((h) => ({
    time: String(h.created_at).replace(" ", "T"),
    run: String(h.run_id),
    device: String(h.device_id).slice(0, 12),
    pc: storeId,
    step: String(h.step),
    http: Number(h.http_status),
    ms: Number(h.elapsed_ms),
    received: Number(h.received_count),
    ...(h.error ? { error: String(h.error) } : {}),
  }));

  const storeName = env.STORE_NAME ?? "Quán Ốc 11";
  const qr = activeTicket
    ? {
        mode: "cloud",
        url: origin,
        pc: storeId,
        name: storeName,
        ticket: String(activeTicket.ticket),
        ips: [] as string[],
      }
    : null;

  const pending =
    activeTicket && activeTicket.pending_token_hash
      ? {
          id: String(activeTicket.pending_token_hash),
          model: String(activeTicket.pending_model ?? "Android"),
        }
      : null;

  return {
    mode: "cloud",
    name: storeName,
    pc: storeId,
    seconds: activeTicket ? Math.max(0, Number(activeTicket.expires_at) - now) : 0,
    mdns: true,
    qr,
    pending,
    devices: devicesMap,
    history,
  };
}

export async function runAdminDeviceAction(
  action: string,
  identifier: string,
  env: Env,
  origin: string,
): Promise<Record<string, unknown>> {
  const now = unixSeconds();

  if (action === "new") {
    const ticket = randomTokenUrlSafe(24);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sync_pair_tickets WHERE expires_at <= ? OR approved = 0").bind(now),
      env.DB.prepare(
        "INSERT INTO sync_pair_tickets (ticket, role, expires_at) VALUES (?, 'ANDROID_PURCHASE', ?)",
      ).bind(ticket, now + TICKET_TTL_SECONDS),
    ]);
  } else if (action === "cancel") {
    await env.DB.prepare("DELETE FROM sync_pair_tickets WHERE approved = 0").run();
  } else if (action === "approve") {
    if (!identifier) {
      throw new ApiError(422, "Thiếu mã yêu cầu duyệt thiết bị.");
    }
    const ticket = await env.DB.prepare(
      `SELECT ticket, pending_device_id, pending_model, pending_token_hash, expires_at
       FROM sync_pair_tickets
       WHERE pending_token_hash = ? AND approved = 0 AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(identifier, now)
      .first<{
        ticket: string;
        pending_device_id: string | null;
        pending_model: string | null;
        pending_token_hash: string;
        expires_at: number;
      }>();
    if (!ticket) {
      throw new ApiError(409, "Yêu cầu ghép đã hết hạn.");
    }
    const deviceId = ticket.pending_device_id ?? `and-${identifier.slice(0, 12)}`;
    const model = ticket.pending_model ?? "Android";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sync_devices (device_id, role, name, token_hash, status)
         VALUES (?, 'ANDROID_PURCHASE', ?, ?, 'ACTIVE')
         ON CONFLICT(device_id) DO UPDATE SET
           name = excluded.name,
           token_hash = excluded.token_hash,
           status = 'ACTIVE'`,
      ).bind(deviceId, model, ticket.pending_token_hash),
      env.DB.prepare("UPDATE sync_pair_tickets SET approved = 1 WHERE ticket = ?").bind(
        ticket.ticket,
      ),
    ]);
  } else if (action === "revoke") {
    if (!identifier) {
      throw new ApiError(422, "Thiếu mã thiết bị cần ngắt kết nối.");
    }
    await env.DB.prepare(
      "UPDATE sync_devices SET status = 'REVOKED' WHERE token_hash = ? OR device_id = ?",
    )
      .bind(identifier, identifier)
      .run();
  } else if (action !== "status") {
    throw new ApiError(404, "Không tìm thấy thao tác quản trị.");
  }

  return await buildDeviceStatus(env, origin);
}

export async function handleAdminDevices(
  action: string,
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  await authenticateBootstrapOrPos(request, env, ctx);
  const url = new URL(request.url);
  const identifier = (url.searchParams.get("identifier") ?? "").trim();
  const origin = `${url.protocol}//${url.host}`;
  return jsonResponse(await runAdminDeviceAction(action, identifier, env, origin));
}

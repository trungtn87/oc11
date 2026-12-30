import { authenticateBootstrapOrPos } from "./auth";
import {
  hashPasswordPbkdf2,
  randomTokenUrlSafe,
  sha256Hex,
  verifyPasswordPbkdf2,
} from "./hash";
import { jsonResponse, readJsonBody } from "./http";
import { unixSeconds } from "./time";
import { ApiError, type CloudManagerUser, type Env } from "./types";

const SESSION_COOKIE = "oc11_mgr_session";
const SESSION_TTL_SECONDS = 43_200; // 12 hours
const SESSION_LAST_SEEN_THROTTLE_MS = 15 * 60 * 1000; // 15 minutes to protect D1 rows_written
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_WINDOW_SECONDS = 900; // 15 minutes

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts) return 0;
  const iso = ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function buildSessionCookie(token: string, request: Request, maxAge: number): string {
  const isHttps = new URL(request.url).protocol === "https:";
  const secure = isHttps ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function clientIpKey(request: Request): string {
  const ip =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown";
  return `mgr:${ip.slice(0, 80)}`;
}

export function requireManagerCsrf(request: Request): void {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

  if (request.headers.get("x-oc11-manager") !== "1") {
    throw new ApiError(403, "Thiếu header bảo vệ thao tác (X-OC11-Manager).");
  }
  const origin = request.headers.get("origin");
  if (origin) {
    const expected = new URL(request.url).origin;
    if (origin !== expected) {
      throw new ApiError(403, "Nguồn gửi yêu cầu không hợp lệ.");
    }
  }
}

export async function authenticateManagerSession(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<CloudManagerUser> {
  const token = parseCookie(request.headers.get("cookie"), SESSION_COOKIE);
  if (!token || token.length < 24) {
    throw new ApiError(401, "Vui lòng đăng nhập Manager Online.");
  }
  const tokenHash = await sha256Hex(token);
  const now = unixSeconds();

  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, s.last_seen_at
     FROM cloud_manager_sessions s
     JOIN cloud_manager_users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1
     LIMIT 1`,
  )
    .bind(tokenHash, now)
    .first<CloudManagerUser & { last_seen_at?: string | null }>();

  if (!row) {
    throw new ApiError(401, "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.");
  }

  const lastSeenMs = parseSqliteUtcMs(row.last_seen_at);
  if (Date.now() - lastSeenMs >= SESSION_LAST_SEEN_THROTTLE_MS) {
    ctx.waitUntil(
      env.DB.prepare(
        "UPDATE cloud_manager_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE token_hash = ?",
      )
        .bind(tokenHash)
        .run()
        .catch(() => {}),
    );
  }
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    role: row.role,
  };
}

export async function handleManagerBootstrap(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  await authenticateBootstrapOrPos(request, env, ctx);
  const body = await readJsonBody<{
    username?: string;
    display_name?: string;
    password?: string;
    role?: string;
  }>(request, 16_384);

  const username = (body.username ?? "").trim().toLowerCase();
  const displayName = (body.display_name ?? "Chủ quán").trim().slice(0, 80);
  const password = body.password ?? "";
  const role = body.role === "MANAGER" ? "MANAGER" : "OWNER";

  if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
    throw new ApiError(422, "Tên đăng nhập chỉ gồm chữ thường, số, dấu chấm/gạch (3–40 ký tự).");
  }
  if (password.length < 8 || password.length > 128) {
    throw new ApiError(422, "Mật khẩu phải từ 8 đến 128 ký tự.");
  }

  const passwordHash = await hashPasswordPbkdf2(password);
  await env.DB.prepare(
    `INSERT INTO cloud_manager_users (username, display_name, role, password_hash, is_active)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(username) DO UPDATE SET
       display_name = excluded.display_name,
       role = excluded.role,
       password_hash = excluded.password_hash,
       is_active = 1,
       updated_at = CURRENT_TIMESTAMP`,
  )
    .bind(username, displayName, role, passwordHash)
    .run();

  return jsonResponse({ ok: true, username, display_name: displayName, role }, 201);
}

export async function handleManagerLogin(request: Request, env: Env): Promise<Response> {
  const ipKey = clientIpKey(request);
  const now = unixSeconds();

  const failure = await env.DB.prepare(
    "SELECT attempts, expires_at FROM login_failures WHERE host = ?",
  )
    .bind(ipKey)
    .first<{ attempts: number; expires_at: number }>();

  if (failure && failure.expires_at > now && failure.attempts >= MAX_LOGIN_ATTEMPTS) {
    const mins = Math.max(1, Math.ceil((failure.expires_at - now) / 60));
    throw new ApiError(429, `Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${mins} phút.`);
  }

  const body = await readJsonBody<{ username?: string; password?: string }>(request, 16_384);
  const username = (body.username ?? "").trim().toLowerCase();
  const password = body.password ?? "";
  if (!username || !password) {
    throw new ApiError(422, "Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.");
  }

  const user = await env.DB.prepare(
    `SELECT id, username, display_name, role, password_hash, is_active
     FROM cloud_manager_users
     WHERE username = ? LIMIT 1`,
  )
    .bind(username)
    .first<CloudManagerUser & { password_hash: string; is_active: number }>();

  const valid =
    user !== null &&
    user.is_active === 1 &&
    (await verifyPasswordPbkdf2(password, user.password_hash));

  if (!valid || !user) {
    const nextAttempts = failure && failure.expires_at > now ? failure.attempts + 1 : 1;
    await env.DB.prepare(
      `INSERT INTO login_failures (host, attempts, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(host) DO UPDATE SET
         attempts = excluded.attempts,
         expires_at = excluded.expires_at`,
    )
      .bind(ipKey, nextAttempts, now + LOCKOUT_WINDOW_SECONDS)
      .run();
    throw new ApiError(401, "Tên đăng nhập hoặc mật khẩu không đúng.");
  }

  const sessionToken = randomTokenUrlSafe(32);
  const tokenHash = await sha256Hex(sessionToken);
  const ua = (request.headers.get("user-agent") ?? "").slice(0, 200);

  await env.DB.batch([
    env.DB.prepare("DELETE FROM login_failures WHERE host = ?").bind(ipKey),
    env.DB.prepare("DELETE FROM cloud_manager_sessions WHERE expires_at <= ?").bind(now),
    env.DB.prepare(
      `INSERT INTO cloud_manager_sessions (token_hash, user_id, expires_at, user_agent)
       VALUES (?, ?, ?, ?)`,
    ).bind(tokenHash, user.id, now + SESSION_TTL_SECONDS, ua),
  ]);

  return jsonResponse(
    {
      authenticated: true,
      user: {
        id: user.id,
        username: user.username,
        display_name: user.display_name,
        role: user.role,
      },
      store_name: env.STORE_NAME ?? "Quán Ốc 11",
    },
    200,
    { "Set-Cookie": buildSessionCookie(sessionToken, request, SESSION_TTL_SECONDS) },
  );
}

export async function handleManagerLogout(request: Request, env: Env): Promise<Response> {
  const token = parseCookie(request.headers.get("cookie"), SESSION_COOKIE);
  if (token) {
    const tokenHash = await sha256Hex(token);
    await env.DB.prepare("DELETE FROM cloud_manager_sessions WHERE token_hash = ?")
      .bind(tokenHash)
      .run();
  }
  return jsonResponse(
    { authenticated: false },
    200,
    { "Set-Cookie": buildSessionCookie("", request, 0) },
  );
}

export async function handleManagerMe(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const user = await authenticateManagerSession(request, env, ctx);
  return jsonResponse({
    authenticated: true,
    user,
    store_name: env.STORE_NAME ?? "Quán Ốc 11",
  });
}

export async function handleManagerChangePassword(
  request: Request,
  env: Env,
  user: CloudManagerUser,
): Promise<Response> {
  const body = await readJsonBody<{ current_password?: string; new_password?: string }>(
    request,
    16_384,
  );
  const currentPassword = body.current_password ?? "";
  const newPassword = body.new_password ?? "";

  if (!currentPassword || newPassword.length < 8 || newPassword.length > 128) {
    throw new ApiError(422, "Mật khẩu mới phải từ 8 đến 128 ký tự.");
  }

  const row = await env.DB.prepare(
    "SELECT password_hash FROM cloud_manager_users WHERE id = ? LIMIT 1",
  )
    .bind(user.id)
    .first<{ password_hash: string }>();

  if (!row || !(await verifyPasswordPbkdf2(currentPassword, row.password_hash))) {
    throw new ApiError(401, "Mật khẩu hiện tại không đúng.");
  }

  const currentToken = parseCookie(request.headers.get("cookie"), SESSION_COOKIE);
  const currentHash = currentToken ? await sha256Hex(currentToken) : "";
  const nextHash = await hashPasswordPbkdf2(newPassword);

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE cloud_manager_users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).bind(nextHash, user.id),
    env.DB.prepare(
      "DELETE FROM cloud_manager_sessions WHERE user_id = ? AND token_hash != ?",
    ).bind(user.id, currentHash),
  ]);

  return jsonResponse({ ok: true, message: "Đã đổi mật khẩu thành công." });
}

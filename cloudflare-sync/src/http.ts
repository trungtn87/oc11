import { ApiError } from "./types";

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      ...extraHeaders,
    },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof ApiError) {
    return jsonResponse({ detail: err.detail }, err.status);
  }
  console.log(
    JSON.stringify({
      level: "error",
      event: "unhandled_error",
      message: err instanceof Error ? err.message : String(err),
    }),
  );
  return jsonResponse({ detail: "Lỗi máy chủ đồng bộ Cloudflare." }, 500);
}

export async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = 2 * 1024 * 1024,
): Promise<T> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new ApiError(413, "Nội dung gửi lên vượt giới hạn cho phép.");
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new ApiError(413, "Nội dung gửi lên vượt giới hạn cho phép.");
  }
  if (!text.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(400, "Dữ liệu JSON không hợp lệ.");
  }
}

export async function getStoreId(db: D1Database): Promise<string> {
  const row = await db
    .prepare(
      "SELECT key, value FROM app_meta WHERE key IN ('store_id', 'database_id')",
    )
    .all<{ key: string; value: string }>();
  const map = new Map((row.results ?? []).map((r) => [r.key, r.value]));
  const storeId = map.get("store_id");
  if (storeId) return storeId;
  const dbId = map.get("database_id") ?? "oc11-store";
  return dbId.replace(/-/g, "").slice(0, 24);
}

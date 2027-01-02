import { handleAdminDevices, handleRegisterPos } from "./admin";
import { handleAndroidPair, handleAndroidPurchase, handleAndroidStocktake, handleAndroidTransfer } from "./android_sync";
import { authenticateBootstrapOrPos, authenticateDevice, recordSyncHistory } from "./auth";
import { errorResponse, getStoreId, jsonResponse } from "./http";
import {
  handleManagerAndroidAction,
  handleManagerDashboard,
  handleManagerInventory,
  handleManagerMenuItemPatch,
  handleManagerMenuList,
  handleManagerOrderDetail,
  handleManagerOrders,
  handleManagerPurchaseDetail,
  handleManagerPurchases,
  handleManagerSyncOverview,
} from "./manager_api";
import {
  authenticateManagerSession,
  handleManagerBootstrap,
  handleManagerChangePassword,
  handleManagerLogin,
  handleManagerLogout,
  handleManagerMe,
  requireManagerCsrf,
} from "./manager_auth";
import {
  handlePosMiniBootstrap,
  handlePosMiniOrders,
  handlePosMiniPayOrder,
  handlePosMiniSaveOrder,
  handlePosMiniVoidOrder,
} from "./pos_mini";
import {
  handleAdminCompact,
  handleBackupHeartbeat,
  handleCloudSyncStatus,
  handleListConflicts,
  handlePosPull,
  handlePosPush,
  handleAlignFunds,
  handleReconcile,
  handleResolveConflict,
} from "./pos_sync";
import { handleSnapshot } from "./snapshot";
import { ApiError, type Env } from "./types";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const startMs = Date.now();
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const runId = request.headers.get("x-oc11-run") ?? crypto.randomUUID().replace(/-/g, "").slice(0, 16);

    try {
      // Static assets fallback for non-API routes (SPA hosted via Workers Static Assets)
      if (!path.startsWith("/api/")) {
        if (env.ASSETS) {
          return await env.ASSETS.fetch(request);
        }
        return jsonResponse({ detail: "Không tìm thấy đường dẫn." }, 404);
      }

      // Health probe (public, no secrets)
      if (method === "GET" && path === "/api/health") {
        const meta = await env.DB.prepare(
          "SELECT key, value FROM app_meta WHERE key IN ('cloud_schema_version', 'store_id', 'database_id')",
        ).all<{ key: string; value: string }>();
        const map = new Map((meta.results ?? []).map((r) => [r.key, r.value]));
        return jsonResponse({
          status: "ok",
          service: "oc11-sync-api",
          schema_version: Number(map.get("cloud_schema_version") ?? "0"),
          store_id: map.get("store_id") ?? (map.get("database_id") ?? "").replace(/-/g, "").slice(0, 24),
        });
      }

      // Remote Manager Web auth routes
      if (method === "POST" && path === "/api/manager/auth/bootstrap") {
        return await handleManagerBootstrap(request, env, ctx);
      }
      if (method === "POST" && path === "/api/manager/auth/login") {
        return await handleManagerLogin(request, env);
      }
      if (method === "POST" && path === "/api/manager/auth/logout") {
        requireManagerCsrf(request);
        return await handleManagerLogout(request, env);
      }
      if (method === "GET" && path === "/api/manager/auth/me") {
        return await handleManagerMe(request, env, ctx);
      }
      if (method === "POST" && path === "/api/manager/auth/password") {
        requireManagerCsrf(request);
        const user = await authenticateManagerSession(request, env, ctx);
        return await handleManagerChangePassword(request, env, user);
      }

      // Remote Manager Web authenticated APIs
      if (path.startsWith("/api/manager/")) {
        requireManagerCsrf(request);
        const user = await authenticateManagerSession(request, env, ctx);

        if (method === "GET" && path === "/api/manager/dashboard") {
          return await handleManagerDashboard(request, env);
        }
        if (method === "GET" && path === "/api/manager/orders") {
          return await handleManagerOrders(request, env);
        }
        const orderMatch = path.match(/^\/api\/manager\/orders\/(\d+)$/);
        if (method === "GET" && orderMatch) {
          return await handleManagerOrderDetail(Number(orderMatch[1]), env);
        }
        if (method === "GET" && path === "/api/manager/purchases") {
          return await handleManagerPurchases(request, env);
        }
        const purchaseMatch = path.match(/^\/api\/manager\/purchases\/(\d+)$/);
        if (method === "GET" && purchaseMatch) {
          return await handleManagerPurchaseDetail(Number(purchaseMatch[1]), env);
        }
        if (method === "GET" && path === "/api/manager/inventory") {
          return await handleManagerInventory(request, env);
        }
        if (method === "GET" && path === "/api/manager/menu") {
          return await handleManagerMenuList(env);
        }
        const menuItemMatch = path.match(/^\/api\/manager\/menu\/items\/(\d+)$/);
        if (method === "PATCH" && menuItemMatch) {
          return await handleManagerMenuItemPatch(Number(menuItemMatch[1]), request, env, user);
        }
        if (method === "GET" && path === "/api/manager/sync/overview") {
          return await handleManagerSyncOverview(request, env);
        }
        if (method === "POST" && path === "/api/manager/sync/compact") {
          return await handleAdminCompact(env, ctx);
        }
        if (method === "GET" && path === "/api/manager/conflicts") {
          return await handleListConflicts(env, url.searchParams.get("status") ?? "OPEN");
        }
        const mgrResolveMatch = path.match(/^\/api\/manager\/conflicts\/(\d+)\/resolve$/);
        if (method === "POST" && mgrResolveMatch) {
          return await handleResolveConflict(Number(mgrResolveMatch[1]), request, env);
        }
        const mgrAndroidMatch = path.match(/^\/api\/manager\/sync\/android\/(status|new|approve|cancel|revoke)$/);
        if (method === "POST" && mgrAndroidMatch) {
          return await handleManagerAndroidAction(mgrAndroidMatch[1], request, env);
        }
        return jsonResponse({ detail: "Không tìm thấy đường dẫn API Manager." }, 404);
      }

      // Android pairing (uses one-time ticket, no bearer token yet)
      if (method === "POST" && path === "/api/sync/pair") {
        return await handleAndroidPair(request, env);
      }

      // Android / POS authenticated sync endpoints
      if (method === "GET" && path === "/api/sync/identity") {
        const device = await authenticateDevice(request, env, ctx, ["ANDROID_PURCHASE", "POS_NODE", "MANAGER_WEB"]);
        const storeId = await getStoreId(env.DB);
        recordSyncHistory(env.DB, ctx, {
          runId,
          deviceId: device.device_id,
          step: "identity",
          httpStatus: 200,
          elapsedMs: Date.now() - startMs,
          receivedCount: 0,
        });
        return jsonResponse({ pc: storeId }, 200, { "X-OC11-PC": storeId });
      }

      if (method === "GET" && path === "/api/sync/snapshot") {
        const device = await authenticateDevice(request, env, ctx, ["ANDROID_PURCHASE", "POS_NODE", "MANAGER_WEB"]);
        const response = await handleSnapshot(request, env.DB);
        recordSyncHistory(env.DB, ctx, {
          runId,
          deviceId: device.device_id,
          step: "snapshot",
          httpStatus: response.status,
          elapsedMs: Date.now() - startMs,
          receivedCount: 0,
        });
        return response;
      }

      const androidTransferMatch = path.match(/^\/api\/sync\/(purchase|stocktake|transfer)\/(check|send)$/);
      if (method === "POST" && androidTransferMatch) {
        const [, kind, operation] = androidTransferMatch as [
          string,
          "purchase" | "stocktake" | "transfer",
          "check" | "send",
        ];
        const device = await authenticateDevice(request, env, ctx, ["ANDROID_PURCHASE", "POS_NODE", "MANAGER_WEB"]);
        try {
          const { response, receivedCount } =
            kind === "purchase"
              ? await handleAndroidPurchase(operation, request, env, device)
              : kind === "stocktake"
                ? await handleAndroidStocktake(operation, request, env, device)
                : await handleAndroidTransfer(operation, request, env, device);
          recordSyncHistory(env.DB, ctx, {
            runId,
            deviceId: device.device_id,
            step: `${kind}/${operation}`,
            httpStatus: response.status,
            elapsedMs: Date.now() - startMs,
            receivedCount,
          });
          return response;
        } catch (err) {
          recordSyncHistory(env.DB, ctx, {
            runId,
            deviceId: device.device_id,
            step: `${kind}/${operation}`,
            httpStatus: err instanceof ApiError ? err.status : 500,
            elapsedMs: Date.now() - startMs,
            receivedCount: 0,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      }

      // POS Mini mobile ordering & payment endpoints (reuses Android/POS/Manager device tokens)
      if (path.startsWith("/api/pos-mini/")) {
        const device = await authenticateDevice(request, env, ctx, ["ANDROID_PURCHASE", "POS_NODE", "MANAGER_WEB"]);
        if (method === "GET" && path === "/api/pos-mini/bootstrap") {
          return await handlePosMiniBootstrap(env, ctx);
        }
        if (method === "GET" && path === "/api/pos-mini/orders") {
          return await handlePosMiniOrders(env, ctx);
        }
        const posMiniWriteMatch = path.match(/^\/api\/pos-mini\/orders\/(save|pay|void)$/);
        if (method === "POST" && posMiniWriteMatch) {
          const action = posMiniWriteMatch[1] as "save" | "pay" | "void";
          try {
            const { response, receivedCount } =
              action === "save"
                ? await handlePosMiniSaveOrder(request, env, device, ctx)
                : action === "pay"
                  ? await handlePosMiniPayOrder(request, env, device, ctx)
                  : await handlePosMiniVoidOrder(request, env, device, ctx);
            recordSyncHistory(env.DB, ctx, {
              runId,
              deviceId: device.device_id,
              step: `pos-mini/${action}`,
              httpStatus: response.status,
              elapsedMs: Date.now() - startMs,
              receivedCount,
            });
            return response;
          } catch (err) {
            recordSyncHistory(env.DB, ctx, {
              runId,
              deviceId: device.device_id,
              step: `pos-mini/${action}`,
              httpStatus: err instanceof ApiError ? err.status : 500,
              elapsedMs: Date.now() - startMs,
              receivedCount: 0,
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        }
        return jsonResponse({ detail: "Không tìm thấy đường dẫn API POS Mini." }, 404);
      }

      // Admin device registration & pairing QR endpoints
      if (method === "POST" && path === "/api/admin/devices/register-pos") {
        return await handleRegisterPos(request, env, ctx);
      }

      if (method === "POST" && path === "/api/admin/compact") {
        await authenticateBootstrapOrPos(request, env, ctx);
        return await handleAdminCompact(env, ctx);
      }

      if (method === "POST" && path === "/api/admin/backup-heartbeat") {
        await authenticateBootstrapOrPos(request, env, ctx);
        return await handleBackupHeartbeat(request, env);
      }

      const adminDeviceMatch = path.match(/^\/api\/admin\/devices\/(status|new|approve|cancel|revoke)$/);
      if (method === "POST" && adminDeviceMatch) {
        return await handleAdminDevices(adminDeviceMatch[1], request, env, ctx);
      }

      // POS Local-First two-way sync endpoints
      if (method === "POST" && path === "/api/cloud-sync/push") {
        const device = await authenticateDevice(request, env, ctx, ["POS_NODE", "MANAGER_WEB"]);
        const { response, receivedCount } = await handlePosPush(request, env, device, ctx);
        recordSyncHistory(env.DB, ctx, {
          runId,
          deviceId: device.device_id,
          step: "pos/push",
          httpStatus: response.status,
          elapsedMs: Date.now() - startMs,
          receivedCount,
        });
        return response;
      }

      if (method === "GET" && path === "/api/cloud-sync/pull") {
        const device = await authenticateDevice(request, env, ctx, ["POS_NODE", "MANAGER_WEB"]);
        const response = await handlePosPull(request, env, device, ctx);
        return response;
      }

      if (method === "POST" && path === "/api/cloud-sync/reconcile") {
        const device = await authenticateDevice(request, env, ctx, ["POS_NODE", "MANAGER_WEB"]);
        const response = await handleReconcile(request, env);
        recordSyncHistory(env.DB, ctx, {
          runId,
          deviceId: device.device_id,
          step: "reconcile",
          httpStatus: response.status,
          elapsedMs: Date.now() - startMs,
          receivedCount: 0,
        });
        return response;
      }

      if (method === "POST" && path === "/api/cloud-sync/align-funds") {
        const device = await authenticateDevice(request, env, ctx, ["POS_NODE"]);
        return await handleAlignFunds(request, env, device);
      }

      if (method === "GET" && path === "/api/cloud-sync/status") {
        await authenticateDevice(request, env, ctx, ["POS_NODE", "MANAGER_WEB"]);
        return await handleCloudSyncStatus(env);
      }

      if (method === "GET" && path === "/api/cloud-sync/conflicts") {
        await authenticateDevice(request, env, ctx, ["POS_NODE", "MANAGER_WEB"]);
        return await handleListConflicts(env, url.searchParams.get("status") ?? "OPEN");
      }

      const resolveMatch = path.match(/^\/api\/cloud-sync\/conflicts\/(\d+)\/resolve$/);
      if (method === "POST" && resolveMatch) {
        await authenticateDevice(request, env, ctx, ["POS_NODE", "MANAGER_WEB"]);
        return await handleResolveConflict(Number(resolveMatch[1]), request, env);
      }

      return jsonResponse({ detail: "Không tìm thấy đường dẫn API." }, 404);
    } catch (err) {
      return errorResponse(err);
    }
  },
};

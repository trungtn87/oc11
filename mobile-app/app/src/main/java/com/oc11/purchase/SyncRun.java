package com.oc11.purchase;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.SSLException;

final class SyncRun {
    static final AtomicBoolean busy = new AtomicBoolean();
    static volatile String progress = "";
    private static final java.util.concurrent.ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Context ctx;
    private final SharedPreferences prefs;
    private final String run = random(8);
    private final JSONObject qr;
    private final boolean loadOnly;
    private ApiClient api;
    private LocalStore store;
    private int purchases, counts, transfers;
    private boolean loading;
    private String step = "", outcome = "", problem = "", issue = "";
    private String failure = "";

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("oc11_pair", Context.MODE_PRIVATE);
    }

    private SyncRun(Context context, JSONObject qr, boolean loadOnly) {
        ctx = context.getApplicationContext();
        prefs = prefs(ctx);
        this.qr = qr;
        this.loadOnly = loadOnly;
    }

    static void start(Context context, JSONObject qr, boolean loadOnly) {
        if (!busy.compareAndSet(false, true)) return;
        progress = "Bắt đầu đồng bộ…";
        worker.execute(() -> {
            try { new SyncRun(context, qr, loadOnly).execute(); }
            finally { busy.set(false); }
        });
    }

    private static String random(int count) {
        byte[] bytes = new byte[count];
        new SecureRandom().nextBytes(bytes);
        return ApiClient.hex(bytes);
    }

    private static String now() {
        return new SimpleDateFormat("dd/MM HH:mm:ss", Locale.US).format(new Date());
    }

    private void stage(String label) {
        step = label;
        progress = label + " · " + run.substring(0, 6);
    }

    static boolean needsSnapshot(SharedPreferences prefs, LocalStore store) {
        return needsSnapshot(prefs.getBoolean("needs_snapshot", false),
                prefs.getString("pin", ""), store.getCache("snapshot_pin"));
    }

    static boolean needsSnapshot(boolean pending, String pin, String cached) {
        // Older installations have no pin entry. LocalStore returns [] for missing keys.
        return pending || (!cached.isEmpty() && !"[]".equals(cached) && !cached.equals(pin));
    }

    static boolean isCloudQr(JSONObject qr) {
        return qr != null
                && "cloud".equals(qr.optString("mode"))
                && ApiClient.isValidCloudUrl(qr.optString("url", ""))
                && qr.optString("pc", "").matches("[a-zA-Z0-9]{8,64}")
                && qr.has("ticket");
    }

    private void pairCloud() throws Exception {
        String cloudUrl = qr.getString("url").trim();
        while (cloudUrl.endsWith("/")) cloudUrl = cloudUrl.substring(0, cloudUrl.length() - 1);
        String pc = qr.getString("pc");
        String old = prefs.getString("pin", "");
        String name = qr.optString("name", "Quán Ốc 11");
        boolean changed = (!old.isEmpty() && !pc.equals(old))
                || (old.isEmpty() && needsSnapshot(false, pc, store.getCache("snapshot_pin")));
        if (changed && store.pendingCount() + store.pendingStocktakeCount() + store.pendingTransferCount() != 0)
            throw new Exception("Còn phiếu chờ. Không chuyển sang kho/máy khác.");
        String token = (pc.equals(old) && "cloud".equals(prefs.getString("mode", "")))
                ? prefs.getString("token", random(32))
                : random(32);
        api = ApiClient.forCloud(cloudUrl, pc, token, run);
        String code = ApiClient.hash(token.getBytes(java.nio.charset.StandardCharsets.UTF_8))
                .substring(0, 8).toUpperCase(Locale.ROOT);
        JSONObject body = new JSONObject().put("ticket", qr.getString("ticket"))
                .put("model", Build.MODEL).put("token", token);
        stage("Đang kết nối Cloud");
        JSONObject result = api.call("pair", body, null);
        step = "Chờ duyệt";
        progress = "Mã " + code + " · Kiểm tra và bấm Duyệt trên màn hình quản lý";
        long until = SystemClock.elapsedRealtime() + 120000;
        while (!result.getBoolean("approved")) {
            if (SystemClock.elapsedRealtime() >= until) throw new Exception("Hết thời gian duyệt.");
            Thread.sleep(1500);
            result = api.call("pair", body, null);
        }
        if (changed && store.pendingCount() + store.pendingStocktakeCount() + store.pendingTransferCount() != 0)
            throw new Exception("Còn phiếu chờ. Không chuyển sang kho/máy khác.");
        if (!prefs.edit()
                .putString("mode", "cloud")
                .putString("cloud_url", cloudUrl)
                .putString("pin", pc)
                .putString("token", token)
                .putString("name", name)
                .remove("ip")
                .putBoolean("needs_snapshot", changed || prefs.getBoolean("needs_snapshot", false))
                .commit())
            throw new Exception("Không lưu được kết nối Cloud.");
    }

    private void pair() throws Exception {
        if (isCloudQr(qr)) {
            pairCloud();
            return;
        }
        String pin = qr.getString("pin");
        if (!pin.startsWith(qr.getString("pc")) || qr.getInt("port") != 8443)
            throw new Exception("Mã PC không hợp lệ.");
        String old = prefs.getString("pin", "");
        String name = qr.getString("name");
        boolean changed = (!old.isEmpty() && !pin.equals(old))
                || (old.isEmpty() && needsSnapshot(false, pin, store.getCache("snapshot_pin")));
        if (changed && store.pendingCount() + store.pendingStocktakeCount() + store.pendingTransferCount() != 0)
            throw new Exception("Còn phiếu chờ. Không chuyển sang máy khác.");
        String token = pin.equals(old) ? prefs.getString("token", random(32)) : random(32);
        api = new ApiClient(pin, token, run);
        String code = ApiClient.hash(token.getBytes(java.nio.charset.StandardCharsets.UTF_8))
                .substring(0, 8).toUpperCase(Locale.ROOT);
        JSONObject body = new JSONObject().put("ticket", qr.getString("ticket"))
                .put("model", Build.MODEL).put("token", token);
        JSONArray ips = qr.getJSONArray("ips");
        stage("Đang xác minh PC");
        JSONObject result = null;
        SSLException certificateError = null;
        for (int i = 0; i < Math.min(ips.length(), 12); i++) {
            api.ip = ips.getString(i);
            try {
                result = api.call("pair", body, null);
                break;
            } catch (SSLException err) {
                certificateError = err;
            } catch (IOException ignored) {}
        }
        if (result == null && certificateError != null) throw certificateError;
        if (result == null) throw new IOException();
        step = "Chờ duyệt";
        progress = "Mã " + code + " · Kiểm tra và bấm Duyệt trên PC";
        long until = SystemClock.elapsedRealtime() + 120000;
        while (!result.getBoolean("approved")) {
            if (SystemClock.elapsedRealtime() >= until) throw new Exception("Hết thời gian duyệt.");
            Thread.sleep(1500);
            result = api.call("pair", body, null);
        }
        if (changed && store.pendingCount() + store.pendingStocktakeCount() + store.pendingTransferCount() != 0)
            throw new Exception("Còn phiếu chờ. Không chuyển sang máy khác.");
        // Persist approval first. A failed download or process death must leave a retryable pairing.
        if (!prefs.edit().putString("mode", "lan").remove("cloud_url")
                .putString("pin", pin).putString("token", token)
                .putString("name", name).putString("ip", api.ip)
                .putBoolean("needs_snapshot", changed || prefs.getBoolean("needs_snapshot", false)).commit())
            throw new Exception("Không lưu được kết nối.");
    }

    private void find() throws Exception {
        stage("Đang tìm máy thu ngân");
        new PcDiscovery(ctx, api).find(prefs.getString("ip", ""));
        prefs.edit().putString("ip", api.ip).apply();
    }

    static final int ACTION_SEND = 0;
    static final int ACTION_DEFER_PENDING_PURCHASE = 1;
    static final int ACTION_RECOUNT_STALE_REVISION = 2;

    static int planStocktakeAction(
            int state,
            java.util.Set<Integer> stocktakeItems,
            java.util.Set<Integer> pendingPurchaseItems,
            java.util.Set<Integer> syncedPurchaseItems,
            java.util.Set<Integer> syncedStocktakeItems) {
        if (state == LocalStore.UNCERTAIN) return ACTION_SEND;
        if (!java.util.Collections.disjoint(pendingPurchaseItems, stocktakeItems))
            return ACTION_DEFER_PENDING_PURCHASE;
        // A purchase or stocktake accepted earlier in this same run incremented
        // stock_revision on the PC; sending an older count would guarantee HTTP 409.
        if (!java.util.Collections.disjoint(syncedPurchaseItems, stocktakeItems)
                || !java.util.Collections.disjoint(syncedStocktakeItems, stocktakeItems))
            return ACTION_RECOUNT_STALE_REVISION;
        return ACTION_SEND;
    }

    private boolean send(boolean purchase, long id, int state, String raw) throws Exception {
        if (state != LocalStore.READY && state != LocalStore.UNCERTAIN) return false;
        JSONObject body = new JSONObject(raw);
        String key = body.getString("client_sync_id");
        if (!store.claim(purchase, id, raw)) return false;
        String prefix = purchase ? "purchase/" : "stocktake/";
        try {
            if (state == LocalStore.UNCERTAIN) {
                stage("Đối chiếu biên nhận");
                JSONObject found = api.call(prefix + "check", body, null);
                if (!key.equals(found.getString("client_sync_id"))) throw new IOException();
                if (found.getBoolean("received")) {
                    accept(found, purchase, id, key);
                    return true;
                }
            }
            stage(purchase ? "Gửi phiếu nhập" : "Gửi phiếu kiểm");
            accept(api.call(prefix + "send", body, null), purchase, id, key);
            return true;
        } catch (ApiClient.Problem err) {
            if (err.status != 409 && err.status != 422 && err.status != 404 && err.status != 400) throw err;
            int next = "SYNC_ID_REUSED".equals(err.reason) ? LocalStore.CONFLICT :
                    "STOCK_CHANGED".equals(err.reason) ? LocalStore.RECOUNT : LocalStore.READY;
            String conflictJson = (!purchase && next == LocalStore.RECOUNT) ? err.conflictItems : null;
            store.finish(purchase, id, next, err.code.isEmpty() ? null : err.code, err.getMessage(), conflictJson);
            issue = step + " HTTP " + err.status;
            return false;
        }
    }

    private void accept(JSONObject reply, boolean purchase, long id, String key) throws Exception {
        if (!reply.getBoolean("received") || !key.equals(reply.getString("client_sync_id"))
                || reply.getString("code").isEmpty()) throw new IOException();
        store.finish(purchase, id, LocalStore.RECEIVED, reply.getString("code"), null);
        if (purchase) purchases++; else counts++;
    }

    private static java.util.Set<Integer> itemIds(String raw) throws Exception {
        JSONArray lines = new JSONObject(raw).getJSONArray("items");
        java.util.Set<Integer> ids = new java.util.HashSet<>();
        for (int i = 0; i < lines.length(); i++) ids.add(lines.getJSONObject(i).getInt("item_id"));
        return ids;
    }

    private boolean sendTransfer(long id, int state, String raw) throws Exception {
        if (state != LocalStore.READY && state != LocalStore.UNCERTAIN) return false;
        JSONObject body = new JSONObject(raw);
        String key = body.getString("client_sync_id");
        if (!store.claimTransfer(id, raw)) return false;
        try {
            if (state == LocalStore.UNCERTAIN) {
                stage("Đối chiếu chuyển tiền");
                JSONObject found = api.call("transfer/check", body, null);
                if (!key.equals(found.getString("client_sync_id"))) throw new IOException();
                if (found.getBoolean("received")) {
                    if (found.getString("code").isEmpty()) throw new IOException();
                    store.finishTransfer(id, LocalStore.RECEIVED, found.getString("code"), null);
                    transfers++;
                    return true;
                }
            }
            stage("Gửi chuyển tiền đi chợ");
            JSONObject reply = api.call("transfer/send", body, null);
            if (!reply.getBoolean("received") || !key.equals(reply.getString("client_sync_id"))
                    || reply.getString("code").isEmpty()) throw new IOException();
            store.finishTransfer(id, LocalStore.RECEIVED, reply.getString("code"), null);
            transfers++;
            return true;
        } catch (ApiClient.Problem err) {
            if (err.status != 409 && err.status != 422 && err.status != 404 && err.status != 400) throw err;
            int next = "SYNC_ID_REUSED".equals(err.reason) ? LocalStore.CONFLICT : LocalStore.READY;
            store.finishTransfer(id, next, err.code.isEmpty() ? null : err.code, err.getMessage());
            issue = step + " HTTP " + err.status;
            return false;
        }
    }

    private void transfer() throws Exception {
        boolean refreshFirst = needsSnapshot(prefs, store);
        if (!refreshFirst && !loadOnly && !loading) {
            // Send market-cash transfers first so funds are available for purchases in the same sync run.
            for (LocalStore.PendingTransfer row : store.listUnsyncedTransfers()) {
                sendTransfer(row.id, row.synced, row.payload);
            }
            java.util.Set<Integer> syncedPurchaseItems = new java.util.HashSet<>();
            for (LocalStore.PendingReceipt row : store.listUnsynced()) {
                if (send(true, row.id, row.synced, row.payload)) {
                    syncedPurchaseItems.addAll(itemIds(row.payload));
                }
            }
            java.util.Set<Integer> pendingPurchaseItems = new java.util.HashSet<>();
            for (LocalStore.PendingReceipt pending : store.listUnsynced()) {
                pendingPurchaseItems.addAll(itemIds(pending.payload));
            }
            java.util.Set<Integer> syncedStocktakeItems = new java.util.HashSet<>();
            for (LocalStore.PendingStocktake row : store.listUnsyncedStocktakes()) {
                java.util.Set<Integer> items = itemIds(row.payload);
                int action = planStocktakeAction(
                        row.synced, items, pendingPurchaseItems, syncedPurchaseItems, syncedStocktakeItems);
                if (action == ACTION_SEND) {
                    if (send(false, row.id, row.synced, row.payload)) {
                        syncedStocktakeItems.addAll(items);
                    }
                } else if (action == ACTION_DEFER_PENDING_PURCHASE) {
                    issue = "Hoãn phiếu kiểm do còn phiếu nhập cùng mặt hàng chưa gửi.";
                } else {
                    store.markStocktakeRecount(
                            row.id,
                            "Tồn trên PC vừa cập nhật từ phiếu nhập/kiểm trước đó. Vui lòng xác nhận mốc tồn mới.",
                            null);
                    issue = "Đã cập nhật tồn mới từ phiếu vừa gửi — hãy xác nhận mốc kiểm kho.";
                }
            }
        }
        loading = true;
        stage("Tải dữ liệu");
        String tag = refreshFirst ? "" : store.getCache("etag");
        JSONObject data = api.call("snapshot", null, tag.startsWith("\"") ? tag : null);
        if (data != null) {
            stage("Lưu dữ liệu");
            store.saveSnapshot(data, api.tag, now(), api.pin);
            if (refreshFirst && !prefs.edit().remove("needs_snapshot").commit())
                throw new Exception("Không lưu được trạng thái tải danh mục.");
            outcome = "Đã cập nhật dữ liệu.";
        } else outcome = "Dữ liệu đã cập nhật. PC chưa có thay đổi mới.";
        loading = false;
    }

    private void execute() {
        long start = SystemClock.elapsedRealtime();
        try (LocalStore db = new LocalStore(ctx)) {
            store = db;
            if (qr != null) pair();
            else if ("cloud".equals(prefs.getString("mode", "")))
                api = ApiClient.forCloud(
                        prefs.getString("cloud_url", ""),
                        prefs.getString("pin", ""),
                        prefs.getString("token", ""),
                        run);
            else api = new ApiClient(prefs.getString("pin", ""), prefs.getString("token", ""), run);
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    if (!api.isCloud() && (qr == null || attempt != 0)) find();
                    transfer();
                    break;
                } catch (SSLException err) {
                    throw err;
                } catch (IOException err) {
                    if (attempt == 1) throw err;
                    issue = step + " " + err.getClass().getSimpleName() + " · thử lại";
                }
            }
        } catch (Exception err) {
            failure = err.getClass().getSimpleName();
            boolean cloud = (api != null && api.isCloud()) || "cloud".equals(prefs.getString("mode", ""));
            problem = err instanceof SSLException ? "Không xác minh được chứng chỉ bảo mật. Kiểm tra kết nối và quét lại mã." :
                    err instanceof IOException ? (cloud
                            ? "Không kết nối được máy chủ Cloud. Kiểm tra 4G/Wi-Fi rồi thử lại."
                            : "Kiểm tra OC11 trên PC và Wi-Fi của quán.") :
                    err instanceof ApiClient.Problem || err.getClass() == Exception.class
                            ? err.getMessage() : "Lỗi tại bước " + step + ". Dữ liệu cũ được giữ nguyên.";
            if (loading) outcome = "Chưa tải được dữ liệu mới. Vẫn giữ dữ liệu cũ.";
        } finally {
            String received = "PC đã nhận " + purchases + " phiếu nhập, " + counts + " phiếu kiểm"
                    + (transfers > 0 ? ", " + transfers + " chuyển tiền" : "") + ".";
            String stamp = now();
            String pc = api == null ? "—" : api.pc.substring(0, 8);
            String record = stamp + " · " + run + " · PC " + pc + "\n" + step + " · "
                    + (SystemClock.elapsedRealtime() - start) + " ms · HTTP " + (api == null ? 0 : api.status)
                    + " " + failure + " " + issue + "\n" + received;
            String[] history = (record + "\n\n" + prefs.getString("history", "")).trim().split("\n\n");
            String last = prefs.getString("last", "");
            if (purchases + counts + transfers > 0) last = stamp + " · " + received;
            if (!issue.isEmpty() && !issue.endsWith("thử lại")) outcome += "\n" + issue;
            String summary = stamp + " · " + run.substring(0, 6) + "\n"
                    + (purchases + counts + transfers > 0 ? received + "\n" : "")
                    + outcome + (problem.isEmpty() ? "" : "\n" + problem)
                    + (purchases + counts + transfers == 0 && !last.isEmpty() ? "\nLần gửi trước · " + last : "");
            prefs.edit().putString("last", last).putBoolean("reload", loading)
                    .putBoolean("failed", !problem.isEmpty()).putString("summary", summary)
                    .putString("history", android.text.TextUtils.join("\n\n",
                            Arrays.copyOf(history, Math.min(20, history.length)))).commit();
        }
    }
}

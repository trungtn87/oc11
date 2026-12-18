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

final class SyncRun {
    static final AtomicBoolean busy = new AtomicBoolean();
    static volatile String progress = "";
    private static final java.util.concurrent.ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Context ctx;
    private final SharedPreferences prefs;
    private final String run = random(8);
    private final JSONObject qr;
    private final boolean loadOnly;
    private final String preferredIp;
    private ApiClient api;
    private LocalStore store;
    private int purchases, counts;
    private boolean loading;
    private String step = "", outcome = "", problem = "", issue = "";
    private String failure = "";

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("oc11_pair", Context.MODE_PRIVATE);
    }

    private SyncRun(Context context, JSONObject qr, boolean loadOnly, String preferredIp) {
        ctx = context.getApplicationContext();
        prefs = prefs(ctx);
        this.qr = qr;
        this.loadOnly = loadOnly;
        this.preferredIp = preferredIp;
    }

    static void start(Context context, JSONObject qr, boolean loadOnly) {
        start(context, qr, loadOnly, null);
    }

    static void start(Context context, JSONObject qr, boolean loadOnly, String preferredIp) {
        if (!busy.compareAndSet(false, true)) return;
        progress = "Bắt đầu đồng bộ…";
        worker.execute(() -> {
            try { new SyncRun(context, qr, loadOnly, preferredIp).execute(); }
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

    private void pair() throws Exception {
        String pin = qr.getString("pin");
        if (!pin.startsWith(qr.getString("pc")) || qr.getInt("port") != 8443)
            throw new Exception("Mã PC không hợp lệ.");
        String old = prefs.getString("pin", "");
        boolean changed = !old.isEmpty() && !pin.equals(old);
        if (changed && store.pendingCount() + store.pendingStocktakeCount() != 0)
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
        for (int i = 0; i < Math.min(ips.length(), 12); i++) {
            api.ip = ips.getString(i);
            try {
                result = api.call("pair", body, null);
                break;
            } catch (IOException ignored) {}
        }
        if (result == null) throw new IOException();
        step = "Chờ duyệt";
        progress = "Mã " + code + " · Kiểm tra và bấm Duyệt trên PC";
        long until = SystemClock.elapsedRealtime() + 120000;
        while (!result.getBoolean("approved")) {
            if (SystemClock.elapsedRealtime() >= until) throw new Exception("Hết thời gian duyệt.");
            Thread.sleep(1500);
            result = api.call("pair", body, null);
        }
        if (changed) {
            if (store.pendingCount() + store.pendingStocktakeCount() != 0)
                throw new Exception("Còn phiếu chờ. Không chuyển sang máy khác.");
            stage("Tải danh mục máy vừa ghép");
            JSONObject data = api.call("snapshot", null, null);
            store.saveSnapshot(data, api.tag, now());
            outcome = "Đã cập nhật dữ liệu.";
        }
        if (!prefs.edit().putString("pin", pin).putString("token", token)
                .putString("name", qr.getString("name")).putString("ip", api.ip).commit())
            throw new Exception("Không lưu được kết nối.");
    }

    private void find() throws Exception {
        stage("Đang tìm máy thu ngân");
        new PcDiscovery(ctx, api).find(preferredIp != null ? preferredIp : prefs.getString("ip", ""));
        prefs.edit().putString("ip", api.ip).apply();
    }

    private void send(boolean purchase, long id, int state, String raw) throws Exception {
        if (state != LocalStore.READY && state != LocalStore.UNCERTAIN) return;
        JSONObject body = new JSONObject(raw);
        String key = body.getString("client_sync_id");
        if (!store.claim(purchase, id, raw)) return;
        String prefix = purchase ? "purchase/" : "stocktake/";
        try {
            if (state == LocalStore.UNCERTAIN) {
                stage("Đối chiếu biên nhận");
                JSONObject found = api.call(prefix + "check", body, null);
                if (!key.equals(found.getString("client_sync_id"))) throw new IOException();
                if (found.getBoolean("received")) {
                    accept(found, purchase, id, key);
                    return;
                }
            }
            stage(purchase ? "Gửi phiếu nhập" : "Gửi phiếu kiểm");
            accept(api.call(prefix + "send", body, null), purchase, id, key);
        } catch (ApiClient.Problem err) {
            if (err.status != 409 && err.status != 422 && err.status != 404 && err.status != 400) throw err;
            int next = "SYNC_ID_REUSED".equals(err.reason) ? LocalStore.CONFLICT :
                    "STOCK_CHANGED".equals(err.reason) ? LocalStore.RECOUNT : LocalStore.READY;
            store.finish(purchase, id, next, err.code.isEmpty() ? null : err.code, err.getMessage());
            issue = step + " HTTP " + err.status;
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

    private void transfer() throws Exception {
        if (!loadOnly && !loading) {
            for (LocalStore.PendingReceipt row : store.listUnsynced())
                send(true, row.id, row.synced, row.payload);
            java.util.Set<Integer> waiting = new java.util.HashSet<>();
            for (LocalStore.PendingReceipt pending : store.listUnsynced())
                waiting.addAll(itemIds(pending.payload));
            for (LocalStore.PendingStocktake row : store.listUnsyncedStocktakes()) {
                if (row.synced == LocalStore.UNCERTAIN || java.util.Collections.disjoint(waiting, itemIds(row.payload)))
                    send(false, row.id, row.synced, row.payload);
                else issue = "Hoãn phiếu kiểm do còn phiếu nhập liên quan.";
            }
        }
        loading = true;
        stage("Tải dữ liệu");
        String tag = store.getCache("etag");
        JSONObject data = api.call("snapshot", null, tag.startsWith("\"") ? tag : null);
        if (data != null) {
            stage("Lưu dữ liệu");
            store.saveSnapshot(data, api.tag, now());
            outcome = "Đã cập nhật dữ liệu.";
        } else outcome = "Dữ liệu đã cập nhật. PC chưa có thay đổi mới.";
        loading = false;
    }

    private void execute() {
        long start = SystemClock.elapsedRealtime();
        try (LocalStore db = new LocalStore(ctx)) {
            store = db;
            if (qr != null) {
                pair();
                if (!outcome.isEmpty()) return;
            }
            else api = new ApiClient(prefs.getString("pin", ""), prefs.getString("token", ""), run);
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    if (qr == null || attempt != 0) find();
                    transfer();
                    break;
                } catch (IOException err) {
                    if (attempt == 1) throw err;
                    issue = step + " " + err.getClass().getSimpleName() + " · thử lại";
                }
            }
        } catch (Exception err) {
            failure = err.getClass().getSimpleName();
            problem = err instanceof PcDiscovery.UnverifiedPc ? err.getMessage()
                    : err instanceof IOException && step.equals("Đang tìm máy thu ngân")
                    ? "Không tìm thấy PC. Kiểm tra Wi-Fi cùng mạng LAN rồi chọn Nhập IP máy tính."
                    : err instanceof IOException ? "Kiểm tra OC11 trên PC và Wi-Fi của quán." :
                    err instanceof ApiClient.Problem || err.getClass() == Exception.class
                            ? err.getMessage() : "Lỗi tại bước " + step + ". Dữ liệu cũ được giữ nguyên.";
            if (loading) outcome = "Chưa tải được dữ liệu mới. Vẫn giữ dữ liệu cũ.";
        } finally {
            String received = "PC đã nhận " + purchases + " phiếu nhập, " + counts + " phiếu kiểm.";
            String stamp = now();
            String pc = api == null ? "—" : api.pc.substring(0, 8);
            String record = stamp + " · " + run + " · PC " + pc + "\n" + step + " · "
                    + (SystemClock.elapsedRealtime() - start) + " ms · HTTP " + (api == null ? 0 : api.status)
                    + " " + failure + " " + issue + "\n" + received;
            String[] history = (record + "\n\n" + prefs.getString("history", "")).trim().split("\n\n");
            String last = prefs.getString("last", "");
            if (purchases + counts > 0) last = stamp + " · " + received;
            if (!issue.isEmpty() && !issue.endsWith("thử lại")) outcome += "\n" + issue;
            String summary = stamp + " · " + run.substring(0, 6) + "\n"
                    + (purchases + counts > 0 ? received + "\n" : "")
                    + outcome + (problem.isEmpty() ? "" : "\n" + problem)
                    + (purchases + counts == 0 && !last.isEmpty() ? "\nLần gửi trước · " + last : "");
            prefs.edit().putString("last", last).putBoolean("reload", loading)
                    .putBoolean("failed", !problem.isEmpty()).putString("summary", summary)
                    .putString("history", android.text.TextUtils.join("\n\n",
                            Arrays.copyOf(history, Math.min(20, history.length)))).commit();
        }
    }
}

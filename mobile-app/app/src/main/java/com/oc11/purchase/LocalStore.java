package com.oc11.purchase;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

public final class LocalStore extends SQLiteOpenHelper {
    private static final String DB_NAME = "oc11_mobile.db";
    private static final int DB_VERSION = 5;
    static final int READY = 0, RECEIVED = 1, UNCERTAIN = 2, CONFLICT = 3, RECOUNT = 4, REVIEWED = 5;
    static final String[] GROUPS = {"suppliers", "items", "fund_accounts", "item_groups",
                                    "inventory", "purchase_defaults"};

    public static final class PendingReceipt {
        public final long id;
        public final String payload;
        public final String createdAt;
        public final int synced;
        public final String serverCode;
        public final String error;

        PendingReceipt(long id, String payload, String createdAt, int synced, String serverCode, String error) {
            this.id = id;
            this.payload = payload;
            this.createdAt = createdAt;
            this.synced = synced;
            this.serverCode = serverCode;
            this.error = error;
        }
    }

    public static final class PendingStocktake {
        public final long id;
        public final String payload;
        public final String createdAt;
        public final int synced;
        public final String serverCode;
        public final String error;
        public final String conflictJson;

        PendingStocktake(long id, String payload, String createdAt, int synced,
                         String serverCode, String error, String conflictJson) {
            this.id = id;
            this.payload = payload;
            this.createdAt = createdAt;
            this.synced = synced;
            this.serverCode = serverCode;
            this.error = error;
            this.conflictJson = conflictJson;
        }
    }

    public static final class PendingTransfer {
        public final long id;
        public final String payload;
        public final String createdAt;
        public final int synced;
        public final String serverCode;
        public final String error;

        PendingTransfer(long id, String payload, String createdAt, int synced, String serverCode, String error) {
            this.id = id;
            this.payload = payload;
            this.createdAt = createdAt;
            this.synced = synced;
            this.serverCode = serverCode;
            this.error = error;
        }
    }

    public LocalStore(Context context) {
        super(context, DB_NAME, null, DB_VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE cache (cache_key TEXT PRIMARY KEY, json_value TEXT NOT NULL, updated_at TEXT)");
        db.execSQL("CREATE TABLE receipts (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "payload TEXT NOT NULL," +
                "created_at TEXT NOT NULL," +
                "synced INTEGER NOT NULL DEFAULT 0," +
                "server_code TEXT," +
                "error TEXT)");
        createStocktakeTable(db);
        createTransferTable(db);
    }

    private void createStocktakeTable(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS stocktakes (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "payload TEXT NOT NULL," +
                "created_at TEXT NOT NULL," +
                "synced INTEGER NOT NULL DEFAULT 0," +
                "server_code TEXT," +
                "error TEXT," +
                "conflict_json TEXT)");
    }

    private void createTransferTable(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS transfers (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "payload TEXT NOT NULL," +
                "created_at TEXT NOT NULL," +
                "synced INTEGER NOT NULL DEFAULT 0," +
                "server_code TEXT," +
                "error TEXT)");
    }

    private void addColumnIfMissing(SQLiteDatabase db, String table, String column, String definition) {
        try (Cursor c = db.rawQuery("PRAGMA table_info(" + table + ")", null)) {
            while (c.moveToNext()) {
                if (column.equals(c.getString(1))) return;
            }
        }
        db.execSQL("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // Existing receipts and cache must survive an APK upgrade.
        if (oldVersion < 2) createStocktakeTable(db);
        if (oldVersion < 3) {
            for (String table : new String[]{"receipts", "stocktakes"}) {
                db.execSQL("UPDATE " + table + " SET synced=2 WHERE synced=0 AND error IS NOT NULL");
            }
        }
        if (oldVersion < 4) {
            addColumnIfMissing(db, "stocktakes", "conflict_json", "TEXT");
        }
        if (oldVersion < 5) {
            createTransferTable(db);
        }
    }

    public void putCache(String key, String json, String updatedAt) {
        ContentValues values = new ContentValues();
        values.put("cache_key", key);
        values.put("json_value", json);
        values.put("updated_at", updatedAt);
        if (getWritableDatabase().replaceOrThrow("cache", null, values) < 0)
            throw new IllegalStateException("Không lưu được dữ liệu.");
    }

    public String getCache(String key) {
        try (Cursor c = getReadableDatabase().query(
                "cache", new String[]{"json_value"}, "cache_key=?", new String[]{key},
                null, null, null)) {
            return c.moveToFirst() ? c.getString(0) : "[]";
        }
    }

    public String getCacheUpdatedAt(String key) {
        try (Cursor c = getReadableDatabase().query(
                "cache", new String[]{"updated_at"}, "cache_key=?", new String[]{key},
                null, null, null)) {
            return c.moveToFirst() ? c.getString(0) : null;
        }
    }

    public long saveReceipt(JSONObject payload, String createdAt) {
        ContentValues values = new ContentValues();
        values.put("payload", payload.toString());
        values.put("created_at", createdAt);
        values.put("synced", 0);
        return getWritableDatabase().insertOrThrow("receipts", null, values);
    }

    public void updateReceipt(long id, JSONObject payload) {
        ContentValues values = new ContentValues();
        values.put("payload", payload.toString());
        values.put("error", (String) null);
        if (getWritableDatabase().update("receipts", values, "id=? AND synced=0",
                new String[]{String.valueOf(id)}) != 1) throw new IllegalStateException("Phiếu đã bị khóa.");
    }

    public void deleteUnsynced(long id) {
        getWritableDatabase().delete("receipts", "id=? AND synced=0", new String[]{String.valueOf(id)});
    }

    public List<PendingReceipt> listReceipts() {
        List<PendingReceipt> result = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query(
                "receipts",
                new String[]{"id", "payload", "created_at", "synced", "server_code", "error"},
                null, null, null, null, "id DESC")) {
            while (c.moveToNext()) {
                result.add(new PendingReceipt(
                        c.getLong(0), c.getString(1), c.getString(2), c.getInt(3),
                        c.isNull(4) ? null : c.getString(4),
                        c.isNull(5) ? null : c.getString(5)
                ));
            }
        }
        return result;
    }

    public List<PendingReceipt> listUnsynced() {
        List<PendingReceipt> result = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query(
                "receipts",
                new String[]{"id", "payload", "created_at", "synced", "server_code", "error"},
                "synced NOT IN (1,5)", null, null, null, "id ASC")) {
            while (c.moveToNext()) {
                result.add(new PendingReceipt(
                        c.getLong(0), c.getString(1), c.getString(2), c.getInt(3),
                        c.isNull(4) ? null : c.getString(4),
                        c.isNull(5) ? null : c.getString(5)
                ));
            }
        }
        return result;
    }

    public int pendingCount() {
        try (Cursor c = getReadableDatabase().rawQuery("SELECT COUNT(*) FROM receipts WHERE synced NOT IN (1,5)", null)) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    public long saveStocktake(JSONObject payload, String createdAt) {
        ContentValues values = new ContentValues();
        values.put("payload", payload.toString());
        values.put("created_at", createdAt);
        return getWritableDatabase().insertOrThrow("stocktakes", null, values);
    }

    public void updateStocktake(long id, JSONObject payload) {
        ContentValues values = new ContentValues();
        values.put("payload", payload.toString());
        values.putNull("error");
        values.putNull("conflict_json");
        // Editing always uses a new client_sync_id supplied by the screen.
        values.put("synced", READY);
        if (getWritableDatabase().update("stocktakes", values, "id=? AND synced IN (0,4)",
                new String[]{String.valueOf(id)}) != 1) throw new IllegalStateException("Phiếu đã bị khóa.");
    }

    public void deleteUnsyncedStocktake(long id) {
        getWritableDatabase().delete(
                "stocktakes", "id=? AND synced IN (0,4)", new String[]{String.valueOf(id)});
    }

    private List<PendingStocktake> readStocktakes(boolean pendingOnly) {
        List<PendingStocktake> rows = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query(
                "stocktakes",
                new String[]{"id", "payload", "created_at", "synced", "server_code", "error", "conflict_json"},
                pendingOnly ? "synced NOT IN (1,5)" : null,
                null, null, null, pendingOnly ? "id ASC" : "id DESC")) {
            while (c.moveToNext()) {
                rows.add(new PendingStocktake(
                        c.getLong(0), c.getString(1), c.getString(2), c.getInt(3),
                        c.isNull(4) ? null : c.getString(4),
                        c.isNull(5) ? null : c.getString(5),
                        c.isNull(6) ? null : c.getString(6)
                ));
            }
        }
        return rows;
    }

    public List<PendingStocktake> listStocktakes() {
        return readStocktakes(false);
    }

    public List<PendingStocktake> listUnsyncedStocktakes() {
        return readStocktakes(true);
    }

    public int pendingStocktakeCount() {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM stocktakes WHERE synced NOT IN (1,5)", null)) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    public int actionNeededStocktakeCount() {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM stocktakes WHERE synced IN (3,4)", null)) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    public int readyStocktakeCount() {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM stocktakes WHERE synced IN (0,2)", null)) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    public long saveTransfer(JSONObject payload, String createdAt) {
        ContentValues values = new ContentValues();
        values.put("payload", payload.toString());
        values.put("created_at", createdAt);
        values.put("synced", READY);
        return getWritableDatabase().insertOrThrow("transfers", null, values);
    }

    public void updateTransfer(long id, JSONObject payload) {
        ContentValues values = new ContentValues();
        values.put("payload", payload.toString());
        values.putNull("error");
        if (getWritableDatabase().update("transfers", values, "id=? AND synced=0",
                new String[]{String.valueOf(id)}) != 1) throw new IllegalStateException("Phiếu chuyển đã bị khóa.");
    }

    public void deleteUnsyncedTransfer(long id) {
        getWritableDatabase().delete("transfers", "id=? AND synced=0", new String[]{String.valueOf(id)});
    }

    private List<PendingTransfer> readTransfers(boolean pendingOnly) {
        List<PendingTransfer> rows = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query(
                "transfers",
                new String[]{"id", "payload", "created_at", "synced", "server_code", "error"},
                pendingOnly ? "synced NOT IN (1,5)" : null,
                null, null, null, pendingOnly ? "id ASC" : "id DESC")) {
            while (c.moveToNext()) {
                rows.add(new PendingTransfer(
                        c.getLong(0), c.getString(1), c.getString(2), c.getInt(3),
                        c.isNull(4) ? null : c.getString(4),
                        c.isNull(5) ? null : c.getString(5)
                ));
            }
        }
        return rows;
    }

    public List<PendingTransfer> listTransfers() {
        return readTransfers(false);
    }

    public List<PendingTransfer> listUnsyncedTransfers() {
        return readTransfers(true);
    }

    public int pendingTransferCount() {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM transfers WHERE synced NOT IN (1,5)", null)) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    boolean claimTransfer(long id, String payload) {
        ContentValues v = new ContentValues();
        v.put("synced", UNCERTAIN);
        v.putNull("error");
        return getWritableDatabase().update("transfers", v,
                "id=? AND synced IN (0,2) AND payload=?", new String[]{String.valueOf(id), payload}) == 1;
    }

    void finishTransfer(long id, int state, String code, String error) {
        ContentValues v = new ContentValues();
        v.put("synced", state);
        v.put("server_code", code);
        v.put("error", error);
        if (getWritableDatabase().update("transfers", v,
                "id=? AND synced=2", new String[]{String.valueOf(id)}) != 1)
            throw new IllegalStateException("Không lưu được biên nhận chuyển tiền.");
    }

    void reviewedTransfer(long id, String code) {
        ContentValues v = new ContentValues();
        v.put("synced", REVIEWED);
        v.putNull("error");
        getWritableDatabase().update("transfers", v,
                "id=? AND synced=3 AND COALESCE(server_code, '')=?",
                new String[]{String.valueOf(id), code == null ? "" : code});
    }

    boolean claim(boolean purchase, long id, String payload) {
        ContentValues v = new ContentValues();
        v.put("synced", UNCERTAIN);
        v.putNull("error");
        return getWritableDatabase().update(purchase ? "receipts" : "stocktakes", v,
                "id=? AND synced IN (0,2) AND payload=?", new String[]{String.valueOf(id), payload}) == 1;
    }

    void finish(boolean purchase, long id, int state, String code, String error) {
        finish(purchase, id, state, code, error, null);
    }

    void finish(boolean purchase, long id, int state, String code, String error, String conflictJson) {
        ContentValues v = new ContentValues();
        v.put("synced", state);
        v.put("server_code", code);
        v.put("error", error);
        if (!purchase) {
            if (conflictJson == null) v.putNull("conflict_json");
            else v.put("conflict_json", conflictJson);
        }
        if (getWritableDatabase().update(purchase ? "receipts" : "stocktakes", v,
                "id=? AND synced=2", new String[]{String.valueOf(id)}) != 1)
            throw new IllegalStateException("Không lưu được biên nhận.");
    }

    void markStocktakeRecount(long id, String error, String conflictJson) {
        ContentValues v = new ContentValues();
        v.put("synced", RECOUNT);
        v.put("error", error);
        if (conflictJson == null) v.putNull("conflict_json");
        else v.put("conflict_json", conflictJson);
        getWritableDatabase().update("stocktakes", v,
                "id=? AND synced=0", new String[]{String.valueOf(id)});
    }

    void reviewed(boolean purchase, long id, String code) {
        ContentValues v = new ContentValues();
        v.put("synced", REVIEWED);
        v.putNull("error");
        getWritableDatabase().update(purchase ? "receipts" : "stocktakes", v,
                "id=? AND synced=3 AND COALESCE(server_code, '')=?",
                new String[]{String.valueOf(id), code == null ? "" : code});
    }

    void saveSnapshot(JSONObject data, String tag, String stamp, String pin) throws Exception {
        java.util.Set<Integer> items = new java.util.HashSet<>();
        for (String name : GROUPS) {
            JSONArray rows = data.getJSONArray(name);
            boolean linked = name.equals("inventory") || name.equals("purchase_defaults");
            java.util.Set<Integer> ids = new java.util.HashSet<>();
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.getJSONObject(i);
                int id = row.getInt(linked ? "item_id" : "id");
                if (id <= 0 || !ids.add(id)) throw new Exception("Dữ liệu trùng mã.");
                if (!linked) row.getString("name");
                if (name.equals("items")) {
                    row.getJSONArray("conversions");
                    items.add(id);
                } else if (name.equals("inventory")) {
                    row.getLong("stock_revision");
                    row.getDouble("stock_quantity");
                    row.getBoolean("is_stock_tracked");
                } else if (name.equals("purchase_defaults")) row.getJSONArray("unit_prices");
            }
            if (linked && !items.equals(ids)) throw new Exception("Dữ liệu hàng hóa chưa đủ.");
        }
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            for (String name : GROUPS) putCache(name, data.getJSONArray(name).toString(), stamp);
            putCache("etag", tag, stamp);
            putCache("snapshot_pin", pin, stamp);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }

    public static JSONArray asArray(String json) {
        try { return new JSONArray(json); } catch (Exception ignored) { return new JSONArray(); }
    }
}

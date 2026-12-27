package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** Shared stocktake diff, formatting, and conflict-resolution helpers. */
final class StocktakeHelper {
    private static final DecimalFormat NUMBER = new DecimalFormat("0.###", DecimalFormatSymbols.getInstance(Locale.US));
    private static final double EPS = 1e-6;

    static final int CONFLICT_BORDER = 0xFFF5C2BE;
    static final int CONFLICT_SURFACE = 0xFFFFFCFB;
    static final int PENDING_BORDER = 0xFFF0D2A2;
    static final int PENDING_SURFACE = 0xFFFFFDFA;
    static final int GREEN_BORDER = 0xFFC7E3D2;
    static final int PREVIEW_BG = 0xFFF7FAF8;

    private StocktakeHelper() {}

    static String formatQty(double value) {
        if (Math.abs(value) < EPS) return "0";
        return NUMBER.format(value);
    }

    static String formatDelta(double delta, String unit) {
        String suffix = unit == null || unit.isEmpty() ? "" : " " + unit;
        if (Math.abs(delta) < EPS) return "0" + suffix + " (Khớp)";
        return (delta > 0 ? "+" : "") + NUMBER.format(delta) + suffix;
    }

    static String formatTime(String iso) {
        if (iso == null || iso.length() < 10) return iso == null ? "" : iso;
        try {
            Date d = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse(iso);
            return new SimpleDateFormat("dd/MM/yyyy HH:mm", Locale.getDefault()).format(d);
        } catch (Exception ignored) {
            return iso;
        }
    }

    static Double parseNonNegative(String raw) {
        if (raw == null) return null;
        String cleaned = raw.trim().replace(',', '.');
        if (cleaned.isEmpty()) return null;
        try {
            double val = Double.parseDouble(cleaned);
            if (Double.isNaN(val) || Double.isInfinite(val)) return null;
            return val;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    static Map<Integer, JSONObject> inventoryMap(JSONArray inventory) {
        Map<Integer, JSONObject> map = new HashMap<>();
        if (inventory == null) return map;
        for (int i = 0; i < inventory.length(); i++) {
            JSONObject row = inventory.optJSONObject(i);
            if (row != null) map.put(row.optInt("item_id"), row);
        }
        return map;
    }

    static Map<Integer, JSONObject> conflictMap(String conflictJson) {
        Map<Integer, JSONObject> map = new HashMap<>();
        if (conflictJson == null || conflictJson.trim().isEmpty()) return map;
        try {
            JSONArray rows = new JSONArray(conflictJson);
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row != null) map.put(row.optInt("item_id"), row);
            }
        } catch (Exception ignored) {}
        return map;
    }

    static Set<Integer> pendingItemIds(LocalStore store, long excludeStocktakeId) {
        Set<Integer> ids = new HashSet<>();
        for (LocalStore.PendingStocktake row : store.listUnsyncedStocktakes()) {
            if (row.id == excludeStocktakeId) continue;
            try {
                JSONArray items = new JSONObject(row.payload).optJSONArray("items");
                if (items == null) continue;
                for (int i = 0; i < items.length(); i++) {
                    JSONObject line = items.optJSONObject(i);
                    if (line != null) ids.add(line.optInt("item_id"));
                }
            } catch (Exception ignored) {}
        }
        return ids;
    }

    /** Pick whichever snapshot (cache or 409 conflict payload) has the newer stock_revision. */
    static boolean preferConflictSource(JSONObject cachedInv, JSONObject conflictItem) {
        if (conflictItem == null) return false;
        if (cachedInv == null) return true;
        long cachedRev = cachedInv.optLong("stock_revision", -1L);
        long conflictRev = conflictItem.optLong("current_revision", -1L);
        return conflictRev > cachedRev;
    }

    static double latestQuantity(JSONObject cachedInv, JSONObject conflictItem, double fallback) {
        if (preferConflictSource(cachedInv, conflictItem)) {
            return conflictItem.optDouble("current_quantity", fallback);
        }
        if (cachedInv != null) return cachedInv.optDouble("stock_quantity", fallback);
        return fallback;
    }

    static long latestRevision(JSONObject cachedInv, JSONObject conflictItem, long fallback) {
        if (preferConflictSource(cachedInv, conflictItem)) {
            return conflictItem.optLong("current_revision", fallback);
        }
        if (cachedInv != null) return cachedInv.optLong("stock_revision", fallback);
        return fallback;
    }

    static boolean latestTracked(JSONObject cachedInv, JSONObject conflictItem) {
        if (preferConflictSource(cachedInv, conflictItem)) {
            return conflictItem.optBoolean("is_stock_tracked", false);
        }
        if (cachedInv != null) return cachedInv.optBoolean("is_stock_tracked", false);
        return false;
    }

    static boolean isLineChanged(JSONObject line, JSONObject cachedInv, JSONObject conflictItem) {
        if (line == null) return false;
        if (cachedInv == null && conflictItem == null) return true;
        if (!latestTracked(cachedInv, conflictItem)) return true;
        double expectedQty = line.optDouble("expected_quantity", 0);
        long expectedRev = line.optLong("expected_revision", -1L);
        double newQty = latestQuantity(cachedInv, conflictItem, expectedQty);
        long newRev = latestRevision(cachedInv, conflictItem, expectedRev);
        return newRev != expectedRev || Math.abs(newQty - expectedQty) > EPS;
    }

    static String itemDisplayName(int itemId, JSONObject cachedInv, JSONObject conflictItem) {
        if (cachedInv != null) {
            String name = cachedInv.optString("item_name", "").trim();
            if (!name.isEmpty()) return name;
        }
        if (conflictItem != null) {
            String name = conflictItem.optString("item_name", "").trim();
            if (!name.isEmpty()) return name;
        }
        return "Mặt hàng #" + itemId;
    }
}

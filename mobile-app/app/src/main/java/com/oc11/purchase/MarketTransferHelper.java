package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.Normalizer;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/** Helpers for Shop Cash -> Market Cash transfers, matching PosQuickActions.tsx. */
final class MarketTransferHelper {
    static final int MARKET_CASH_ID = 3;
    static final String DEFAULT_DESCRIPTION = "Chuyển tiền đi chợ từ Android";

    private static final Set<String> SHOP_CASH_NAMES = new HashSet<>(Arrays.asList(
            "quỹ quán",
            "quỹ tiền mặt",
            "tiền mặt tại quán"
    ));

    private MarketTransferHelper() {}

    static JSONObject marketCashAccount(JSONArray funds) {
        if (funds == null) return null;
        for (int i = 0; i < funds.length(); i++) {
            JSONObject acc = funds.optJSONObject(i);
            if (acc == null) continue;
            if (acc.optInt("id") == MARKET_CASH_ID
                    && "CASH".equals(acc.optString("type"))
                    && acc.optBoolean("is_active", true)) {
                return acc;
            }
        }
        return null;
    }

    static JSONObject shopCashAccount(JSONArray funds) {
        if (funds == null) return null;
        JSONObject byNameMatch = null;
        int byNameCount = 0;
        JSONObject defaultMatch = null;
        int defaultCount = 0;
        JSONObject singleMatch = null;
        int cashCount = 0;

        for (int i = 0; i < funds.length(); i++) {
            JSONObject acc = funds.optJSONObject(i);
            if (acc == null) continue;
            int id = acc.optInt("id");
            if (id <= 0 || id == MARKET_CASH_ID) continue;
            if (!"CASH".equals(acc.optString("type")) || !acc.optBoolean("is_active", true)) continue;

            cashCount++;
            singleMatch = acc;

            String normalized = Normalizer.normalize(acc.optString("name", ""), Normalizer.Form.NFC)
                    .trim().toLowerCase(new Locale("vi", "VN"));
            if (SHOP_CASH_NAMES.contains(normalized)) {
                byNameCount++;
                byNameMatch = acc;
            }
            if (acc.optBoolean("is_default", false)) {
                defaultCount++;
                defaultMatch = acc;
            }
        }

        if (byNameCount == 1) return byNameMatch;
        if (byNameCount > 1) return null;
        if (defaultCount == 1) return defaultMatch;
        return cashCount == 1 ? singleMatch : null;
    }

    static boolean hasBalance(JSONObject account) {
        return account != null && account.has("current_balance") && !account.isNull("current_balance");
    }

    static long balanceOf(JSONObject account) {
        return account == null ? 0L : account.optLong("current_balance", 0L);
    }

    static Long parsePositiveVnd(String raw) {
        if (raw == null) return null;
        String cleaned = raw.trim().replace(".", "").replace(",", "").replace(" ", "");
        if (cleaned.isEmpty() || !cleaned.matches("[0-9]+")) return null;
        try {
            long value = Long.parseLong(cleaned);
            return value > 0 ? value : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    static long pendingOutgoingAmount(
            List<LocalStore.PendingTransfer> unsynced, int fromAccountId, long excludeTransferId) {
        if (unsynced == null) return 0L;
        long total = 0L;
        for (LocalStore.PendingTransfer row : unsynced) {
            if (row == null || row.id == excludeTransferId) continue;
            if (row.synced == LocalStore.RECEIVED || row.synced == LocalStore.REVIEWED) continue;
            try {
                JSONObject payload = new JSONObject(row.payload);
                if (payload.optInt("from_fund_account_id") == fromAccountId) {
                    long amt = payload.optLong("amount", 0L);
                    if (amt > 0) total += amt;
                }
            } catch (Exception ignored) {}
        }
        return total;
    }

    static JSONObject buildPayload(
            String syncId,
            int fromId,
            int toId,
            long amount,
            String transactionTime,
            String note) throws Exception {
        JSONObject payload = new JSONObject();
        payload.put("client_sync_id", syncId);
        payload.put("from_fund_account_id", fromId);
        payload.put("to_fund_account_id", toId);
        payload.put("amount", amount);
        payload.put("transaction_time", transactionTime);
        payload.put("description", DEFAULT_DESCRIPTION);
        String cleanedNote = note == null ? "" : note.trim();
        payload.put("note", cleanedNote.isEmpty() ? JSONObject.NULL : cleanedNote);
        return payload;
    }
}

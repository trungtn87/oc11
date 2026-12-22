package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.ParsePosition;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Pattern;

final class ReceiptHistory {
    private static final Pattern DAY_FORMAT = Pattern.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}");

    static final class Entry {
        final LocalStore.PendingReceipt receipt;
        final int supplierId;
        final String time;
        final int fundId;
        final String accountType;
        final long amount;

        Entry(LocalStore.PendingReceipt receipt, JSONObject payload, String time) {
            this.receipt = receipt;
            this.supplierId = payload.optInt("supplier_id");
            this.time = time;
            JSONObject payment = payload.optJSONObject("payment");
            this.fundId = payment == null ? 0 : Math.max(0, payment.optInt("fund_account_id"));
            this.accountType = payment == null ? "" : payment.optString("account_type");
            this.amount = totalOf(payload.optJSONArray("items"));
        }
    }

    static final class FundTotal {
        final int id;
        final String accountType;
        long amount;

        FundTotal(int id, String accountType) {
            this.id = id;
            this.accountType = accountType;
        }
    }

    static final class Day {
        final String key;
        final List<Entry> entries = new ArrayList<>();
        final Map<Integer, FundTotal> funds = new LinkedHashMap<>();
        long total;

        Day(String key) {
            this.key = key;
        }

        void finish() {
            entries.sort(Comparator.comparing((Entry entry) -> entry.time)
                    .thenComparingLong(entry -> entry.receipt.id).reversed());
            for (Entry entry : entries) {
                FundTotal fund = funds.computeIfAbsent(entry.fundId,
                        id -> new FundTotal(id, entry.accountType));
                fund.amount += entry.amount;
                total += entry.amount;
            }
        }
    }

    static List<Day> group(List<LocalStore.PendingReceipt> receipts) {
        Map<String, Day> days = new TreeMap<>(Collections.reverseOrder());
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        format.setLenient(false);
        for (LocalStore.PendingReceipt receipt : receipts) {
            JSONObject payload;
            try {
                payload = new JSONObject(receipt.payload);
            } catch (JSONException malformedReceipt) {
                // As with the flat history, an unreadable local payload cannot be displayed.
                continue;
            }

            String time = payload.optString("receipt_time");
            String day = dateKey(time, format);
            if (day.isEmpty()) {
                time = receipt.createdAt;
                day = dateKey(time, format);
            }
            days.computeIfAbsent(day, Day::new).entries.add(new Entry(receipt, payload, time));
        }

        List<Day> grouped = new ArrayList<>(days.values());
        for (Day day : grouped) day.finish();
        return grouped;
    }

    private static String dateKey(String value, SimpleDateFormat format) {
        if (value == null || value.length() < 10) return "";
        String day = value.substring(0, 10);
        if (!DAY_FORMAT.matcher(day).matches()) return "";
        ParsePosition position = new ParsePosition(0);
        return format.parse(day, position) != null && position.getIndex() == day.length() ? day : "";
    }

    static long totalOf(JSONArray lines) {
        long total = 0;
        if (lines != null) {
            for (int i = 0; i < lines.length(); i++) {
                JSONObject line = lines.optJSONObject(i);
                if (line != null) {
                    total += PurchaseMath.lineTotal(line.optDouble("quantity", 0), line.optLong("unit_price", 0));
                }
            }
        }
        return total;
    }
}

package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Map;

final class PurchaseCatalog {
    static final int MARKET_BANK_FUND_ID = 1;
    static final int MARKET_CASH_FUND_ID = 3;

    private PurchaseCatalog() {}

    static JSONObject selectFund(JSONArray funds, String type) {
        int preferred = "CASH".equals(type) ? MARKET_CASH_FUND_ID : MARKET_BANK_FUND_ID;
        JSONObject first = null, defaultFund = null;
        for (int i = 0; i < funds.length(); i++) {
            JSONObject fund = funds.optJSONObject(i);
            if (fund == null || fund.optInt("id") <= 0 || !type.equals(fund.optString("type"))
                    || !fund.optBoolean("is_active", true)) continue;
            if (fund.optInt("id") == preferred) return fund;
            if (first == null) first = fund;
            if (defaultFund == null && fund.optBoolean("is_default")) defaultFund = fund;
        }
        return defaultFund == null ? first : defaultFund;
    }

    static Map<Integer, String> suppliers(JSONArray rows) {
        Map<Integer, String> names = new LinkedHashMap<>();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row != null && row.optInt("id") > 0) names.put(row.optInt("id"), row.optString("name"));
        }
        return names;
    }

    static boolean missingSupplier(Map<Integer, String> suppliers, int id) {
        return id <= 0 || !suppliers.containsKey(id);
    }
}

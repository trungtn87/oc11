package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Map;

import static org.junit.Assert.*;

public class PurchaseCatalogTest {
    private static JSONObject fund(int id, String type, boolean active, boolean isDefault) throws Exception {
        return new JSONObject().put("id", id).put("type", type)
                .put("is_active", active).put("is_default", isDefault);
    }

    @Test public void prefersActiveMarketFundsOverDefaults() throws Exception {
        JSONArray funds = new JSONArray().put(fund(5, "BANK", true, true)).put(fund(6, "CASH", true, true))
                .put(fund(1, "BANK", true, false)).put(fund(3, "CASH", true, false));
        assertEquals(1, PurchaseCatalog.selectFund(funds, "BANK").getInt("id"));
        assertEquals(3, PurchaseCatalog.selectFund(funds, "CASH").getInt("id"));
    }

    @Test public void fallsBackToDefaultThenFirstActiveOfSameType() throws Exception {
        JSONArray funds = new JSONArray().put(fund(4, "CASH", false, true))
                .put(fund(5, "CASH", true, false)).put(fund(6, "CASH", true, false))
                .put(fund(7, "BANK", true, false)).put(fund(8, "BANK", true, true));
        assertEquals(5, PurchaseCatalog.selectFund(funds, "CASH").getInt("id"));
        assertEquals(8, PurchaseCatalog.selectFund(funds, "BANK").getInt("id"));
    }

    @Test public void skipsInactiveOrWrongTypePreferredFund() throws Exception {
        JSONArray funds = new JSONArray().put(fund(1, "BANK", false, true))
                .put(fund(3, "BANK", true, false)).put(fund(8, "BANK", true, true));
        assertNull(PurchaseCatalog.selectFund(funds, "CASH"));
        assertEquals(8, PurchaseCatalog.selectFund(funds, "BANK").getInt("id"));
    }

    @Test public void missingSupplierAndPlaceholderRequireReselection() throws Exception {
        Map<Integer, String> suppliers = PurchaseCatalog.suppliers(
                new JSONArray().put(new JSONObject().put("id", 2).put("name", "QA")));
        assertFalse(PurchaseCatalog.missingSupplier(suppliers, 2));
        assertTrue(PurchaseCatalog.missingSupplier(suppliers, 1));
        assertTrue(PurchaseCatalog.missingSupplier(suppliers, -1));
        assertTrue(PurchaseCatalog.missingSupplier(PurchaseCatalog.suppliers(new JSONArray()), 2));
    }
}

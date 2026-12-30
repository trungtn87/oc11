package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class MarketTransferHelperTest {
    @Test public void selectsShopAndMarketCashMatchingPosRules() throws Exception {
        JSONArray funds = new JSONArray()
                .put(new JSONObject().put("id", 1).put("name", "BIDV").put("type", "BANK").put("is_active", true))
                .put(new JSONObject().put("id", 3).put("name", "Đi chợ").put("type", "CASH").put("is_active", true).put("current_balance", 500000))
                .put(new JSONObject().put("id", 4).put("name", "Quán").put("type", "CASH").put("is_active", true).put("is_default", true).put("current_balance", 6000000));

        JSONObject market = MarketTransferHelper.marketCashAccount(funds);
        JSONObject shop = MarketTransferHelper.shopCashAccount(funds);
        assertNotNull(market);
        assertNotNull(shop);
        assertEquals(3, market.getInt("id"));
        assertEquals(4, shop.getInt("id"));
        assertTrue(MarketTransferHelper.hasBalance(shop));
        assertEquals(6000000L, MarketTransferHelper.balanceOf(shop));
    }

    @Test public void prefersUniqueNamedShopCashAccountWhenMultipleExist() throws Exception {
        JSONArray funds = new JSONArray()
                .put(new JSONObject().put("id", 3).put("name", "Đi chợ").put("type", "CASH").put("is_active", true))
                .put(new JSONObject().put("id", 4).put("name", "Quỹ quán").put("type", "CASH").put("is_active", true).put("is_default", false))
                .put(new JSONObject().put("id", 5).put("name", "Két phụ").put("type", "CASH").put("is_active", true).put("is_default", true));

        JSONObject shop = MarketTransferHelper.shopCashAccount(funds);
        assertNotNull(shop);
        assertEquals(4, shop.getInt("id"));
        assertFalse(MarketTransferHelper.hasBalance(shop));
    }

    @Test public void returnsNullWhenMarketOrShopAccountMissing() throws Exception {
        JSONArray onlyMarket = new JSONArray()
                .put(new JSONObject().put("id", 3).put("name", "Đi chợ").put("type", "CASH").put("is_active", true));
        assertNotNull(MarketTransferHelper.marketCashAccount(onlyMarket));
        assertNull(MarketTransferHelper.shopCashAccount(onlyMarket));
    }

    @Test public void parsesPositiveVndAmounts() {
        assertEquals(Long.valueOf(1000000L), MarketTransferHelper.parsePositiveVnd("1000000"));
        assertEquals(Long.valueOf(1500000L), MarketTransferHelper.parsePositiveVnd("1.500.000"));
        assertEquals(Long.valueOf(500000L), MarketTransferHelper.parsePositiveVnd(" 500,000 "));
        assertNull(MarketTransferHelper.parsePositiveVnd("0"));
        assertNull(MarketTransferHelper.parsePositiveVnd("-50000"));
        assertNull(MarketTransferHelper.parsePositiveVnd("abc"));
        assertNull(MarketTransferHelper.parsePositiveVnd(""));
    }

    @Test public void sumsPendingOutgoingTransfersExcludingSelf() throws Exception {
        JSONObject p1 = MarketTransferHelper.buildPayload("sync-0001", 4, 3, 500000, "2026-12-30T15:00:00", null);
        JSONObject p2 = MarketTransferHelper.buildPayload("sync-0002", 4, 3, 300000, "2026-12-30T15:05:00", "Thêm");
        JSONObject p3 = MarketTransferHelper.buildPayload("sync-0003", 9, 3, 200000, "2026-12-30T15:06:00", null);

        LocalStore.PendingTransfer t1 = new LocalStore.PendingTransfer(1, p1.toString(), "2026-12-30T15:00:00", LocalStore.READY, null, null);
        LocalStore.PendingTransfer t2 = new LocalStore.PendingTransfer(2, p2.toString(), "2026-12-30T15:05:00", LocalStore.UNCERTAIN, null, null);
        LocalStore.PendingTransfer t3 = new LocalStore.PendingTransfer(3, p3.toString(), "2026-12-30T15:06:00", LocalStore.READY, null, null);
        LocalStore.PendingTransfer t4 = new LocalStore.PendingTransfer(4, p1.toString(), "2026-12-30T15:07:00", LocalStore.RECEIVED, "PC-1, PT-1", null);

        assertEquals(800000L, MarketTransferHelper.pendingOutgoingAmount(Arrays.asList(t1, t2, t3, t4), 4, 0));
        assertEquals(300000L, MarketTransferHelper.pendingOutgoingAmount(Arrays.asList(t1, t2, t3, t4), 4, 1));
        assertEquals(0L, MarketTransferHelper.pendingOutgoingAmount(Collections.emptyList(), 4, 0));
        assertEquals("Chuyển tiền đi chợ từ Android", p1.getString("description"));
        assertTrue(p1.isNull("note"));
        assertEquals("Thêm", p2.getString("note"));
    }
}

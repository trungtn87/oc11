package com.oc11.posmini;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class PosMiniModelsTest {
    @Test
    public void parsePairQrPayloadValidCloud() throws Exception {
        String raw = "{\"mode\":\"cloud\",\"url\":\"https://oc11-sync-api.trungtn87.workers.dev/\",\"pc\":\"store12345678\",\"name\":\"Quán Ốc 11\",\"ticket\":\"tkt_abc123\"}";
        PosMiniModels.PairQrPayload qr = PosMiniModels.PairQrPayload.parse(raw);
        assertEquals("https://oc11-sync-api.trungtn87.workers.dev", qr.url);
        assertEquals("store12345678", qr.pc);
        assertEquals("Quán Ốc 11", qr.name);
        assertEquals("tkt_abc123", qr.ticket);
    }

    @Test(expected = Exception.class)
    public void parsePairQrRejectsNonCloudMode() throws Exception {
        PosMiniModels.PairQrPayload.parse("{\"mode\":\"lan\",\"url\":\"https://example.com\",\"pc\":\"store12345678\",\"ticket\":\"t1\"}");
    }

    @Test(expected = Exception.class)
    public void parsePairQrRejectsHttpUrl() throws Exception {
        PosMiniModels.PairQrPayload.parse("{\"mode\":\"cloud\",\"url\":\"http://example.com\",\"pc\":\"store12345678\",\"ticket\":\"t1\"}");
    }

    @Test
    public void parseBootstrapDataMapsTablesMenuOptionsFundsAndOrders() throws Exception {
        String raw = "{"
                + "\"store_id\":\"store12345678\","
                + "\"business_day\":\"2026-06-01\","
                + "\"areas\":[{\"id\":1,\"name\":\"Tầng 1\",\"display_order\":1,\"is_active\":true},"
                + "{\"id\":2,\"name\":\"Ship\",\"display_order\":2,\"is_active\":true}],"
                + "\"tables\":[{\"id\":10,\"area_id\":1,\"name\":\"Bàn 1\",\"seats\":4,\"display_order\":1,\"is_active\":true},"
                + "{\"id\":11,\"area_id\":1,\"name\":\"Bàn 2\",\"seats\":4,\"display_order\":2,\"is_active\":true}],"
                + "\"menu_groups\":[{\"id\":5,\"name\":\"Hải sản\",\"display_order\":1},{\"id\":6,\"name\":\"Đồ uống\",\"display_order\":2}],"
                + "\"menu_items\":["
                + "{\"id\":100,\"name\":\"Ốc hương\",\"menu_group_id\":5,\"unit_name\":\"Đĩa\",\"base_price\":150000,\"display_order\":1,\"options\":["
                + "{\"id\":201,\"menu_item_id\":100,\"service_option_name\":\"Hấp sả\",\"extra_price\":0,\"sale_price\":150000,\"display_order\":1},"
                + "{\"id\":202,\"menu_item_id\":100,\"service_option_name\":\"Sốt trứng muối\",\"extra_price\":15000,\"sale_price\":165000,\"display_order\":2}"
                + "]},"
                + "{\"id\":101,\"name\":\"Bia Tiger\",\"menu_group_id\":6,\"unit_name\":\"Lon\",\"base_price\":25000,\"display_order\":2,\"options\":[]}"
                + "],"
                + "\"fund_accounts\":["
                + "{\"id\":2,\"name\":\"BIDV\",\"type\":\"BANK\",\"is_default\":false,\"is_active\":true},"
                + "{\"id\":1,\"name\":\"Quán\",\"type\":\"CASH\",\"is_default\":true,\"is_active\":true},"
                + "{\"id\":3,\"name\":\"Cũ\",\"type\":\"CASH\",\"is_default\":false,\"is_active\":false}"
                + "],"
                + "\"open_orders\":[{"
                + "\"id\":501,\"order_code\":\"MB260601001\",\"status\":\"OPEN\",\"order_type\":\"DINE_IN\","
                + "\"table_id\":10,\"order_time\":\"2026-06-01 18:10:00\",\"total_amount\":330000,\"version\":2,"
                + "\"items\":[{\"menu_item_id\":100,\"menu_item_option_id\":202,\"item_name_snapshot\":\"Ốc hương\","
                + "\"option_name_snapshot\":\"Sốt trứng muối\",\"unit_name_snapshot\":\"Đĩa\",\"quantity\":2,\"unit_price\":165000}]"
                + "}],"
                + "\"paid_orders\":[{"
                + "\"id\":500,\"order_code\":\"MB260601000\",\"status\":\"PAID\",\"order_type\":\"TAKEAWAY\","
                + "\"table_id\":null,\"order_time\":\"2026-06-01 17:00:00\",\"paid_at\":\"2026-06-01 17:20:00\","
                + "\"settlement_status\":\"PAID\",\"fund_account_id\":1,\"subtotal_amount\":50000,"
                + "\"discount_amount\":5000,\"total_amount\":45000,\"actual_received_amount\":50000,\"received_difference\":5000,"
                + "\"items\":[{\"menu_item_id\":101,\"item_name_snapshot\":\"Bia Tiger\",\"unit_name_snapshot\":\"Lon\",\"quantity\":2,\"unit_price\":25000}]"
                + "}]"
                + "}";

        PosMiniModels.BootstrapData data = PosMiniModels.BootstrapData.parse(new JSONObject(raw));
        assertEquals("store12345678", data.storeId);
        assertEquals(2, data.areas.size());
        assertEquals(2, data.tables.size());
        assertEquals("Tầng 1", data.findAreaName(1));
        assertEquals("Bàn 1", data.findTableName(10));
        assertEquals("Mang về", data.findTableName(null));

        assertEquals(2, data.menuItems.size());
        PosMiniModels.MenuItem ocHuong = data.menuItems.get(0);
        assertTrue(ocHuong.hasExtraPrice);
        assertEquals(2, ocHuong.options.size());
        assertTrue(OrderMath.matchesSearch("trung muoi", ocHuong.searchKey));
        assertFalse(data.menuItems.get(1).hasExtraPrice);

        // Inactive fund accounts excluded; default comes first
        assertEquals(2, data.fundAccounts.size());
        assertNotNull(data.defaultFundAccount());
        assertEquals("Quán", data.defaultFundAccount().name);

        // Open order lookup by table
        PosMiniModels.OrderSummary open = data.findOpenOrderForTable(10);
        assertNotNull(open);
        assertEquals("MB260601001", open.orderCode);
        assertEquals(2, open.totalQty());
        assertEquals(330000L, open.subtotalAmount);
        assertNull(data.findOpenOrderForTable(11));

        // Paid order
        assertEquals(1, data.paidOrders.size());
        PosMiniModels.OrderSummary paid = data.paidOrders.get(0);
        assertTrue(paid.isPaid());
        assertTrue(paid.isTakeaway());
        assertEquals(45000L, paid.totalAmount);
        assertEquals(5000L, paid.discountAmount);
    }

    @Test
    public void orderLineCartKeyDistinguishesOptionAndNote() throws Exception {
        PosMiniModels.OrderLine a = new PosMiniModels.OrderLine(1, 2, "Ốc hương", "Rang muối", "Đĩa", 1, 150000, "Ít cay");
        PosMiniModels.OrderLine b = new PosMiniModels.OrderLine(1, 2, "Ốc hương", "Rang muối", "Đĩa", 2, 150000, "it cay");
        PosMiniModels.OrderLine c = new PosMiniModels.OrderLine(1, 3, "Ốc hương", "Hấp sả", "Đĩa", 1, 150000, "Ít cay");
        assertEquals(a.cartKey(), b.cartKey());
        assertFalse(a.cartKey().equals(c.cartKey()));

        JSONObject json = a.toJson();
        assertEquals(1, json.getInt("menu_item_id"));
        assertEquals(2, json.getInt("menu_item_option_id"));
        assertEquals(150000L, json.getLong("line_total"));
    }

    @Test
    public void parseBootstrapSupportsFlatOptionsAndRecentPaidOrders() throws Exception {
        String raw = "{"
                + "\"store_name\":\"Quán Ốc 11\","
                + "\"business_day\":\"2026-06-01\","
                + "\"areas\":[{\"id\":1,\"name\":\"Tầng 1\",\"display_order\":0}],"
                + "\"tables\":[{\"id\":10,\"area_id\":1,\"name\":\"Bàn 1\",\"seats\":4,\"display_order\":0}],"
                + "\"menu_groups\":[{\"id\":5,\"name\":\"Hải sản\",\"display_order\":0}],"
                + "\"menu_items\":[{\"id\":100,\"name\":\"Ốc hương\",\"menu_group_id\":5,\"unit_name\":\"Đĩa\",\"base_price\":150000,\"display_order\":0}],"
                + "\"menu_item_options\":["
                + "{\"id\":201,\"menu_item_id\":100,\"service_option_id\":1,\"option_name\":\"Hấp sả\",\"extra_price\":0,\"display_order\":0},"
                + "{\"id\":202,\"menu_item_id\":100,\"service_option_id\":2,\"option_name\":\"Phô mai\",\"extra_price\":25000,\"display_order\":1}"
                + "],"
                + "\"fund_accounts\":[{\"id\":1,\"name\":\"Quán\",\"type\":\"CASH\",\"is_default\":true}],"
                + "\"open_orders\":[],"
                + "\"recent_paid_orders\":[{"
                + "\"id\":500,\"order_code\":\"MB000001\",\"status\":\"PAID\",\"order_type\":\"TAKEAWAY\","
                + "\"table_id\":null,\"order_time\":\"2026-06-01 17:00:00\",\"paid_at\":\"2026-06-01 17:20:00\","
                + "\"settlement_status\":\"PAID\",\"fund_account_id\":1,\"total_amount\":175000,\"discount_amount\":0,"
                + "\"items\":[{\"menu_item_id\":100,\"menu_item_option_id\":202,\"item_name_snapshot\":\"Ốc hương\",\"option_name_snapshot\":\"Phô mai\",\"unit_name_snapshot\":\"Đĩa\",\"quantity\":1,\"unit_price\":175000,\"line_total\":175000}]"
                + "}]"
                + "}";

        PosMiniModels.BootstrapData data = PosMiniModels.BootstrapData.parse(new JSONObject(raw));
        assertEquals(1, data.menuItems.size());
        PosMiniModels.MenuItem ocHuong = data.menuItems.get(0);
        assertEquals(2, ocHuong.options.size());
        assertEquals(150000L, ocHuong.options.get(0).salePrice);
        assertEquals(175000L, ocHuong.options.get(1).salePrice);
        assertEquals(25000L, ocHuong.options.get(1).extraPrice);
        assertTrue(ocHuong.hasExtraPrice);
        assertEquals(1, data.paidOrders.size());
        assertEquals("MB000001", data.paidOrders.get(0).orderCode);
    }

    @Test
    public void sha256HexMatchesKnownDigest() throws Exception {
        assertEquals(
                "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
                PosMiniModels.sha256Hex("hello"));
    }
}

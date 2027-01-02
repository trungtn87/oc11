package com.oc11.posmini;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class OrderMathTest {
    @Test
    public void formatVndUsesDotGrouping() {
        assertEquals("0đ", OrderMath.formatVnd(0));
        assertEquals("500đ", OrderMath.formatVnd(500));
        assertEquals("35.000đ", OrderMath.formatVnd(35000));
        assertEquals("634.000đ", OrderMath.formatVnd(634000));
        assertEquals("1.250.000đ", OrderMath.formatVnd(1250000));
        assertEquals("-50.000đ", OrderMath.formatVnd(-50000));
    }

    @Test
    public void formatShortPlusHandlesThousandsAndExactVnd() {
        assertEquals("", OrderMath.formatShortPlus(0));
        assertEquals("", OrderMath.formatShortPlus(-1000));
        assertEquals("+100k", OrderMath.formatShortPlus(100000));
        assertEquals("+15k", OrderMath.formatShortPlus(15000));
        assertEquals("+15.500đ", OrderMath.formatShortPlus(15500));
    }

    @Test
    public void lineTotalIncludesExtraPriceAndGuardsNegatives() {
        assertEquals(330000L, OrderMath.lineTotal(150000, 15000, 2));
        assertEquals(0L, OrderMath.lineTotal(150000, 0, 0));
        assertEquals(0L, OrderMath.lineTotal(150000, 0, -2));
        assertEquals(0L, OrderMath.lineTotal(-1000, 0, 3));
    }

    @Test
    public void discountClampAndNetTotal() {
        assertEquals(0L, OrderMath.clampDiscount(200000, -5000));
        assertEquals(50000L, OrderMath.clampDiscount(200000, 50000));
        assertEquals(200000L, OrderMath.clampDiscount(200000, 999999));

        assertEquals(200000L, OrderMath.netTotal(200000, 0));
        assertEquals(150000L, OrderMath.netTotal(200000, 50000));
        assertEquals(0L, OrderMath.netTotal(200000, 500000));
    }

    @Test
    public void receivedDifferenceReportsChangeOrShortfall() {
        assertEquals(0L, OrderMath.receivedDifference(150000, 150000));
        assertEquals(50000L, OrderMath.receivedDifference(150000, 200000));
        assertEquals(-20000L, OrderMath.receivedDifference(150000, 130000));
    }

    @Test
    public void parseMoneyInputStripsFormatting() {
        assertEquals(0L, OrderMath.parseMoneyInput(""));
        assertEquals(0L, OrderMath.parseMoneyInput("abc"));
        assertEquals(634000L, OrderMath.parseMoneyInput("634.000đ"));
        assertEquals(125000L, OrderMath.parseMoneyInput("125,000"));
    }

    @Test
    public void normalizeSearchIsVietnameseAccentInsensitive() {
        assertEquals("oc huong sot trung muoi", OrderMath.normalizeSearch("Ốc hương sốt trứng muối"));
        assertEquals("dau hu chien gion", OrderMath.normalizeSearch("Đậu hũ chiên giòn"));
        assertEquals("dong bo du lieu", OrderMath.normalizeSearch("  ĐỒNG   BỘ  DỮ LIỆU "));
        assertTrue(OrderMath.matchesSearch(
                OrderMath.normalizeSearch("oc huong"),
                OrderMath.normalizeSearch("Ốc hương rang muối")));
        assertFalse(OrderMath.matchesSearch(
                OrderMath.normalizeSearch("lau thai"),
                OrderMath.normalizeSearch("Ốc hương rang muối")));
    }

    @Test
    public void cloudUrlAndStoreIdValidation() {
        assertTrue(OrderMath.isValidCloudUrl("https://oc11-sync-api.trungtn87.workers.dev"));
        assertTrue(OrderMath.isValidCloudUrl("https://oc11-sync-api.trungtn87.workers.dev/"));
        assertFalse(OrderMath.isValidCloudUrl("http://oc11-sync-api.trungtn87.workers.dev"));
        assertFalse(OrderMath.isValidCloudUrl("https://example.com?foo=bar"));
        assertEquals("https://example.com", OrderMath.normalizeCloudUrl("  https://example.com/// "));

        assertTrue(OrderMath.isValidStoreId("store1234abcd"));
        assertFalse(OrderMath.isValidStoreId("short"));
        assertFalse(OrderMath.isValidStoreId("bad-id-chars!"));
    }

    @Test
    public void formatTimeShortExtractsHourMinute() {
        assertEquals("19:45", OrderMath.formatTimeShort("2026-01-15 19:45:12"));
        assertEquals("20:05", OrderMath.formatTimeShort("2026-01-15T20:05:00Z"));
        assertEquals("08:30", OrderMath.formatTimeShort("08:30"));
        assertEquals("", OrderMath.formatTimeShort(null));
    }
}

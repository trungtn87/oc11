package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

public class PurchaseMathTest {
    @Test public void roundsHalfUpBeforeSummingLines() throws Exception {
        assertEquals(5001, PurchaseMath.lineTotal(0.5, 10001));
        // Binary multiplication yields 14.499999999999998.
        assertEquals(15, PurchaseMath.lineTotal(0.29, 50));
        JSONObject line = new JSONObject().put("quantity", 0.29).put("unit_price", 50);
        assertEquals(30, ReceiptHistory.totalOf(new JSONArray().put(line).put(line)));
        assertThrows(ArithmeticException.class, () -> PurchaseMath.lineTotal(2, Long.MAX_VALUE));
    }

    @Test public void acceptsWholeDongAndConsistentGrouping() {
        for (String value : new String[]{"15000", "15.000", "15,000", "15 000"})
            assertEquals(value, 15000, PurchaseMath.parsePrice(value));
        assertEquals(1234567, PurchaseMath.parsePrice(" 1.234.567 "));
        assertEquals(0, PurchaseMath.parsePrice("0"));
    }

    @Test public void rejectsNegativeDecimalMalformedAndOverflowPrices() {
        for (String value : new String[]{"-1", "-15.000", "15000.5", "1,50", "15 00", "1.234,567",
                "1234.567", "", "9223372036854775808"})
            assertThrows(value, IllegalArgumentException.class, () -> PurchaseMath.parsePrice(value));
    }
}

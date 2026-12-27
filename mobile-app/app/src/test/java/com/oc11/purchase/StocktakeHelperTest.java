package com.oc11.purchase;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class StocktakeHelperTest {
    @Test public void formatsQuantitiesAndDeltasClearly() {
        assertEquals("0", StocktakeHelper.formatQty(-0.0));
        assertEquals("2.5", StocktakeHelper.formatQty(2.5));
        assertEquals("+3.7 kg", StocktakeHelper.formatDelta(3.7, "kg"));
        assertEquals("-0.5 kg", StocktakeHelper.formatDelta(-0.5, "kg"));
        assertEquals("0 kg (Khớp)", StocktakeHelper.formatDelta(0, "kg"));
    }

    @Test public void parsesDecimalWithCommaOrDot() {
        assertEquals(2.5, StocktakeHelper.parseNonNegative("2,5"), 1e-9);
        assertEquals(0.0, StocktakeHelper.parseNonNegative("0"), 1e-9);
        assertEquals(-1.0, StocktakeHelper.parseNonNegative("-1"), 1e-9);
        assertNull(StocktakeHelper.parseNonNegative(""));
        assertNull(StocktakeHelper.parseNonNegative("abc"));
    }

    @Test public void picksNewerRevisionBetweenCacheAndConflict() throws Exception {
        JSONObject cached = new JSONObject()
                .put("item_id", 1)
                .put("stock_quantity", 4.2)
                .put("stock_revision", 12)
                .put("is_stock_tracked", true);
        JSONObject olderConflict = new JSONObject()
                .put("item_id", 1)
                .put("current_quantity", 4.5)
                .put("current_revision", 10)
                .put("is_stock_tracked", true);
        JSONObject newerConflict = new JSONObject()
                .put("item_id", 1)
                .put("current_quantity", 3.8)
                .put("current_revision", 15)
                .put("is_stock_tracked", true);

        assertFalse(StocktakeHelper.preferConflictSource(cached, olderConflict));
        assertEquals(4.2, StocktakeHelper.latestQuantity(cached, olderConflict, 0), 1e-9);
        assertEquals(12L, StocktakeHelper.latestRevision(cached, olderConflict, 0));

        assertTrue(StocktakeHelper.preferConflictSource(cached, newerConflict));
        assertEquals(3.8, StocktakeHelper.latestQuantity(cached, newerConflict, 0), 1e-9);
        assertEquals(15L, StocktakeHelper.latestRevision(cached, newerConflict, 0));
    }

    @Test public void detectsChangedBaselineByRevisionOrQuantity() throws Exception {
        JSONObject line = new JSONObject()
                .put("item_id", 1)
                .put("expected_quantity", 5.0)
                .put("expected_revision", 7);
        JSONObject same = new JSONObject()
                .put("item_id", 1)
                .put("stock_quantity", 5.0)
                .put("stock_revision", 7)
                .put("is_stock_tracked", true);
        JSONObject moved = new JSONObject()
                .put("item_id", 1)
                .put("stock_quantity", 4.2)
                .put("stock_revision", 8)
                .put("is_stock_tracked", true);
        JSONObject untracked = new JSONObject()
                .put("item_id", 1)
                .put("stock_quantity", 5.0)
                .put("stock_revision", 7)
                .put("is_stock_tracked", false);

        assertFalse(StocktakeHelper.isLineChanged(line, same, null));
        assertTrue(StocktakeHelper.isLineChanged(line, moved, null));
        assertTrue(StocktakeHelper.isLineChanged(line, untracked, null));
    }
}

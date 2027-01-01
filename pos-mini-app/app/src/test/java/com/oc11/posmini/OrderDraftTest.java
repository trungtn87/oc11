package com.oc11.posmini;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class OrderDraftTest {
    private static PosMiniModels.OrderLine line(int item, int qty) {
        return new PosMiniModels.OrderLine(item, null, "M" + item, null, "Phần", qty, 10000, null);
    }

    @Test
    public void untouchedOrderIsClean() {
        OrderDraft draft = new OrderDraft(Arrays.asList(line(1, 2)), "");
        assertFalse(draft.isDirty(Arrays.asList(line(1, 2)), ""));
        assertEquals(0, draft.unsavedQty(Arrays.asList(line(1, 2))));
    }

    @Test
    public void addedItemsAreCounted() {
        OrderDraft draft = new OrderDraft(Arrays.asList(line(1, 2)), "");
        List<PosMiniModels.OrderLine> now = Arrays.asList(line(1, 3), line(2, 2));
        assertTrue(draft.isDirty(now, ""));
        assertEquals(3, draft.unsavedQty(now));
        assertEquals(1, draft.addedQty(now.get(0)));
        assertEquals(2, draft.addedQty(now.get(1)));
    }

    @Test
    public void removalAndNoteChangeMakeOrderDirty() {
        OrderDraft draft = new OrderDraft(Arrays.asList(line(1, 2)), "a");
        assertTrue(draft.isDirty(Arrays.asList(line(1, 1)), "a"));
        assertTrue(draft.isDirty(Collections.<PosMiniModels.OrderLine>emptyList(), "a"));
        assertTrue(draft.isDirty(Arrays.asList(line(1, 2)), "b"));
    }

    @Test
    public void snapshotDoesNotFollowLaterQuantityEdits() {
        PosMiniModels.OrderLine live = line(1, 1);
        OrderDraft draft = new OrderDraft(Arrays.asList(live), "");
        live.quantity = 4;
        assertEquals(3, draft.unsavedQty(Arrays.asList(live)));
    }

    @Test
    public void fundReceivesBillAmountNotCashHandedOver() {
        assertEquals(530000, OrderDraft.amountToRecord(530000, 600000));
        assertEquals(520000, OrderDraft.amountToRecord(530000, 520000));
        assertEquals(530000, OrderDraft.amountToRecord(530000, 530000));
    }

    @Test
    public void cashSuggestionsRoundUp() {
        assertArrayEquals(new long[]{550000, 600000, 1000000}, OrderDraft.cashSuggestions(530000));
        assertArrayEquals(new long[]{50000, 100000, 200000}, OrderDraft.cashSuggestions(35000));
        assertArrayEquals(new long[0], OrderDraft.cashSuggestions(0));
    }

    @Test
    public void elapsedTimeUsesVietnamClock() {
        // 2027-01-01 19:30:00 ở Việt Nam
        long now = 1798806600000L;
        assertEquals("48 phút", OrderDraft.elapsedLabel("2027-01-01 18:42:00", now));
        assertEquals("1 giờ 20 phút", OrderDraft.elapsedLabel("2027-01-01T18:10:00", now));
        assertEquals("48 phút", OrderDraft.elapsedLabel("2027-01-01T11:42:00Z", now));
        assertEquals("", OrderDraft.elapsedLabel("abc", now));
    }
}

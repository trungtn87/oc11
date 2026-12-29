package com.oc11.purchase;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class SyncRunTest {
    private static Set<Integer> ids(Integer... values) {
        return new HashSet<>(Arrays.asList(values));
    }

    @Test public void interruptedSwitchOrMismatchedSnapshotRequiresFullDownload() {
        assertTrue(SyncRun.needsSnapshot(true, "new", "old"));
        assertTrue(SyncRun.needsSnapshot(true, "new", "new"));
        assertTrue(SyncRun.needsSnapshot(true, "new", "[]"));
        assertTrue(SyncRun.needsSnapshot(false, "new", "old"));
        assertFalse(SyncRun.needsSnapshot(false, "new", "new"));
    }

    @Test public void legacyCacheWithoutPinDoesNotBlockOfflineForms() {
        assertFalse(SyncRun.needsSnapshot(false, "existing", ""));
        assertFalse(SyncRun.needsSnapshot(false, "existing", "[]"));
        assertFalse(SyncRun.needsSnapshot(false, "", "[]"));
    }

    @Test public void stocktakeDefersWhenPurchaseStillPendingOrRecountsWhenRevisionMoved() {
        Set<Integer> empty = Collections.emptySet();
        // Uncertain receipts must always be checked against the PC first.
        assertEquals(SyncRun.ACTION_SEND,
                SyncRun.planStocktakeAction(LocalStore.UNCERTAIN, ids(1), ids(1), ids(1), ids(1)));
        // Pending purchase for the same item defers stocktake.
        assertEquals(SyncRun.ACTION_DEFER_PENDING_PURCHASE,
                SyncRun.planStocktakeAction(LocalStore.READY, ids(1, 2), ids(2), empty, empty));
        // Accepted purchase for the same item in the same run triggers safe recount instead of 409.
        assertEquals(SyncRun.ACTION_RECOUNT_STALE_REVISION,
                SyncRun.planStocktakeAction(LocalStore.READY, ids(1, 2), empty, ids(1), empty));
        // Earlier accepted stocktake touching the same item triggers safe recount.
        assertEquals(SyncRun.ACTION_RECOUNT_STALE_REVISION,
                SyncRun.planStocktakeAction(LocalStore.READY, ids(3), empty, empty, ids(3)));
        // Disjoint items proceed directly.
        assertEquals(SyncRun.ACTION_SEND,
                SyncRun.planStocktakeAction(LocalStore.READY, ids(4), ids(1), ids(2), ids(3)));
    }

    @Test public void cloudUrlValidationAllowsOnlyCleanHttpsUrls() {
        assertTrue(ApiClient.isValidCloudUrl("https://oc11-sync-api.trungtn87.workers.dev"));
        assertTrue(ApiClient.isValidCloudUrl("https://pos-api.example.com/"));
        assertFalse(ApiClient.isValidCloudUrl("http://oc11-sync-api.trungtn87.workers.dev"));
        assertFalse(ApiClient.isValidCloudUrl("https://oc11-sync-api.trungtn87.workers.dev?x=1"));
        assertFalse(ApiClient.isValidCloudUrl(""));
        assertFalse(ApiClient.isValidCloudUrl(null));
    }
}

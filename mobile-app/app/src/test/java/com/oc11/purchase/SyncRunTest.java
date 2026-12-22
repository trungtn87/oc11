package com.oc11.purchase;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class SyncRunTest {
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
}

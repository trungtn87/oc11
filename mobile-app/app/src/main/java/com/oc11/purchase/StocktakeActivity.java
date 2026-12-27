package com.oc11.purchase;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputType;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.TextWatcher;
import android.text.style.StrikethroughSpan;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/** Offline stock count with New / Pending Sync / History tabs and 409 conflict resolution. */
public final class StocktakeActivity extends Activity {
    static final String EXTRA_STOCKTAKE_ID = "stocktake_id";
    static final String EXTRA_INITIAL_TAB = "initial_tab";
    static final String TAB_NEW = "new";
    static final String TAB_PENDING = "pending";
    static final String TAB_HISTORY = "history";

    private static final int FILTER_TRACKED = 0;
    private static final int FILTER_ENTERED = 1;
    private static final int FILTER_NEGATIVE = 2;
    private static final int FILTER_ALL = 3;

    private AppUi ui;
    private LocalStore store;
    private final List<JSONObject> stock = new ArrayList<>();
    private final Map<Integer, JSONObject> invMap = new HashMap<>();
    private final Set<Integer> stockIds = new HashSet<>();
    private final Map<Integer, String> drafts = new HashMap<>();

    private String activeTab = TAB_NEW;
    private int activeFilter = FILTER_TRACKED;
    private boolean hasRevisionData = true;
    private boolean applyFreshReference = false;

    private long editingId = -1;
    private int editingState = LocalStore.READY;
    private String editingCreatedAt = "";
    private String editingConflictJson = null;
    private JSONObject editingPayload = null;
    private Map<Integer, JSONObject> editingConflictMap = new HashMap<>();

    // Shared view refs
    private ScrollView contentScroll;
    private LinearLayout contentContainer;
    private LinearLayout footerContainer;
    private LinearLayout tabBar;
    private TextView tabNewText, tabPendingText, tabHistoryText, tabPendingBadge;
    private View tabNewLine, tabPendingLine, tabHistoryLine;

    // Tab 1 (new) refs
    private EditText search;
    private LinearLayout stockContainer;
    private LinearLayout chipRow;
    private TextView countStatus;
    private TextView deltaSummary;
    private Button saveButton;

    // Tab 2 (pending) refs
    private Button syncTabButton;
    private TextView syncTabHint;

    private final Runnable watchSync = new Runnable() {
        @Override public void run() {
            if (isFinishing() || isDestroyed()) return;
            if (SyncRun.busy.get()) {
                if (syncTabButton != null) {
                    syncTabButton.setEnabled(false);
                    syncTabButton.setText("Đang đồng bộ…");
                }
                if (syncTabHint != null) syncTabHint.setText(SyncRun.progress);
                if (tabBar != null) tabBar.postDelayed(this, 300);
            } else {
                reloadInventoryCache();
                updateTabBadges();
                if (editingId <= 0) {
                    if (TAB_PENDING.equals(activeTab)) renderPendingTab();
                    else if (TAB_HISTORY.equals(activeTab)) renderHistoryTab();
                    else renderNewRows();
                } else {
                    buildEditScreen();
                }
            }
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        ui = new AppUi(this);
        store = new LocalStore(this);
        reloadInventoryCache();

        editingId = getIntent().getLongExtra(EXTRA_STOCKTAKE_ID, -1);
        if (editingId > 0) {
            if (!loadEditingRow()) {
                Toast.makeText(this, "Phiếu kiểm không còn chờ đồng bộ.", Toast.LENGTH_LONG).show();
                finish();
                return;
            }
        } else {
            String requestedTab = getIntent().getStringExtra(EXTRA_INITIAL_TAB);
            if (TAB_PENDING.equals(requestedTab) || TAB_HISTORY.equals(requestedTab)) {
                activeTab = requestedTab;
            }
        }

        if (state != null) {
            Bundle saved = state.getBundle("drafts");
            if (saved != null) {
                drafts.clear();
                for (String id : saved.keySet()) drafts.put(Integer.parseInt(id), saved.getString(id));
            }
            applyFreshReference = state.getBoolean("applyFreshReference", false);
            activeFilter = state.getInt("activeFilter", FILTER_TRACKED);
            if (editingId <= 0) activeTab = state.getString("activeTab", activeTab);
        }

        String initialQuery = state == null ? "" : state.getString("search", "");
        if (editingId > 0) buildEditScreen();
        else buildTabbedScreen(initialQuery);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (SyncRun.busy.get()) {
            watchSync.run();
        } else if (editingId <= 0 && tabBar != null) {
            reloadInventoryCache();
            updateTabBadges();
            if (TAB_PENDING.equals(activeTab)) renderPendingTab();
            else if (TAB_HISTORY.equals(activeTab)) renderHistoryTab();
        }
    }

    @Override
    protected void onPause() {
        if (tabBar != null) tabBar.removeCallbacks(watchSync);
        super.onPause();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        Bundle saved = new Bundle();
        for (Map.Entry<Integer, String> entry : drafts.entrySet()) {
            saved.putString(entry.getKey().toString(), entry.getValue());
        }
        state.putBundle("drafts", saved);
        state.putBoolean("applyFreshReference", applyFreshReference);
        state.putInt("activeFilter", activeFilter);
        state.putString("activeTab", activeTab);
        if (search != null) state.putString("search", search.getText().toString());
    }

    private void reloadInventoryCache() {
        stock.clear();
        invMap.clear();
        stockIds.clear();
        hasRevisionData = true;
        JSONArray cached = LocalStore.asArray(store.getCache("inventory"));
        for (int i = 0; i < cached.length(); i++) {
            JSONObject row = cached.optJSONObject(i);
            if (row == null) continue;
            int id = row.optInt("item_id");
            stock.add(row);
            invMap.put(id, row);
            stockIds.add(id);
            if (!row.has("stock_revision") || !row.has("is_stock_tracked")) {
                hasRevisionData = false;
            }
        }
        stock.sort(Comparator
                .comparingDouble((JSONObject row) -> row.optDouble("stock_quantity", 0))
                .thenComparing(row -> row.optString("item_name", "").toLowerCase(Locale.ROOT)));
    }

    private boolean loadEditingRow() {
        for (LocalStore.PendingStocktake row : store.listUnsyncedStocktakes()) {
            if (row.id != editingId) continue;
            if (row.synced != LocalStore.READY && row.synced != LocalStore.RECOUNT) return false;
            try {
                editingState = row.synced;
                editingCreatedAt = row.createdAt;
                editingConflictJson = row.conflictJson;
                editingConflictMap = StocktakeHelper.conflictMap(row.conflictJson);
                editingPayload = new JSONObject(row.payload);
                drafts.clear();
                JSONArray lines = editingPayload.optJSONArray("items");
                if (lines != null) {
                    for (int i = 0; i < lines.length(); i++) {
                        JSONObject line = lines.optJSONObject(i);
                        if (line != null) {
                            drafts.put(line.optInt("item_id"),
                                    StocktakeHelper.formatQty(line.getDouble("actual_quantity")));
                        }
                    }
                }
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
        return false;
    }

    // ==================== MAIN 3-TAB SCREEN (NEW / PENDING / HISTORY) ====================

    private void buildTabbedScreen(String query) {
        LinearLayout root = ui.column();
        root.setBackgroundColor(AppUi.BACKGROUND);
        root.setFocusableInTouchMode(true);

        root.addView(buildToolbar("‹  Nhập hàng", "ỐC 11"));
        root.addView(ui.divider());

        tabBar = buildTabBar();
        root.addView(tabBar);
        root.addView(ui.divider());

        contentContainer = ui.page();
        contentContainer.setPadding(ui.dp(16), ui.dp(14), ui.dp(16), ui.dp(16));
        contentScroll = ui.scroll(contentContainer);
        root.addView(contentScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        root.addView(ui.divider());
        footerContainer = ui.column();
        footerContainer.setPadding(ui.dp(16), ui.dp(10), ui.dp(16), ui.dp(14));
        footerContainer.setBackgroundColor(AppUi.SURFACE);
        root.addView(footerContainer);

        ui.setContentView(root);
        root.requestFocus();
        switchTab(activeTab, query);
    }

    private LinearLayout buildToolbar(String backLabel, String rightLabel) {
        LinearLayout toolbar = ui.row();
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(ui.dp(10), ui.dp(6), ui.dp(18), ui.dp(6));
        toolbar.setBackgroundColor(AppUi.SURFACE);
        Button back = ui.button(backLabel, AppUi.BUTTON_QUIET);
        back.setContentDescription("Quay lại");
        back.setOnClickListener(v -> finish());
        back.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        back.setPadding(ui.dp(8), ui.dp(10), ui.dp(12), ui.dp(10));
        toolbar.addView(back, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView brand = ui.text(rightLabel, 13, true);
        brand.setTextColor(AppUi.GREEN);
        brand.setGravity(Gravity.END);
        toolbar.addView(brand, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return toolbar;
    }

    private LinearLayout buildTabBar() {
        LinearLayout bar = ui.row();
        bar.setBackgroundColor(AppUi.SURFACE);
        bar.setPadding(ui.dp(6), 0, ui.dp(6), 0);

        tabNewText = ui.text("Kiểm mới", 13.5f, true);
        tabNewLine = new View(this);
        bar.addView(makeTab(tabNewText, null, tabNewLine, 1f, v -> switchTab(TAB_NEW, "")),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        tabPendingText = ui.text("Chờ đồng bộ", 13.5f, true);
        tabPendingBadge = ui.badge("0", Color.WHITE, AppUi.ERROR);
        tabPendingBadge.setPadding(ui.dp(6), ui.dp(2), ui.dp(6), ui.dp(2));
        tabPendingBadge.setTextSize(11);
        tabPendingLine = new View(this);
        bar.addView(makeTab(tabPendingText, tabPendingBadge, tabPendingLine, 1.25f, v -> switchTab(TAB_PENDING, "")),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.3f));

        tabHistoryText = ui.text("Lịch sử", 13.5f, true);
        tabHistoryLine = new View(this);
        bar.addView(makeTab(tabHistoryText, null, tabHistoryLine, 0.9f, v -> switchTab(TAB_HISTORY, "")),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 0.9f));

        updateTabBadges();
        return bar;
    }

    private LinearLayout makeTab(TextView label, TextView badge, View indicator, float weight, View.OnClickListener click) {
        LinearLayout tab = ui.column();
        tab.setGravity(Gravity.CENTER_HORIZONTAL);
        tab.setClickable(true);
        tab.setFocusable(true);
        tab.setMinimumHeight(ui.dp(46));
        tab.setOnClickListener(click);

        LinearLayout inner = ui.row();
        inner.setGravity(Gravity.CENTER);
        inner.setPadding(ui.dp(2), ui.dp(10), ui.dp(2), ui.dp(8));
        label.setSingleLine(false);
        label.setMaxLines(2);
        label.setGravity(Gravity.CENTER);
        inner.addView(label);
        if (badge != null) {
            LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            bp.setMarginStart(ui.dp(5));
            inner.addView(badge, bp);
        }
        tab.addView(inner);

        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ui.dp(3));
        ip.setMargins(ui.dp(10), 0, ui.dp(10), 0);
        tab.addView(indicator, ip);
        return tab;
    }

    private void updateTabBadges() {
        if (tabPendingBadge == null) return;
        int pendingCount = store.pendingStocktakeCount();
        int actionNeeded = store.actionNeededStocktakeCount();
        if (pendingCount > 0) {
            tabPendingBadge.setVisibility(View.VISIBLE);
            tabPendingBadge.setText(String.valueOf(pendingCount));
            tabPendingBadge.setBackground(ui.shape(
                    actionNeeded > 0 ? AppUi.ERROR : AppUi.WARNING, 20, Color.TRANSPARENT, 0));
        } else {
            tabPendingBadge.setVisibility(View.GONE);
        }
        setTabActive(tabNewText, tabNewLine, TAB_NEW.equals(activeTab));
        setTabActive(tabPendingText, tabPendingLine, TAB_PENDING.equals(activeTab));
        setTabActive(tabHistoryText, tabHistoryLine, TAB_HISTORY.equals(activeTab));
    }

    private void setTabActive(TextView label, View indicator, boolean active) {
        label.setTextColor(active ? AppUi.GREEN : AppUi.MUTED);
        indicator.setBackground(active
                ? ui.shape(AppUi.GREEN, 3, Color.TRANSPARENT, 0)
                : null);
    }

    private void hideKeyboard() {
        View focus = getCurrentFocus();
        if (focus != null) {
            InputMethodManager imm = getSystemService(InputMethodManager.class);
            if (imm != null) imm.hideSoftInputFromWindow(focus.getWindowToken(), 0);
            focus.clearFocus();
        }
    }

    private void switchTab(String tab, String query) {
        hideKeyboard();
        activeTab = tab;
        updateTabBadges();
        if (TAB_PENDING.equals(tab)) {
            renderPendingTab();
        } else if (TAB_HISTORY.equals(tab)) {
            renderHistoryTab();
        } else {
            renderNewTab(query);
        }
        if (contentScroll != null) {
            contentScroll.post(() -> contentScroll.scrollTo(0, 0));
        }
    }

    // ==================== TAB 1: KIỂM MỚI ====================

    private void renderNewTab(String query) {
        contentContainer.removeAllViews();
        footerContainer.removeAllViews();
        syncTabButton = null;
        syncTabHint = null;

        String updated = store.getCacheUpdatedAt("inventory");
        LinearLayout snapshot = ui.column();
        snapshot.setBackground(ui.shape(AppUi.GREEN_SOFT, 14, StocktakeHelper.GREEN_BORDER, 1));
        snapshot.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));
        LinearLayout snapHead = ui.row();
        TextView snapTitle = ui.text(
                "Dữ liệu tồn: " + (updated == null ? "Chưa đồng bộ" : updated), 13, true);
        snapTitle.setTextColor(AppUi.GREEN);
        snapHead.addView(snapTitle, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView snapBadge = ui.text("Offline an toàn", 11.5f, true);
        snapBadge.setTextColor(AppUi.GREEN);
        snapHead.addView(snapBadge);
        snapshot.addView(snapHead);
        snapshot.addView(ui.space(2));
        TextView snapHint = ui.text("Để trống món chưa kiểm · Nhập 0 nếu thực tế đã hết hàng.", 12, false);
        snapHint.setTextColor(0xFF2B5A49);
        snapshot.addView(snapHint);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sp.bottomMargin = ui.dp(10);
        contentContainer.addView(snapshot, sp);

        if (!hasRevisionData) {
            LinearLayout warning = ui.card();
            warning.addView(ui.badge("Cần cập nhật dữ liệu", AppUi.ERROR, AppUi.ERROR_SOFT));
            warning.addView(ui.space(6));
            warning.addView(ui.text(
                    "Dữ liệu tồn chưa có phiên bản kiểm kho. Hãy bấm Đồng bộ ở trang Nhập hàng trước.",
                    13.5f, false));
            contentContainer.addView(warning);
        }

        search = new EditText(this);
        search.setSingleLine(true);
        search.setHint("Tìm tên mặt hàng...");
        search.setSaveEnabled(false);
        search.setText(query);
        ui.field(contentContainer, "Tìm mặt hàng", search);

        HorizontalScrollView chipScroll = new HorizontalScrollView(this);
        chipScroll.setHorizontalScrollBarEnabled(false);
        chipRow = ui.row();
        chipScroll.addView(chipRow);
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cp.bottomMargin = ui.dp(12);
        contentContainer.addView(chipScroll, cp);

        stockContainer = ui.column();
        contentContainer.addView(stockContainer);

        // Footer
        LinearLayout summaryRow = ui.row();
        countStatus = ui.text("", 13, true);
        countStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        summaryRow.addView(countStatus, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        deltaSummary = ui.muted("");
        deltaSummary.setGravity(Gravity.END);
        summaryRow.addView(deltaSummary);
        footerContainer.addView(summaryRow);
        footerContainer.addView(ui.space(8));

        saveButton = ui.button("Lưu phiếu kiểm kho", AppUi.BUTTON_PRIMARY);
        saveButton.setOnClickListener(v -> saveStocktake());
        saveButton.setEnabled(hasRevisionData && !stock.isEmpty());
        footerContainer.addView(saveButton);

        search.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                renderNewRows();
            }
            @Override public void afterTextChanged(Editable s) {}
        });

        renderChips();
        renderNewRows();
    }

    private void renderChips() {
        if (chipRow == null) return;
        chipRow.removeAllViews();
        int negCount = 0;
        for (JSONObject row : stock) {
            if (row.optBoolean("is_stock_tracked", false) && row.optDouble("stock_quantity", 0) < -1e-6) {
                negCount++;
            }
        }
        addChip("Đang theo dõi", FILTER_TRACKED, false);
        addChip("Đã nhập (" + drafts.size() + ")", FILTER_ENTERED, false);
        addChip("Tồn âm (" + negCount + ")", FILTER_NEGATIVE, true);
        addChip("Tất cả", FILTER_ALL, false);
    }

    private void addChip(String label, int filter, boolean isDanger) {
        boolean active = activeFilter == filter;
        TextView chip = ui.text(label, 12, true);
        int fg = active ? AppUi.GREEN : (isDanger ? AppUi.ERROR : AppUi.MUTED);
        int bg = active ? AppUi.GREEN_SOFT : (isDanger ? 0xFFFFF9F8 : AppUi.SURFACE);
        int stroke = active ? AppUi.GREEN : (isDanger ? StocktakeHelper.CONFLICT_BORDER : AppUi.BORDER);
        chip.setTextColor(fg);
        chip.setBackground(ui.shape(bg, 20, stroke, 1));
        chip.setPadding(ui.dp(10), ui.dp(6), ui.dp(10), ui.dp(6));
        chip.setSingleLine(true);
        chip.setClickable(true);
        chip.setFocusable(true);
        chip.setOnClickListener(v -> {
            activeFilter = filter;
            renderChips();
            renderNewRows();
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMarginEnd(ui.dp(5));
        chipRow.addView(chip, lp);
    }

    private void renderNewRows() {
        if (stockContainer == null) return;
        stockContainer.removeAllViews();
        String keyword = search == null ? "" : search.getText().toString().trim().toLowerCase(Locale.ROOT);
        Set<Integer> otherPendingItems = StocktakeHelper.pendingItemIds(store, -1);
        int visible = 0;

        for (int id : new ArrayList<>(drafts.keySet())) {
            if (stockIds.contains(id)) continue;
            visible++;
            LinearLayout card = ui.card();
            card.addView(ui.badge("Không còn trong danh mục", AppUi.WARNING, AppUi.WARNING_SOFT));
            card.addView(ui.space(6));
            card.addView(ui.text("Mặt hàng #" + id + " · Thực tế: " + drafts.get(id), 15, true));
            addRemoveDraftButton(card, id, "Bỏ khỏi phiếu");
            stockContainer.addView(card);
        }

        for (JSONObject row : stock) {
            int id = row.optInt("item_id");
            boolean tracked = row.optBoolean("is_stock_tracked", false);
            double base = row.optDouble("stock_quantity", 0);
            boolean entered = drafts.containsKey(id);
            if (activeFilter == FILTER_TRACKED && !tracked) continue;
            if (activeFilter == FILTER_ENTERED && !entered) continue;
            if (activeFilter == FILTER_NEGATIVE && (!tracked || base >= -1e-6)) continue;
            if (!keyword.isEmpty() && !row.optString("item_name").toLowerCase(Locale.ROOT).contains(keyword)) {
                continue;
            }
            visible++;
            stockContainer.addView(buildCountItemCard(row, id, tracked, base, otherPendingItems.contains(id)));
        }

        updateNewFooter();
        if (visible == 0) {
            if (stock.isEmpty()) {
                stockContainer.addView(ui.emptyState("Chưa có dữ liệu tồn",
                        "Về trang Nhập hàng và bấm Đồng bộ để tải danh sách kiểm kho."));
            } else if (activeFilter == FILTER_ENTERED) {
                stockContainer.addView(ui.emptyState("Chưa nhập mặt hàng nào",
                        "Chọn tab Đang theo dõi để bắt đầu nhập số thực tế."));
            } else {
                stockContainer.addView(ui.emptyState("Không tìm thấy mặt hàng",
                        "Thử từ khóa khác hoặc đổi bộ lọc."));
            }
        }
    }

    private LinearLayout buildCountItemCard(
            JSONObject row, int id, boolean tracked, double base, boolean inOtherPending) {
        String unit = row.optString("smallest_unit_name");
        LinearLayout card = ui.card();
        card.setPadding(ui.dp(13), ui.dp(12), ui.dp(13), ui.dp(12));

        LinearLayout header = ui.row();
        header.addView(ui.text(row.optString("item_name"), 16, true), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView statusBadge = ui.badge("", AppUi.MUTED, 0xFFECF1EF);
        updateItemBadge(statusBadge, tracked, base, drafts.get(id));
        header.addView(statusBadge);
        card.addView(header);

        if (inOtherPending) {
            card.addView(ui.space(4));
            TextView warn = ui.text("Món này đang có trong một phiếu kiểm chờ đồng bộ khác.", 11.5f, false);
            warn.setTextColor(AppUi.WARNING);
            card.addView(warn);
        }
        card.addView(ui.space(8));

        LinearLayout inputRow = ui.row();
        LinearLayout leftCol = ui.column();
        leftCol.addView(ui.muted("Mốc tồn hệ thống"));
        TextView baseText = ui.text(StocktakeHelper.formatQty(base) + " " + unit, 17, true);
        if (base < -1e-6) baseText.setTextColor(AppUi.ERROR);
        leftCol.addView(baseText);
        inputRow.addView(leftCol, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout rightCol = ui.column();
        EditText actual = new EditText(this);
        actual.setSaveEnabled(false);
        actual.setSingleLine(true);
        actual.setHint("Chưa kiểm");
        actual.setInputType(InputType.TYPE_CLASS_NUMBER |
                InputType.TYPE_NUMBER_FLAG_DECIMAL |
                InputType.TYPE_NUMBER_FLAG_SIGNED);
        actual.setEnabled(tracked);
        if (drafts.containsKey(id)) actual.setText(drafts.get(id));

        LinearLayout fieldWrap = ui.row();
        TextView actualLabel = ui.text("Số thực tế (" + unit + ")", 12, true);
        actualLabel.setTextColor(AppUi.MUTED);
        if (actual.getId() == View.NO_ID) actual.setId(View.generateViewId());
        actualLabel.setLabelFor(actual.getId());
        rightCol.addView(actualLabel);
        rightCol.addView(ui.space(3));

        ui.styleInput(actual);
        actual.setMinimumHeight(ui.dp(46));
        actual.setPadding(ui.dp(12), ui.dp(8), ui.dp(10), ui.dp(8));
        fieldWrap.addView(actual, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button clearBtn = ui.button("×", AppUi.BUTTON_QUIET);
        clearBtn.setContentDescription("Xóa số thực tế của " + row.optString("item_name"));
        clearBtn.setTextSize(18);
        clearBtn.setTextColor(AppUi.MUTED);
        clearBtn.setPadding(ui.dp(6), ui.dp(6), ui.dp(6), ui.dp(6));
        clearBtn.setMinWidth(0);
        clearBtn.setMinimumWidth(0);
        clearBtn.setVisibility(drafts.containsKey(id) && tracked ? View.VISIBLE : View.GONE);
        clearBtn.setOnClickListener(v -> actual.setText(""));
        fieldWrap.addView(clearBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        rightCol.addView(fieldWrap);
        inputRow.addView(rightCol, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.35f));
        card.addView(inputRow);

        // Live delta strip
        LinearLayout deltaStrip = ui.row();
        deltaStrip.setPadding(ui.dp(10), ui.dp(6), ui.dp(10), ui.dp(6));
        TextView deltaLabel = ui.text("Chênh lệch sẽ ghi", 12, true);
        TextView deltaVal = ui.text("", 12.5f, true);
        deltaStrip.addView(deltaLabel, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        deltaStrip.addView(deltaVal);
        LinearLayout.LayoutParams dp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        dp.topMargin = ui.dp(8);
        card.addView(deltaStrip, dp);
        updateDeltaStrip(deltaStrip, deltaLabel, deltaVal, base, unit, drafts.get(id));

        actual.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                String value = s.toString().trim();
                if (value.isEmpty()) drafts.remove(id);
                else drafts.put(id, value);
                clearBtn.setVisibility(!value.isEmpty() && tracked ? View.VISIBLE : View.GONE);
                updateItemBadge(statusBadge, tracked, base, value);
                updateDeltaStrip(deltaStrip, deltaLabel, deltaVal, base, unit, value);
                updateNewFooter();
                renderChips();
            }
            @Override public void afterTextChanged(Editable s) {}
        });

        if (!tracked && drafts.containsKey(id)) {
            addRemoveDraftButton(card, id, "Bỏ hàng đã ngừng theo dõi khỏi phiếu");
        }
        return card;
    }

    private void updateItemBadge(TextView badge, boolean tracked, double base, String raw) {
        if (!tracked) {
            badge.setText("Ngừng theo dõi");
            badge.setTextColor(AppUi.WARNING);
            badge.setBackground(ui.shape(AppUi.WARNING_SOFT, 20, Color.TRANSPARENT, 0));
            return;
        }
        Double actual = StocktakeHelper.parseNonNegative(raw);
        if (actual != null && actual >= 0 && Math.abs(actual - base) < 1e-6) {
            badge.setText("Khớp");
            badge.setTextColor(AppUi.GREEN);
            badge.setBackground(ui.shape(AppUi.GREEN_SOFT, 20, Color.TRANSPARENT, 0));
            return;
        }
        if (base < -1e-6) {
            badge.setText("Tồn âm");
            badge.setTextColor(AppUi.ERROR);
            badge.setBackground(ui.shape(AppUi.ERROR_SOFT, 20, Color.TRANSPARENT, 0));
            return;
        }
        badge.setText("Đang theo dõi");
        badge.setTextColor(AppUi.MUTED);
        badge.setBackground(ui.shape(0xFFECF1EF, 20, Color.TRANSPARENT, 0));
    }

    private void updateDeltaStrip(
            LinearLayout strip, TextView label, TextView val, double base, String unit, String raw) {
        Double actual = StocktakeHelper.parseNonNegative(raw);
        if (raw == null || raw.trim().isEmpty()) {
            strip.setVisibility(View.GONE);
            return;
        }
        strip.setVisibility(View.VISIBLE);
        if (actual == null || actual < 0) {
            strip.setBackground(ui.shape(AppUi.ERROR_SOFT, 8, Color.TRANSPARENT, 0));
            label.setTextColor(AppUi.ERROR);
            val.setTextColor(AppUi.ERROR);
            val.setText("Số không hợp lệ");
            return;
        }
        double delta = actual - base;
        boolean negative = delta < -1e-6;
        strip.setBackground(ui.shape(negative ? AppUi.ERROR_SOFT : AppUi.GREEN_SOFT, 8, Color.TRANSPARENT, 0));
        int fg = negative ? AppUi.ERROR : AppUi.GREEN;
        label.setTextColor(fg);
        val.setTextColor(fg);
        val.setText(StocktakeHelper.formatDelta(delta, unit));
    }

    private void updateNewFooter() {
        if (countStatus == null) return;
        int inc = 0, dec = 0, match = 0;
        for (Map.Entry<Integer, String> entry : drafts.entrySet()) {
            JSONObject inv = invMap.get(entry.getKey());
            Double actual = StocktakeHelper.parseNonNegative(entry.getValue());
            if (inv == null || actual == null || actual < 0) continue;
            double delta = actual - inv.optDouble("stock_quantity", 0);
            if (Math.abs(delta) < 1e-6) match++;
            else if (delta > 0) inc++;
            else dec++;
        }
        countStatus.setText("Đã nhập: " + drafts.size() + " món");
        if (deltaSummary != null) {
            deltaSummary.setText("Tăng: " + inc + " · Giảm: " + dec + " · Khớp: " + match);
        }
        if (saveButton != null) {
            saveButton.setText(drafts.isEmpty()
                    ? "Lưu phiếu kiểm kho"
                    : "Lưu phiếu kiểm kho (" + drafts.size() + " món)");
        }
    }

    private void addRemoveDraftButton(LinearLayout card, int id, String label) {
        card.addView(ui.space(8));
        Button remove = ui.button(label, AppUi.BUTTON_DANGER);
        remove.setOnClickListener(v -> {
            drafts.remove(id);
            renderChips();
            renderNewRows();
        });
        card.addView(remove);
    }

    // ==================== TAB 2: CHỜ ĐỒNG BỘ ====================

    private void renderPendingTab() {
        contentContainer.removeAllViews();
        footerContainer.removeAllViews();

        List<LocalStore.PendingStocktake> pending = store.listUnsyncedStocktakes();
        int actionNeeded = 0;
        int readyCount = 0;
        for (LocalStore.PendingStocktake row : pending) {
            if (row.synced == LocalStore.RECOUNT || row.synced == LocalStore.CONFLICT) actionNeeded++;
            if (row.synced == LocalStore.READY || row.synced == LocalStore.UNCERTAIN) readyCount++;
        }

        if (pending.isEmpty()) {
            contentContainer.addView(ui.emptyState(
                    "Không có phiếu chờ đồng bộ",
                    "Mọi phiếu kiểm kho đã được gửi lên máy tính hoặc bạn chưa lưu phiếu mới."));
            Button startNew = ui.button("Bắt đầu kiểm kho mới", AppUi.BUTTON_PRIMARY);
            startNew.setOnClickListener(v -> switchTab(TAB_NEW, ""));
            contentContainer.addView(startNew);
        } else {
            LinearLayout banner = ui.column();
            banner.setBackground(ui.shape(AppUi.WARNING_SOFT, 14, StocktakeHelper.PENDING_BORDER, 1));
            banner.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));
            LinearLayout bHead = ui.row();
            TextView bTitle = ui.text(pending.size() + " phiếu đang nằm trên điện thoại", 13.5f, true);
            bTitle.setTextColor(AppUi.WARNING);
            bHead.addView(bTitle, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            if (actionNeeded > 0) {
                bHead.addView(ui.badge(actionNeeded + " cần xử lý", AppUi.ERROR, AppUi.ERROR_SOFT));
            }
            banner.addView(bHead);
            if (actionNeeded > 0) {
                banner.addView(ui.space(4));
                TextView bSub = ui.text(
                        "Phiếu xung đột 409 sẽ không tự gửi lại cho tới khi bạn xác nhận mốc tồn mới trên PC.",
                        12, false);
                bSub.setTextColor(0xFF6E4514);
                banner.addView(bSub);
            }
            LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            bp.bottomMargin = ui.dp(10);
            contentContainer.addView(banner, bp);

            for (LocalStore.PendingStocktake row : pending) {
                contentContainer.addView(buildPendingCard(row));
            }

            LinearLayout note = ui.column();
            note.setBackground(ui.shape(AppUi.SURFACE, 12, AppUi.BORDER, 1));
            note.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));
            note.addView(ui.text("Thứ tự đồng bộ an toàn", 12, true));
            note.addView(ui.space(2));
            note.addView(ui.muted(
                    "Nếu có phiếu nhập trùng mặt hàng, app sẽ gửi phiếu nhập trước, tải tồn mới rồi nhắc bạn xác nhận mốc kiểm kho thay vì tự gây lỗi 409."));
            contentContainer.addView(note);
        }

        // Sync footer
        SharedPreferences pc = SyncRun.prefs(this);
        boolean paired = pc.contains("pin");
        syncTabHint = ui.muted(!paired
                ? "Chưa ghép máy tính — mở trang Nhập hàng để quét mã PC."
                : actionNeeded > 0
                    ? "Chỉ gửi phiếu “Sẵn sàng gửi” · Giữ nguyên phiếu lỗi 409"
                    : "Bấm đồng bộ để gửi phiếu và cập nhật tồn mới từ PC.");
        syncTabHint.setGravity(Gravity.CENTER_HORIZONTAL);
        footerContainer.addView(syncTabHint);
        footerContainer.addView(ui.space(8));

        syncTabButton = ui.button(
                SyncRun.busy.get()
                        ? "Đang đồng bộ…"
                        : readyCount > 0
                            ? "Đồng bộ ngay (" + readyCount + " phiếu sẵn sàng)"
                            : "Tải tồn mới từ máy tính",
                AppUi.BUTTON_PRIMARY);
        syncTabButton.setEnabled(paired && !SyncRun.busy.get());
        syncTabButton.setOnClickListener(v -> {
            if (SyncRun.busy.get() || !pc.contains("pin")) return;
            SyncRun.start(this, null, false);
            watchSync.run();
        });
        footerContainer.addView(syncTabButton);
    }

    private LinearLayout buildPendingCard(LocalStore.PendingStocktake row) {
        boolean isRecount = row.synced == LocalStore.RECOUNT;
        boolean isConflict = row.synced == LocalStore.CONFLICT;
        boolean isUncertain = row.synced == LocalStore.UNCERTAIN;

        LinearLayout card = ui.column();
        int bg = (isRecount || isConflict) ? StocktakeHelper.CONFLICT_SURFACE
                : isUncertain ? AppUi.SURFACE : StocktakeHelper.PENDING_SURFACE;
        int border = (isRecount || isConflict) ? StocktakeHelper.CONFLICT_BORDER
                : StocktakeHelper.PENDING_BORDER;
        card.setBackground(ui.shape(bg, 16, border, isRecount ? 2 : 1));
        card.setPadding(ui.dp(14), ui.dp(13), ui.dp(14), ui.dp(13));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ui.dp(10);
        card.setLayoutParams(lp);

        JSONArray lines = new JSONArray();
        try {
            JSONArray parsed = new JSONObject(row.payload).optJSONArray("items");
            if (parsed != null) lines = parsed;
        } catch (Exception ignored) {}

        LinearLayout head = ui.row();
        head.addView(ui.text("Phiếu kiểm #" + row.id + " · " + lines.length() + " món", 15.5f, true),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        head.addView(statusBadgeFor(row.synced));
        card.addView(head);
        card.addView(ui.space(2));
        card.addView(ui.muted("Lưu lúc " + StocktakeHelper.formatTime(row.createdAt)
                + (row.serverCode == null ? "" : " · " + row.serverCode)));

        Map<Integer, JSONObject> conflictMap = StocktakeHelper.conflictMap(row.conflictJson);
        if (row.error != null && !row.error.trim().isEmpty()) {
            card.addView(ui.space(8));
            LinearLayout errBox = ui.column();
            errBox.setBackground(ui.shape(AppUi.ERROR_SOFT, 10, StocktakeHelper.CONFLICT_BORDER, 1));
            errBox.setPadding(ui.dp(10), ui.dp(8), ui.dp(10), ui.dp(8));
            TextView errTitle = ui.text(isRecount ? "STOCK_CHANGED · Tồn trên PC đã đổi" : "Lỗi đồng bộ", 12, true);
            errTitle.setTextColor(AppUi.ERROR);
            errBox.addView(errTitle);
            TextView errMsg = ui.text(row.error, 12, false);
            errMsg.setTextColor(0xFF7A271F);
            errBox.addView(errMsg);
            card.addView(errBox);
        }

        if (lines.length() > 0) {
            card.addView(ui.space(8));
            card.addView(buildLinePreviewBox(lines, conflictMap, isRecount));
        }

        if (isConflict) {
            card.addView(ui.space(10));
            Button resolve = ui.button("Đối chiếu phiếu trên PC");
            resolve.setOnClickListener(v -> showConflictReviewDialog(row));
            card.addView(resolve);
        } else if (row.synced == LocalStore.READY || isRecount) {
            card.addView(ui.space(10));
            LinearLayout actions = ui.row();
            Button primary = ui.button(
                    isRecount ? "Xử lý & lấy mốc mới" : "Sửa phiếu",
                    isRecount ? AppUi.BUTTON_PRIMARY : AppUi.BUTTON_SECONDARY);
            if (isRecount) {
                primary.setBackground(ui.shape(AppUi.ERROR, 12, Color.TRANSPARENT, 0));
                primary.setTextColor(Color.WHITE);
            }
            primary.setOnClickListener(v -> openEdit(row.id));

            Button delete = ui.button("Xóa", AppUi.BUTTON_DANGER);
            delete.setOnClickListener(v -> confirmDelete(row.id));

            actions.addView(primary, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, isRecount ? 1.55f : 1f));
            LinearLayout.LayoutParams delLp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            delLp.setMarginStart(ui.dp(8));
            actions.addView(delete, delLp);
            card.addView(actions);
        }
        return card;
    }

    private LinearLayout buildLinePreviewBox(
            JSONArray lines, Map<Integer, JSONObject> conflictMap, boolean showConflictDiff) {
        LinearLayout box = ui.column();
        box.setBackground(ui.shape(StocktakeHelper.PREVIEW_BG, 10, AppUi.BORDER, 1));
        box.setPadding(ui.dp(10), ui.dp(8), ui.dp(10), ui.dp(8));
        int maxShown = Math.min(lines.length(), 5);
        for (int i = 0; i < maxShown; i++) {
            JSONObject line = lines.optJSONObject(i);
            if (line == null) continue;
            int id = line.optInt("item_id");
            JSONObject inv = invMap.get(id);
            JSONObject cItem = conflictMap.get(id);
            String name = StocktakeHelper.itemDisplayName(id, inv, cItem);
            String unit = inv == null ? "" : inv.optString("smallest_unit_name", "");
            double oldBase = line.optDouble("expected_quantity", 0);
            double actual = line.optDouble("actual_quantity", 0);
            boolean changed = showConflictDiff && StocktakeHelper.isLineChanged(line, inv, cItem);

            LinearLayout lr = ui.row();
            TextView left = ui.text(changed ? name + " ●" : name, 12, changed);
            left.setTextColor(changed ? AppUi.ERROR : AppUi.TEXT);
            lr.addView(left, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

            TextView right = ui.text("", 12, false);
            if (showConflictDiff && changed) {
                double newBase = StocktakeHelper.latestQuantity(inv, cItem, oldBase);
                right.setText("Cũ " + StocktakeHelper.formatQty(oldBase)
                        + " → PC " + StocktakeHelper.formatQty(newBase)
                        + " · Đếm " + StocktakeHelper.formatQty(actual));
                right.setTextColor(AppUi.TEXT);
            } else {
                double delta = actual - oldBase;
                right.setText(StocktakeHelper.formatQty(oldBase) + " → "
                        + StocktakeHelper.formatQty(actual)
                        + (unit.isEmpty() ? "" : " " + unit)
                        + " (" + StocktakeHelper.formatDelta(delta, "") + ")");
                right.setTextColor(delta < -1e-6 ? AppUi.ERROR
                        : Math.abs(delta) < 1e-6 ? AppUi.MUTED : AppUi.GREEN);
            }
            right.setGravity(Gravity.END);
            lr.addView(right);
            box.addView(lr);
            if (i < maxShown - 1) box.addView(ui.space(4));
        }
        if (lines.length() > maxShown) {
            box.addView(ui.space(4));
            box.addView(ui.muted("… và " + (lines.length() - maxShown) + " mặt hàng khác"));
        }
        return box;
    }

    private TextView statusBadgeFor(int synced) {
        if (synced == LocalStore.REVIEWED) return ui.badge("Đã đối chiếu", AppUi.GREEN, AppUi.GREEN_SOFT);
        if (synced == LocalStore.RECEIVED) return ui.badge("Đã đồng bộ", AppUi.GREEN, AppUi.GREEN_SOFT);
        if (synced == LocalStore.UNCERTAIN) return ui.badge("Chưa rõ · Đã khóa", AppUi.WARNING, AppUi.WARNING_SOFT);
        if (synced == LocalStore.CONFLICT) return ui.badge("Cần đối chiếu PC", AppUi.ERROR, AppUi.ERROR_SOFT);
        if (synced == LocalStore.RECOUNT) return ui.badge("HTTP 409", AppUi.ERROR, AppUi.ERROR_SOFT);
        return ui.badge("Sẵn sàng gửi", AppUi.WARNING, AppUi.WARNING_SOFT);
    }

    // ==================== TAB 3: LỊCH SỬ ====================

    private void renderHistoryTab() {
        contentContainer.removeAllViews();
        footerContainer.removeAllViews();
        syncTabButton = null;
        syncTabHint = null;

        List<LocalStore.PendingStocktake> history = new ArrayList<>();
        for (LocalStore.PendingStocktake row : store.listStocktakes()) {
            if (row.synced == LocalStore.RECEIVED || row.synced == LocalStore.REVIEWED) {
                history.add(row);
            }
        }
        if (history.isEmpty()) {
            contentContainer.addView(ui.emptyState(
                    "Chưa có lịch sử kiểm kho",
                    "Các phiếu đã đồng bộ thành công lên PC sẽ xuất hiện tại đây."));
        } else {
            int shown = 0;
            for (LocalStore.PendingStocktake row : history) {
                if (shown++ >= 40) break;
                LinearLayout card = ui.card();
                JSONArray lines = new JSONArray();
                try {
                    JSONArray parsed = new JSONObject(row.payload).optJSONArray("items");
                    if (parsed != null) lines = parsed;
                } catch (Exception ignored) {}
                LinearLayout head = ui.row();
                head.addView(ui.text("Kiểm kho · " + lines.length() + " món", 15.5f, true),
                        new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                head.addView(statusBadgeFor(row.synced));
                card.addView(head);
                card.addView(ui.space(2));
                card.addView(ui.muted(StocktakeHelper.formatTime(row.createdAt)
                        + (row.serverCode == null ? "" : " · " + row.serverCode)));
                if (lines.length() > 0) {
                    card.addView(ui.space(8));
                    card.addView(buildLinePreviewBox(lines, new HashMap<>(), false));
                }
                contentContainer.addView(card);
            }
        }

        Button newBtn = ui.button("Tạo phiếu kiểm kho mới", AppUi.BUTTON_SECONDARY);
        newBtn.setOnClickListener(v -> switchTab(TAB_NEW, ""));
        footerContainer.addView(newBtn);
    }

    // ==================== EDIT & 409 CONFLICT RESOLUTION (SCREEN 4) ====================

    private void buildEditScreen() {
        boolean isConflictMode = editingState == LocalStore.RECOUNT;
        LinearLayout root = ui.column();
        root.setBackgroundColor(AppUi.BACKGROUND);
        root.setFocusableInTouchMode(true);

        root.addView(buildToolbar(
                isConflictMode ? "‹  Chờ đồng bộ" : "‹  Nhập hàng",
                "PHIẾU #" + editingId));
        root.addView(ui.divider());

        LinearLayout content = ui.page();
        content.setPadding(ui.dp(16), ui.dp(14), ui.dp(16), ui.dp(16));

        String updated = store.getCacheUpdatedAt("inventory");
        JSONArray lines = editingPayload == null ? new JSONArray() : editingPayload.optJSONArray("items");
        if (lines == null) lines = new JSONArray();

        int changedCount = 0;
        for (int i = 0; i < lines.length(); i++) {
            JSONObject line = lines.optJSONObject(i);
            if (line == null) continue;
            int id = line.optInt("item_id");
            if (StocktakeHelper.isLineChanged(line, invMap.get(id), editingConflictMap.get(id))) {
                changedCount++;
            }
        }

        if (isConflictMode) {
            LinearLayout banner = ui.column();
            banner.setBackground(ui.shape(AppUi.ERROR_SOFT, 14, StocktakeHelper.CONFLICT_BORDER, 1));
            banner.setPadding(ui.dp(13), ui.dp(11), ui.dp(13), ui.dp(11));
            LinearLayout bh = ui.row();
            bh.addView(ui.badge("Xung đột tồn kho · 409", AppUi.ERROR, Color.WHITE),
                    new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            TextView pcStamp = ui.text("PC: " + (updated == null ? "—" : updated), 11.5f, false);
            pcStamp.setTextColor(AppUi.ERROR);
            bh.addView(pcStamp);
            banner.addView(bh);
            banner.addView(ui.space(6));
            TextView msg = ui.text(
                    "Đã tải tồn mới từ PC. Số thực tế bạn đếm vẫn được giữ nguyên. "
                            + "Kiểm tra lại " + changedCount + " món đổi mốc bên dưới trước khi lưu.",
                    13, false);
            msg.setTextColor(0xFF6E1D15);
            banner.addView(msg);
            LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            blp.bottomMargin = ui.dp(12);
            content.addView(banner, blp);
        } else {
            content.addView(ui.text("Sửa phiếu kiểm #" + editingId, 22, true));
            content.addView(ui.space(4));
            content.addView(ui.muted("Lưu lúc " + StocktakeHelper.formatTime(editingCreatedAt)
                    + (changedCount > 0 ? " · Có " + changedCount + " món vừa đổi tồn trên PC." : "")));
            content.addView(ui.space(12));
        }

        for (int i = 0; i < lines.length(); i++) {
            JSONObject line = lines.optJSONObject(i);
            if (line == null) continue;
            int id = line.optInt("item_id");
            if (!drafts.containsKey(id)) continue;
            content.addView(buildEditDiffCard(line, isConflictMode));
        }

        // Explicit confirmation checkbox to take fresh PC baseline
        LinearLayout checkCard = ui.row();
        checkCard.setGravity(Gravity.TOP);
        checkCard.setBackground(ui.shape(AppUi.GREEN_SOFT, 12, StocktakeHelper.GREEN_BORDER, 1));
        checkCard.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));
        CheckBox checkFresh = new CheckBox(this);
        checkFresh.setChecked(applyFreshReference);
        checkFresh.setText(isConflictMode
                ? "Áp dụng mốc tồn mới trên PC (" + (updated == null ? "mới nhất" : updated) + ")"
                : "Lấy mốc tồn mới trên PC (nếu tồn đã thay đổi)");
        checkFresh.setTextSize(13.5f);
        checkFresh.setTextColor(AppUi.TEXT);
        checkFresh.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        checkFresh.setOnCheckedChangeListener((button, isChecked) -> {
            applyFreshReference = isChecked;
            // Rebuild only when toggling so delta previews stay exact.
            buildEditScreen();
        });
        checkCard.addView(checkFresh, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clp.topMargin = ui.dp(4);
        content.addView(checkCard, clp);

        TextView uuidNote = ui.muted("Khi lưu sẽ tạo mã đồng bộ mới (UUID) để không đụng mã cũ và không ghi đè phát sinh bán hàng.");
        uuidNote.setPadding(ui.dp(4), ui.dp(6), ui.dp(4), ui.dp(8));
        content.addView(uuidNote);

        root.addView(ui.scroll(content), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        root.addView(ui.divider());
        LinearLayout footer = ui.row();
        footer.setPadding(ui.dp(16), ui.dp(12), ui.dp(16), ui.dp(16));
        footer.setBackgroundColor(AppUi.SURFACE);

        Button save = ui.button(
                isConflictMode ? "Lưu & Sẵn sàng gửi" : "Lưu thay đổi phiếu kiểm",
                AppUi.BUTTON_PRIMARY);
        save.setOnClickListener(v -> saveEditedStocktake(isConflictMode));
        footer.addView(save, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.6f));

        Button cancel = ui.button("Hủy", AppUi.BUTTON_SECONDARY);
        cancel.setOnClickListener(v -> finish());
        LinearLayout.LayoutParams canLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        canLp.setMarginStart(ui.dp(10));
        footer.addView(cancel, canLp);

        root.addView(footer);
        ui.setContentView(root);
        root.requestFocus();
    }

    private LinearLayout buildEditDiffCard(JSONObject line, boolean isConflictMode) {
        int id = line.optInt("item_id");
        JSONObject inv = invMap.get(id);
        JSONObject conflictItem = editingConflictMap.get(id);
        boolean tracked = inv != null && StocktakeHelper.latestTracked(inv, conflictItem);
        boolean changed = StocktakeHelper.isLineChanged(line, inv, conflictItem);
        double oldBase = line.optDouble("expected_quantity", 0);
        double newBase = StocktakeHelper.latestQuantity(inv, conflictItem, oldBase);
        String name = StocktakeHelper.itemDisplayName(id, inv, conflictItem);
        String unit = inv == null ? "" : inv.optString("smallest_unit_name", "");

        LinearLayout card = ui.column();
        card.setBackground(ui.shape(
                changed && isConflictMode ? StocktakeHelper.CONFLICT_SURFACE : AppUi.SURFACE,
                14,
                changed && isConflictMode ? StocktakeHelper.CONFLICT_BORDER : AppUi.BORDER,
                1));
        card.setPadding(ui.dp(13), ui.dp(12), ui.dp(13), ui.dp(12));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ui.dp(10);
        card.setLayoutParams(lp);

        LinearLayout head = ui.row();
        head.addView(ui.text(name + (unit.isEmpty() ? "" : " (" + unit + ")"), 15, true),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        if (!tracked) {
            head.addView(ui.badge("Ngừng theo dõi / Đã xóa", AppUi.WARNING, AppUi.WARNING_SOFT));
        } else if (changed) {
            head.addView(ui.badge("Đã đổi mốc", AppUi.ERROR, AppUi.ERROR_SOFT));
        } else {
            head.addView(ui.badge("Không đổi", AppUi.GREEN, AppUi.GREEN_SOFT));
        }
        card.addView(head);
        card.addView(ui.space(8));

        // 3-number comparison grid with equal height across all 3 boxes
        LinearLayout grid = ui.row();
        grid.setGravity(Gravity.TOP);
        grid.setBaselineAligned(false);

        LinearLayout oldBox = makeNumBox("Mốc cũ", StocktakeHelper.formatQty(oldBase),
                0xFFF6F8F7, AppUi.BORDER, true, 0xFF8A9A93);
        grid.addView(oldBox, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f));

        LinearLayout newBox = makeNumBox("Tồn mới PC", StocktakeHelper.formatQty(newBase),
                AppUi.GREEN_SOFT, StocktakeHelper.GREEN_BORDER, false, AppUi.GREEN);
        LinearLayout.LayoutParams nlp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.MATCH_PARENT, 1f);
        nlp.setMarginStart(ui.dp(6));
        grid.addView(newBox, nlp);

        LinearLayout actualWrap = ui.column();
        actualWrap.setBackground(ui.shape(AppUi.SURFACE, 10, AppUi.GREEN, 1));
        actualWrap.setPadding(ui.dp(8), ui.dp(6), ui.dp(8), ui.dp(6));
        TextView al = ui.text("Thực tế (sửa)", 10.5f, true);
        al.setTextColor(AppUi.GREEN);
        actualWrap.addView(al);
        actualWrap.addView(ui.space(2));
        EditText actualInput = new EditText(this);
        actualInput.setSaveEnabled(false);
        actualInput.setSingleLine(true);
        actualInput.setBackground(null);
        actualInput.setPadding(0, 0, 0, 0);
        actualInput.setTextSize(15);
        actualInput.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        actualInput.setTextColor(AppUi.TEXT);
        actualInput.setInputType(InputType.TYPE_CLASS_NUMBER |
                InputType.TYPE_NUMBER_FLAG_DECIMAL |
                InputType.TYPE_NUMBER_FLAG_SIGNED);
        actualInput.setEnabled(tracked);
        actualInput.setText(drafts.get(id));
        actualWrap.addView(actualInput);
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.MATCH_PARENT, 1.15f);
        alp.setMarginStart(ui.dp(6));
        grid.addView(actualWrap, alp);
        card.addView(grid);

        card.addView(ui.space(6));
        LinearLayout deltaRow = ui.row();
        double compareBase = applyFreshReference ? newBase : oldBase;
        TextView deltaLabel = ui.muted(applyFreshReference
                ? "Chênh lệch mới (theo tồn PC):"
                : "Chênh lệch (theo mốc cũ):");
        TextView deltaVal = ui.text("", 12.5f, true);
        deltaRow.addView(deltaLabel, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        deltaRow.addView(deltaVal);
        card.addView(deltaRow);
        updateInlineDelta(deltaVal, compareBase, unit, drafts.get(id));

        actualInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                String value = s.toString().trim();
                drafts.put(id, value);
                updateInlineDelta(deltaVal, compareBase, unit, value);
            }
            @Override public void afterTextChanged(Editable s) {}
        });

        if (!tracked) {
            card.addView(ui.space(8));
            Button remove = ui.button("Bỏ mặt hàng này khỏi phiếu", AppUi.BUTTON_DANGER);
            remove.setOnClickListener(v -> {
                drafts.remove(id);
                buildEditScreen();
            });
            card.addView(remove);
        }
        return card;
    }

    private LinearLayout makeNumBox(
            String label, String value, int bg, int border, boolean strike, int valueColor) {
        LinearLayout box = ui.column();
        box.setBackground(ui.shape(bg, 10, border, 1));
        box.setPadding(ui.dp(8), ui.dp(6), ui.dp(8), ui.dp(8));
        TextView l = ui.text(label, 10.5f, true);
        l.setTextColor(strike ? AppUi.MUTED : valueColor);
        box.addView(l);
        box.addView(ui.space(2));
        TextView v = ui.text(value, 15, true);
        v.setTextColor(valueColor);
        if (strike) {
            SpannableString span = new SpannableString(value);
            span.setSpan(new StrikethroughSpan(), 0, value.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            v.setText(span);
        }
        box.addView(v);
        return box;
    }

    private void updateInlineDelta(TextView target, double base, String unit, String raw) {
        Double actual = StocktakeHelper.parseNonNegative(raw);
        if (actual == null || actual < 0) {
            target.setTextColor(AppUi.ERROR);
            target.setText("Số không hợp lệ");
            return;
        }
        double delta = actual - base;
        target.setText(StocktakeHelper.formatDelta(delta, unit));
        target.setTextColor(delta < -1e-6 ? AppUi.ERROR
                : Math.abs(delta) < 1e-6 ? AppUi.MUTED : AppUi.GREEN);
    }

    // ==================== SAVE / DELETE / ACTIONS ====================

    private void openEdit(long id) {
        Intent intent = new Intent(this, StocktakeActivity.class);
        intent.putExtra(EXTRA_STOCKTAKE_ID, id);
        startActivity(intent);
    }

    private void confirmDelete(long id) {
        AlertDialog confirmation = ui.show(ui.dialog("Xóa phiếu kiểm chưa đồng bộ?")
                .setMessage("Phiếu lưu trên điện thoại sẽ bị xóa. Dữ liệu đã đồng bộ trên máy tính không bị tác động.")
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Xóa", (d, w) -> {
                    store.deleteUnsyncedStocktake(id);
                    updateTabBadges();
                    renderPendingTab();
                }));
        ui.styleButton(confirmation.getButton(AlertDialog.BUTTON_POSITIVE), AppUi.BUTTON_DANGER);
    }

    private void showConflictReviewDialog(LocalStore.PendingStocktake row) {
        boolean missingCode = row.serverCode == null || row.serverCode.trim().isEmpty();
        EditText input = new EditText(this);
        input.setHint("Nhập mã chứng từ trên PC");
        input.setSingleLine(true);
        ui.styleInput(input);
        AlertDialog.Builder dialog = ui.dialog("Đã kiểm tra chứng từ trên PC?")
                .setMessage(missingCode
                        ? "PC không trả mã chứng từ. Chỉ xác nhận sau khi đã kiểm tra thủ công trên PC."
                        : "Nhập đúng mã chứng từ " + row.serverCode + " để đánh dấu đã đối chiếu. Phiếu sẽ không gửi lại.")
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Đã đối chiếu", (d, w) -> {
                    if (missingCode || row.serverCode.equalsIgnoreCase(input.getText().toString().trim())) {
                        store.reviewed(false, row.id, row.serverCode);
                        updateTabBadges();
                        renderPendingTab();
                    } else {
                        Toast.makeText(this, "Mã chứng từ không khớp.", Toast.LENGTH_LONG).show();
                    }
                });
        if (!missingCode) dialog.setView(input);
        ui.show(dialog);
    }

    private JSONObject originalLine(int itemId) {
        if (editingPayload == null) return null;
        JSONArray lines = editingPayload.optJSONArray("items");
        if (lines == null) return null;
        for (int i = 0; i < lines.length(); i++) {
            JSONObject row = lines.optJSONObject(i);
            if (row != null && row.optInt("item_id") == itemId) return row;
        }
        return null;
    }

    private void saveStocktake() {
        if (!hasRevisionData || stock.isEmpty()) {
            Toast.makeText(this, "Hãy đồng bộ dữ liệu tồn mới trước.", Toast.LENGTH_LONG).show();
            return;
        }
        if (drafts.isEmpty()) {
            Toast.makeText(this, "Chưa nhập tồn thực tế của mặt hàng nào.", Toast.LENGTH_LONG).show();
            return;
        }
        try {
            JSONArray lines = buildValidatedLines(false);
            JSONObject payload = new JSONObject();
            payload.put("client_sync_id", UUID.randomUUID().toString());
            payload.put("reason", "Kiểm kho Android");
            payload.put("items", lines);

            store.saveStocktake(payload, new SimpleDateFormat(
                    "yyyy-MM-dd'T'HH:mm:ss", Locale.US).format(new Date()));
            drafts.clear();
            Toast.makeText(this, "Đã lưu phiếu kiểm offline. Bấm Đồng bộ ngay để gửi lên PC.",
                    Toast.LENGTH_LONG).show();
            switchTab(TAB_PENDING, "");
        } catch (Exception ex) {
            ui.show(ui.dialog("Chưa lưu được phiếu kiểm")
                    .setMessage(ex.getMessage())
                    .setPositiveButton("Đóng", null));
        }
    }

    private void saveEditedStocktake(boolean isConflictMode) {
        if (isConflictMode && !applyFreshReference) {
            ui.show(ui.dialog("Chưa xác nhận mốc tồn mới")
                    .setMessage("Hãy tích vào ô “Áp dụng mốc tồn mới trên PC” sau khi đối chiếu số lượng để tránh lỗi 409 lặp lại.")
                    .setPositiveButton("Đã hiểu", null));
            return;
        }
        if (drafts.isEmpty()) {
            Toast.makeText(this, "Phiếu không còn mặt hàng nào. Hãy quay lại và Xóa phiếu nếu không cần.",
                    Toast.LENGTH_LONG).show();
            return;
        }
        try {
            JSONArray lines = buildValidatedLines(applyFreshReference);
            JSONObject payload = new JSONObject();
            payload.put("client_sync_id", UUID.randomUUID().toString());
            payload.put("reason", "Kiểm kho Android");
            payload.put("items", lines);
            store.updateStocktake(editingId, payload);
            Toast.makeText(this, "Đã cập nhật phiếu kiểm. Phiếu sẵn sàng đồng bộ lên PC.",
                    Toast.LENGTH_LONG).show();
            finish();
        } catch (Exception ex) {
            ui.show(ui.dialog("Chưa lưu được phiếu kiểm")
                    .setMessage(ex.getMessage())
                    .setPositiveButton("Đóng", null));
        }
    }

    private JSONArray buildValidatedLines(boolean useFreshBase) throws Exception {
        JSONArray lines = new JSONArray();
        for (JSONObject row : stock) {
            int id = row.optInt("item_id");
            String value = drafts.get(id);
            if (value == null) continue;
            JSONObject conflictItem = editingConflictMap.get(id);
            boolean tracked = StocktakeHelper.latestTracked(row, conflictItem);
            if (!tracked) {
                throw new Exception(row.optString("item_name") + " đã ngừng theo dõi. Không thể kiểm kho.");
            }
            Double quantity = StocktakeHelper.parseNonNegative(value);
            if (quantity == null) {
                throw new Exception("Số thực tế không hợp lệ: " + row.optString("item_name"));
            }
            if (quantity < 0) {
                throw new Exception("Tồn thực tế phải là số không âm.");
            }

            JSONObject original = useFreshBase ? null : originalLine(id);
            double expectedQty = original == null
                    ? StocktakeHelper.latestQuantity(row, conflictItem, row.optDouble("stock_quantity", 0))
                    : original.optDouble("expected_quantity", 0);
            long expectedRev = original == null
                    ? StocktakeHelper.latestRevision(row, conflictItem, row.optLong("stock_revision", -1L))
                    : original.optLong("expected_revision", -1L);
            if (expectedRev < 0) {
                throw new Exception("Thiếu phiên bản tồn. Đồng bộ lại trước khi kiểm.");
            }
            JSONObject line = new JSONObject();
            line.put("item_id", id);
            line.put("actual_quantity", quantity);
            line.put("expected_quantity", expectedQty);
            line.put("expected_revision", expectedRev);
            lines.put(line);
        }
        if (lines.length() != drafts.size()) {
            throw new Exception("Hãy bỏ mặt hàng không còn trong danh mục trước khi lưu.");
        }
        return lines;
    }

    @Override
    protected void onDestroy() {
        if (tabBar != null) tabBar.removeCallbacks(watchSync);
        if (store != null) store.close();
        super.onDestroy();
    }
}

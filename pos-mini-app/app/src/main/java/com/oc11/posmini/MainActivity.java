package com.oc11.posmini;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.google.zxing.client.android.Intents;
import com.journeyapps.barcodescanner.CaptureActivity;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {
    private static final int CAMERA_REQUEST = 101;
    private static final int QR_REQUEST = 102;

    private static final int TAB_TABLES = 0;
    private static final int TAB_MENU = 1;
    private static final int TAB_ORDERS = 2;

    private static final int ORDERS_FILTER_OPEN = 0;
    private static final int ORDERS_FILTER_PAID = 1;

    private static final int CLOUD_UNPAIRED = 0;
    private static final int CLOUD_LOADING = 1;
    private static final int CLOUD_OK = 2;
    private static final int CLOUD_ERROR = 3;

    private PosUi ui;
    private LocalStore store;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean destroyed = false;
    private volatile boolean pairingCancelled = false;
    private volatile boolean pairingInFlight = false;
    private volatile boolean bootstrapInFlight = false;
    private volatile boolean orderActionInFlight = false;

    // Cloud data
    private PosMiniModels.BootstrapData bootstrap;
    private int cloudState = CLOUD_UNPAIRED;
    private String lastError = "";
    private int currentTab = TAB_TABLES;
    private int selectedAreaId = -1;
    private int selectedGroupId = 0; // 0 = Tất cả
    private int ordersFilter = ORDERS_FILTER_OPEN;
    private String searchQuery = "";
    private String pairingStatusText = "";

    // Active order / cart state
    private Integer activeTableId = null;
    private String activeOrderType = "DINE_IN"; // DINE_IN | TAKEAWAY
    private Long editingOrderId = null;
    private String editingOrderCode = null;
    private int editingOrderVersion = 0;
    private String activeOrderNote = "";
    private String pendingSaveSyncId = null;
    private String pendingPaySyncId = null;
    private final List<PosMiniModels.OrderLine> cart = new ArrayList<>();

    // UI references
    private TextView cloudBadge;
    private TextView refreshBtn;
    private TextView settingsBtn;
    private LinearLayout contentContainer;
    private LinearLayout pairingBanner;
    private TextView pairingBannerText;
    private LinearLayout stickyCartBar;
    private TextView cartBarSummary;
    private LinearLayout bottomNav;
    private final TextView[] navButtons = new TextView[3];
    private final View[] navIndicators = new View[3];

    // Active dialogs (tracked for clean dismissal)
    private Dialog currentDialog;
    private boolean showManualOnUnpaired = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ui = new PosUi(this);
        store = new LocalStore(this);
        buildShell();

        if (store.isPaired()) {
            loadCachedBootstrap();
            cloudState = bootstrap == null ? CLOUD_LOADING : CLOUD_OK;
            renderCurrentState();
            fetchBootstrap(false);
        } else {
            cloudState = CLOUD_UNPAIRED;
            renderCurrentState();
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        pairingCancelled = true;
        dismissCurrentDialog();
        executor.shutdownNow();
        super.onDestroy();
    }

    private void buildShell() {
        LinearLayout root = ui.column();
        root.setBackgroundColor(PosUi.SURFACE);

        // Top Bar (#064F73)
        LinearLayout topbar = ui.row();
        topbar.setBackgroundColor(PosUi.TOPBAR);
        topbar.setPadding(ui.dp(14), ui.dp(8), ui.dp(6), ui.dp(8));
        topbar.setMinimumHeight(ui.dp(56));

        TextView title = ui.text("POS Mini · Ốc 11", 18, true, PosUi.ON_TOPBAR);
        title.setSingleLine(true);
        topbar.addView(title, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        cloudBadge = ui.pill("Chưa nối", PosUi.WARNING, PosUi.WARNING_BG, PosUi.WARNING_DOT);
        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        badgeLp.rightMargin = ui.dp(6);
        topbar.addView(cloudBadge, badgeLp);

        refreshBtn = ui.iconButton("↻", "Làm mới dữ liệu", PosUi.ON_TOPBAR, 0x24FFFFFF);
        refreshBtn.setOnClickListener(v -> {
            if (!store.isPaired()) {
                toast("Chưa ghép nối Cloud.");
                return;
            }
            fetchBootstrap(true);
        });
        topbar.addView(refreshBtn, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));

        settingsBtn = ui.iconButton("⚙", "Cài đặt kết nối", PosUi.ON_TOPBAR, 0x24FFFFFF);
        settingsBtn.setOnClickListener(v -> showSettingsDialog());
        topbar.addView(settingsBtn, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));

        root.addView(topbar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Live pairing banner (visible while polling approval)
        pairingBanner = ui.row();
        pairingBanner.setBackgroundColor(PosUi.WARNING_BG);
        pairingBanner.setPadding(ui.dp(14), ui.dp(10), ui.dp(10), ui.dp(10));
        pairingBanner.setVisibility(View.GONE);
        pairingBannerText = ui.text("", 13, true, PosUi.WARNING);
        pairingBanner.addView(pairingBannerText, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button cancelPairBtn = ui.button("Hủy", PosUi.BTN_DANGER_QUIET);
        cancelPairBtn.setTextSize(13);
        cancelPairBtn.setPadding(ui.dp(10), ui.dp(6), ui.dp(10), ui.dp(6));
        cancelPairBtn.setMinHeight(ui.dp(36));
        cancelPairBtn.setMinimumHeight(ui.dp(36));
        cancelPairBtn.setOnClickListener(v -> {
            pairingCancelled = true;
            pairingInFlight = false;
            pairingBanner.setVisibility(View.GONE);
            toast("Đã hủy chờ duyệt.");
        });
        pairingBanner.addView(cancelPairBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(pairingBanner, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Main screen container
        contentContainer = ui.column();
        root.addView(contentContainer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // Sticky bottom cart bar (#0369A1)
        stickyCartBar = ui.row();
        stickyCartBar.setBackgroundColor(PosUi.PRIMARY);
        stickyCartBar.setPadding(ui.dp(16), ui.dp(10), ui.dp(12), ui.dp(10));
        stickyCartBar.setMinimumHeight(ui.dp(58));
        stickyCartBar.setVisibility(View.GONE);
        stickyCartBar.setOnClickListener(v -> showCartDialog());

        cartBarSummary = ui.text("0 món · 0đ", 16, true, Color.WHITE);
        stickyCartBar.addView(cartBarSummary, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView viewOrderPill = ui.text("Xem đơn →", 14, true, PosUi.PRIMARY);
        viewOrderPill.setBackground(ui.rippleCard(Color.WHITE, PosUi.SELECTED, 999, Color.TRANSPARENT, 0));
        viewOrderPill.setPadding(ui.dp(16), ui.dp(8), ui.dp(16), ui.dp(8));
        viewOrderPill.setMinHeight(ui.dp(40));
        viewOrderPill.setGravity(Gravity.CENTER);
        viewOrderPill.setOnClickListener(v -> showCartDialog());
        stickyCartBar.addView(viewOrderPill, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(stickyCartBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Bottom navigation (3 tabs: Bàn | Gọi món | Đơn hôm nay)
        LinearLayout navWrapper = ui.column();
        navWrapper.setBackgroundColor(PosUi.PANEL);
        navWrapper.addView(ui.divider());

        bottomNav = ui.row();
        bottomNav.setMinimumHeight(ui.dp(60));
        String[] labels = {"Bàn", "Gọi món", "Đơn hôm nay"};
        for (int i = 0; i < 3; i++) {
            final int index = i;
            LinearLayout tabItem = ui.column();
            tabItem.setGravity(Gravity.CENTER_HORIZONTAL);
            tabItem.setBackground(ui.rippleCard(Color.TRANSPARENT, PosUi.SELECTED, 0, Color.TRANSPARENT, 0));
            tabItem.setOnClickListener(v -> switchTab(index));

            View indicator = new View(this);
            indicator.setBackgroundColor(PosUi.PRIMARY);
            LinearLayout.LayoutParams indLp = new LinearLayout.LayoutParams(
                    ui.dp(44), ui.dp(3));
            tabItem.addView(indicator, indLp);

            TextView label = ui.text(labels[i], 14, true, PosUi.MUTED);
            label.setGravity(Gravity.CENTER);
            label.setPadding(ui.dp(4), ui.dp(12), ui.dp(4), ui.dp(12));
            label.setMinHeight(ui.dp(48));
            tabItem.addView(label, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            navIndicators[i] = indicator;
            navButtons[i] = label;
            bottomNav.addView(tabItem, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
        navWrapper.addView(bottomNav, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(navWrapper, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ui.setContentView(root);
    }

    private void renderCurrentState() {
        updateCloudBadge();
        updatePairingBanner();

        if (!store.isPaired()) {
            bottomNav.setVisibility(View.GONE);
            stickyCartBar.setVisibility(View.GONE);
            refreshBtn.setVisibility(View.GONE);
            renderUnpairedScreen();
            return;
        }

        bottomNav.setVisibility(View.VISIBLE);
        refreshBtn.setVisibility(View.VISIBLE);
        updateBottomNav();
        updateCartBar();

        if (currentTab == TAB_TABLES) {
            renderTablesTab();
        } else if (currentTab == TAB_MENU) {
            renderMenuTab();
        } else {
            renderOrdersTab();
        }
    }

    private void updateCloudBadge() {
        if (!store.isPaired() || cloudState == CLOUD_UNPAIRED) {
            cloudBadge.setText("Chưa nối");
            cloudBadge.setTextColor(PosUi.WARNING);
            cloudBadge.setBackground(ui.shape(PosUi.WARNING_BG, 999, PosUi.WARNING_DOT, 1));
        } else if (cloudState == CLOUD_LOADING) {
            cloudBadge.setText("Đang tải...");
            cloudBadge.setTextColor(PosUi.PRIMARY);
            cloudBadge.setBackground(ui.shape(PosUi.SELECTED, 999, PosUi.TILE_LINE, 1));
        } else if (cloudState == CLOUD_OK) {
            cloudBadge.setText("Cloud OK");
            cloudBadge.setTextColor(PosUi.SUCCESS);
            cloudBadge.setBackground(ui.shape(PosUi.SUCCESS_BG, 999, PosUi.SUCCESS_LINE, 1));
        } else {
            cloudBadge.setText("Lỗi mạng");
            cloudBadge.setTextColor(PosUi.DANGER);
            cloudBadge.setBackground(ui.shape(PosUi.DANGER_BG, 999, PosUi.DANGER_LINE, 1));
        }
    }

    private void updatePairingBanner() {
        if (pairingInFlight && !pairingStatusText.isEmpty()) {
            pairingBannerText.setText(pairingStatusText);
            pairingBanner.setVisibility(View.VISIBLE);
        } else {
            pairingBanner.setVisibility(View.GONE);
        }
    }

    private void updateBottomNav() {
        int openCount = bootstrap == null ? 0 : bootstrap.openOrders.size();
        String[] labels = {
                "Bàn",
                "Gọi món",
                openCount > 0 ? ("Đơn (" + openCount + ")") : "Đơn hôm nay"
        };
        for (int i = 0; i < 3; i++) {
            boolean active = (i == currentTab);
            navButtons[i].setText(labels[i]);
            navButtons[i].setTextColor(active ? PosUi.PRIMARY : PosUi.MUTED);
            navButtons[i].setTypeface(Typeface.create(active ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
            navIndicators[i].setVisibility(active ? View.VISIBLE : View.INVISIBLE);
        }
    }

    private void updateCartBar() {
        int qty = cartTotalQty();
        long total = cartSubtotal();
        boolean show = store.isPaired() && (qty > 0 || editingOrderId != null);
        if (currentTab == TAB_ORDERS && qty == 0) show = false;
        stickyCartBar.setVisibility(show ? View.VISIBLE : View.GONE);
        if (show) {
            String contextLabel = activeOrderTitle();
            cartBarSummary.setText(qty + " món · " + OrderMath.formatVnd(total)
                    + (currentTab == TAB_MENU ? "" : " · " + contextLabel));
        }
    }

    private void switchTab(int tab) {
        currentTab = tab;
        renderCurrentState();
    }

    // -------------------------------------------------------------------------
    // Unpaired / Cloud Pairing Screen
    // -------------------------------------------------------------------------

    private void renderUnpairedScreen() {
        contentContainer.removeAllViews();
        LinearLayout page = ui.column();
        page.setPadding(ui.dp(16), ui.dp(20), ui.dp(16), ui.dp(24));

        LinearLayout hero = ui.card(PosUi.PANEL, 16, PosUi.LINE, 1);
        hero.setPadding(ui.dp(20), ui.dp(22), ui.dp(20), ui.dp(22));
        hero.addView(ui.pill("POS Mini · Cloud D1", PosUi.PRIMARY, PosUi.SELECTED, PosUi.TILE_LINE));
        hero.addView(ui.spaceV(12));
        hero.addView(ui.text("Kết nối Quán Ốc 11", 22, true, PosUi.INK));
        hero.addView(ui.spaceV(6));
        hero.addView(ui.muted(
                "Ghép nối điện thoại với Cloud để xem bàn, gọi món nhanh và thanh toán đồng bộ trực tiếp.", 14));
        hero.addView(ui.spaceV(18));

        Button scanBtn = ui.button("Quét mã QR từ PC / Manager Online", PosUi.BTN_PRIMARY);
        scanBtn.setMinHeight(ui.dp(52));
        scanBtn.setOnClickListener(v -> startQrScan());
        hero.addView(scanBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        hero.addView(ui.spaceV(10));

        Button manualToggle = ui.button(
                showManualOnUnpaired ? "Ẩn nhập thủ công" : "Nhập thủ công (Cloud URL & Token)",
                PosUi.BTN_OUTLINE);
        manualToggle.setOnClickListener(v -> {
            showManualOnUnpaired = !showManualOnUnpaired;
            renderUnpairedScreen();
        });
        hero.addView(manualToggle, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        if (showManualOnUnpaired) {
            hero.addView(ui.spaceV(16));
            hero.addView(ui.divider());
            hero.addView(ui.spaceV(14));
            buildManualCredentialForm(hero, null);
        }

        page.addView(hero, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        contentContainer.addView(ui.scroll(page), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void buildManualCredentialForm(LinearLayout parent, Dialog dialogToClose) {
        TextView urlLabel = ui.text("Địa chỉ Cloud HTTPS", 13, true, PosUi.SECONDARY);
        parent.addView(urlLabel);
        parent.addView(ui.spaceV(6));
        EditText urlInput = ui.input("https://oc11-sync-api.trungtn87.workers.dev");
        urlInput.setText(store.getCloudUrl());
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setSingleLine(true);
        parent.addView(urlInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        parent.addView(ui.spaceV(12));

        TextView storeLabel = ui.text("Mã cửa hàng (tùy chọn)", 13, true, PosUi.SECONDARY);
        parent.addView(storeLabel);
        parent.addView(ui.spaceV(6));
        EditText storeInput = ui.input("VD: store12345678");
        storeInput.setText(store.getStoreId());
        storeInput.setSingleLine(true);
        parent.addView(storeInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        parent.addView(ui.spaceV(12));

        TextView tokenLabel = ui.text("Device Bearer Token", 13, true, PosUi.SECONDARY);
        parent.addView(tokenLabel);
        parent.addView(ui.spaceV(6));
        EditText tokenInput = ui.input("Dán token thiết bị (>= 32 ký tự)");
        tokenInput.setText(store.getDeviceToken());
        tokenInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        parent.addView(tokenInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        parent.addView(ui.spaceV(14));

        Button saveBtn = ui.button("Lưu & kết nối Cloud", PosUi.BTN_PRIMARY);
        saveBtn.setOnClickListener(v -> {
            String url = OrderMath.normalizeCloudUrl(urlInput.getText().toString());
            String storeId = storeInput.getText().toString().trim();
            String token = tokenInput.getText().toString().trim();
            if (!OrderMath.isValidCloudUrl(url)) {
                toast("Địa chỉ Cloud phải dùng HTTPS.");
                return;
            }
            if (!storeId.isEmpty() && !OrderMath.isValidStoreId(storeId)) {
                toast("Mã cửa hàng phải gồm 8–64 ký tự chữ/số.");
                return;
            }
            if (token.length() < 32) {
                toast("Token thiết bị cần tối thiểu 32 ký tự.");
                return;
            }
            if (!store.saveCredentials(url, storeId, "Quán Ốc 11", token, nowDisplay())) {
                toast("Không lưu được thông tin kết nối.");
                return;
            }
            if (dialogToClose != null) dialogToClose.dismiss();
            cloudState = CLOUD_LOADING;
            lastError = "";
            renderCurrentState();
            fetchBootstrap(true);
        });
        parent.addView(saveBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
    }

    // -------------------------------------------------------------------------
    // Tab 1: Bàn (Tables)
    // -------------------------------------------------------------------------

    private void renderTablesTab() {
        contentContainer.removeAllViews();
        LinearLayout wrapper = ui.column();

        if (!lastError.isEmpty()) {
            wrapper.addView(buildErrorBanner());
        }

        if (bootstrap == null) {
            LinearLayout loadingBox = ui.card(PosUi.PANEL, 14, PosUi.LINE, 1);
            loadingBox.setPadding(ui.dp(18), ui.dp(24), ui.dp(18), ui.dp(24));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.setMargins(ui.dp(14), ui.dp(16), ui.dp(14), ui.dp(12));
            loadingBox.addView(ui.text(
                    cloudState == CLOUD_LOADING ? "Đang tải bàn và thực đơn..." : "Chưa có dữ liệu bàn",
                    16, true, PosUi.INK));
            loadingBox.addView(ui.spaceV(6));
            loadingBox.addView(ui.muted(
                    cloudState == CLOUD_LOADING
                            ? "Đang đồng bộ từ Cloudflare Worker D1."
                            : "Kiểm tra kết nối mạng rồi bấm Thử lại.", 13));
            if (cloudState != CLOUD_LOADING) {
                loadingBox.addView(ui.spaceV(12));
                Button retry = ui.button("Thử lại", PosUi.BTN_PRIMARY);
                retry.setOnClickListener(v -> fetchBootstrap(true));
                loadingBox.addView(retry);
            }
            wrapper.addView(loadingBox, lp);
            contentContainer.addView(wrapper, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            return;
        }

        // Area segmented tabs
        if (!bootstrap.areas.isEmpty()) {
            boolean foundArea = false;
            for (PosMiniModels.Area a : bootstrap.areas) {
                if (a.id == selectedAreaId) {
                    foundArea = true;
                    break;
                }
            }
            if (!foundArea) selectedAreaId = bootstrap.areas.get(0).id;

            HorizontalScrollView areaScroll = new HorizontalScrollView(this);
            areaScroll.setHorizontalScrollBarEnabled(false);
            areaScroll.setBackgroundColor(PosUi.PANEL);
            LinearLayout areaRow = ui.row();
            areaRow.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));
            for (int i = 0; i < bootstrap.areas.size(); i++) {
                final PosMiniModels.Area area = bootstrap.areas.get(i);
                int occupiedCount = countOccupiedInArea(area.id);
                String chipLabel = occupiedCount > 0 ? area.name + " (" + occupiedCount + ")" : area.name;
                TextView chip = ui.chip(chipLabel, area.id == selectedAreaId);
                chip.setOnClickListener(v -> {
                    selectedAreaId = area.id;
                    renderTablesTab();
                });
                LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                if (i > 0) cp.leftMargin = ui.dp(8);
                areaRow.addView(chip, cp);
            }
            areaScroll.addView(areaRow);
            wrapper.addView(areaScroll, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            wrapper.addView(ui.divider());
        }

        LinearLayout scrollBody = ui.column();
        scrollBody.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(20));

        // Full-width quick takeaway button
        Button quickOrderBtn = ui.button("+ Tạo đơn nhanh (Mang về)", PosUi.BTN_PRIMARY);
        quickOrderBtn.setMinHeight(ui.dp(50));
        quickOrderBtn.setOnClickListener(v -> startNewTakeawayOrder());
        LinearLayout.LayoutParams qLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        qLp.bottomMargin = ui.dp(12);
        scrollBody.addView(quickOrderBtn, qLp);

        // Filter tables for selected area
        List<PosMiniModels.TableInfo> areaTables = new ArrayList<>();
        for (PosMiniModels.TableInfo t : bootstrap.tables) {
            if (bootstrap.areas.isEmpty() || t.areaId == selectedAreaId) {
                areaTables.add(t);
            }
        }

        if (areaTables.isEmpty()) {
            LinearLayout empty = ui.card(PosUi.PANEL, 14, PosUi.LINE, 1);
            empty.setPadding(ui.dp(18), ui.dp(22), ui.dp(18), ui.dp(22));
            empty.addView(ui.text("Chưa có bàn trong khu vực này", 15, true, PosUi.INK));
            empty.addView(ui.spaceV(4));
            empty.addView(ui.muted("Bạn vẫn có thể tạo đơn nhanh bằng nút ở trên.", 13));
            scrollBody.addView(empty);
        } else {
            // 2-column grid of large touch-friendly table cards
            for (int i = 0; i < areaTables.size(); i += 2) {
                LinearLayout row = ui.row();
                LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                rowLp.bottomMargin = ui.dp(10);

                PosMiniModels.TableInfo leftTable = areaTables.get(i);
                row.addView(buildTableCard(leftTable), new LinearLayout.LayoutParams(
                        0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                row.addView(ui.spaceH(10));

                if (i + 1 < areaTables.size()) {
                    PosMiniModels.TableInfo rightTable = areaTables.get(i + 1);
                    row.addView(buildTableCard(rightTable), new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                } else {
                    View placeholder = new View(this);
                    row.addView(placeholder, new LinearLayout.LayoutParams(0, 1, 1f));
                }
                scrollBody.addView(row, rowLp);
            }
        }

        wrapper.addView(ui.scroll(scrollBody), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        contentContainer.addView(wrapper, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private View buildTableCard(PosMiniModels.TableInfo table) {
        PosMiniModels.OrderSummary open = bootstrap.findOpenOrderForTable(table.id);
        boolean occupied = open != null;

        LinearLayout card = ui.column();
        card.setPadding(ui.dp(14), ui.dp(14), ui.dp(14), ui.dp(14));
        card.setMinimumHeight(ui.dp(104));
        card.setBackground(ui.rippleCard(
                occupied ? PosUi.WARNING_BG : PosUi.PANEL,
                occupied ? Color.parseColor("#FDE68A") : PosUi.SELECTED,
                14,
                occupied ? PosUi.WARNING_DOT : PosUi.LINE,
                occupied ? 1.5f : 1f));
        card.setOnClickListener(v -> openTable(table, open));

        LinearLayout head = ui.row();
        TextView nameTv = ui.text(table.name, 17, true, occupied ? PosUi.WARNING : PosUi.INK);
        head.addView(nameTv, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        View dot = new View(this);
        dot.setBackground(ui.shape(occupied ? PosUi.WARNING_DOT : PosUi.LINE, 999, Color.TRANSPARENT, 0));
        head.addView(dot, new LinearLayout.LayoutParams(ui.dp(10), ui.dp(10)));
        card.addView(head);

        card.addView(ui.spaceV(8));

        if (occupied) {
            card.addView(ui.text("Đang có khách", 12, true, PosUi.WARNING));
            card.addView(ui.spaceV(6));
            String meta = open.totalQty() + " món · " + OrderMath.formatVnd(open.totalAmount);
            card.addView(ui.text(meta, 14, true, PosUi.PRIMARY));
        } else {
            card.addView(ui.muted("Trống", 13));
            if (table.seats > 0) {
                card.addView(ui.spaceV(4));
                card.addView(ui.muted(table.seats + " chỗ", 12));
            }
        }
        return card;
    }

    private int countOccupiedInArea(int areaId) {
        if (bootstrap == null) return 0;
        int count = 0;
        for (PosMiniModels.TableInfo t : bootstrap.tables) {
            if (t.areaId == areaId && bootstrap.findOpenOrderForTable(t.id) != null) {
                count++;
            }
        }
        return count;
    }

    private void openTable(PosMiniModels.TableInfo table, PosMiniModels.OrderSummary existingOpen) {
        if (existingOpen != null) {
            loadOrderIntoCart(existingOpen);
        } else {
            // Preserve unsent takeaway/different table warning only if cart has unsaved changes
            if (activeTableId != null && activeTableId.equals(table.id)) {
                currentTab = TAB_MENU;
                renderCurrentState();
                return;
            }
            activeTableId = table.id;
            activeOrderType = "DINE_IN";
            editingOrderId = null;
            editingOrderCode = null;
            editingOrderVersion = 0;
            activeOrderNote = "";
            pendingSaveSyncId = null;
            pendingPaySyncId = null;
            cart.clear();
        }
        currentTab = TAB_MENU;
        renderCurrentState();
    }

    private void startNewTakeawayOrder() {
        activeTableId = null;
        activeOrderType = "TAKEAWAY";
        editingOrderId = null;
        editingOrderCode = null;
        editingOrderVersion = 0;
        activeOrderNote = "";
        pendingSaveSyncId = null;
        pendingPaySyncId = null;
        cart.clear();
        currentTab = TAB_MENU;
        renderCurrentState();
    }

    private void loadOrderIntoCart(PosMiniModels.OrderSummary order) {
        activeTableId = order.tableId;
        activeOrderType = order.isTakeaway() ? "TAKEAWAY" : "DINE_IN";
        editingOrderId = order.id;
        editingOrderCode = order.orderCode;
        editingOrderVersion = order.version;
        activeOrderNote = order.note == null ? "" : order.note;
        pendingSaveSyncId = null;
        pendingPaySyncId = null;
        cart.clear();
        for (PosMiniModels.OrderLine src : order.items) {
            cart.add(new PosMiniModels.OrderLine(
                    src.menuItemId, src.optionId, src.itemName, src.optionName,
                    src.unitName, src.quantity, src.unitPrice, src.note));
        }
    }

    // -------------------------------------------------------------------------
    // Tab 2: Gọi món (Menu)
    // -------------------------------------------------------------------------

    private void renderMenuTab() {
        contentContainer.removeAllViews();
        LinearLayout wrapper = ui.column();

        if (!lastError.isEmpty()) {
            wrapper.addView(buildErrorBanner());
        }

        // Active table header strip
        LinearLayout contextStrip = ui.row();
        contextStrip.setBackgroundColor(PosUi.SELECTED);
        contextStrip.setPadding(ui.dp(14), ui.dp(8), ui.dp(10), ui.dp(8));
        TextView ctxText = ui.text(activeOrderHeaderSubtitle(), 14, true, PosUi.PRIMARY);
        contextStrip.addView(ctxText, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button changeTableBtn = ui.button("Đổi bàn", PosUi.BTN_QUIET);
        changeTableBtn.setTextSize(13);
        changeTableBtn.setPadding(ui.dp(10), ui.dp(4), ui.dp(10), ui.dp(4));
        changeTableBtn.setMinHeight(ui.dp(36));
        changeTableBtn.setMinimumHeight(ui.dp(36));
        changeTableBtn.setOnClickListener(v -> switchTab(TAB_TABLES));
        contextStrip.addView(changeTableBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        wrapper.addView(contextStrip);
        wrapper.addView(ui.divider());

        // Search box (accent-insensitive Vietnamese search)
        LinearLayout searchRow = ui.row();
        searchRow.setBackgroundColor(PosUi.PANEL);
        searchRow.setPadding(ui.dp(12), ui.dp(8), ui.dp(12), ui.dp(8));

        EditText searchInput = ui.input("Tìm món không dấu (vd: oc huong, bia)...");
        searchInput.setSingleLine(true);
        searchInput.setText(searchQuery);
        searchInput.setSelection(searchQuery.length());
        searchRow.addView(searchInput, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView clearBtn = ui.iconButton("×", "Xóa tìm kiếm", PosUi.MUTED, PosUi.SELECTED);
        clearBtn.setVisibility(searchQuery.isEmpty() ? View.GONE : View.VISIBLE);
        clearBtn.setOnClickListener(v -> {
            searchQuery = "";
            searchInput.setText("");
        });
        searchRow.addView(clearBtn, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));
        wrapper.addView(searchRow);

        // Category chips
        if (bootstrap != null && !bootstrap.menuGroups.isEmpty()) {
            HorizontalScrollView catScroll = new HorizontalScrollView(this);
            catScroll.setHorizontalScrollBarEnabled(false);
            catScroll.setBackgroundColor(PosUi.PANEL);
            LinearLayout catRow = ui.row();
            catRow.setPadding(ui.dp(12), ui.dp(2), ui.dp(12), ui.dp(10));

            TextView allChip = ui.chip("Tất cả", selectedGroupId == 0);
            allChip.setOnClickListener(v -> {
                selectedGroupId = 0;
                renderMenuTab();
            });
            catRow.addView(allChip);

            for (PosMiniModels.MenuGroup group : bootstrap.menuGroups) {
                TextView gChip = ui.chip(group.name, selectedGroupId == group.id);
                gChip.setOnClickListener(v -> {
                    selectedGroupId = group.id;
                    renderMenuTab();
                });
                LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                cp.leftMargin = ui.dp(8);
                catRow.addView(gChip, cp);
            }
            catScroll.addView(catRow);
            wrapper.addView(catScroll);
        }
        wrapper.addView(ui.divider());

        LinearLayout menuGrid = ui.column();
        menuGrid.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(24));

        ScrollView menuScroll = ui.scroll(menuGrid);
        wrapper.addView(menuScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        populateMenuGrid(menuGrid);

        searchInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                searchQuery = s.toString();
                clearBtn.setVisibility(searchQuery.isEmpty() ? View.GONE : View.VISIBLE);
                populateMenuGrid(menuGrid);
            }
        });

        contentContainer.addView(wrapper, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void populateMenuGrid(LinearLayout gridContainer) {
        gridContainer.removeAllViews();
        if (bootstrap == null || bootstrap.menuItems.isEmpty()) {
            LinearLayout empty = ui.card(PosUi.PANEL, 14, PosUi.LINE, 1);
            empty.setPadding(ui.dp(18), ui.dp(22), ui.dp(18), ui.dp(22));
            empty.addView(ui.text("Chưa có thực đơn", 15, true, PosUi.INK));
            empty.addView(ui.spaceV(6));
            empty.addView(ui.muted("Bấm nút ↻ ở góc trên để tải thực đơn từ Cloud.", 13));
            gridContainer.addView(empty);
            return;
        }

        String normQuery = OrderMath.normalizeSearch(searchQuery);
        List<PosMiniModels.MenuItem> filtered = new ArrayList<>();
        for (PosMiniModels.MenuItem item : bootstrap.menuItems) {
            if (selectedGroupId != 0 && item.menuGroupId != selectedGroupId) continue;
            if (!OrderMath.matchesSearch(normQuery, item.searchKey)) continue;
            filtered.add(item);
        }

        if (filtered.isEmpty()) {
            LinearLayout empty = ui.card(PosUi.PANEL, 14, PosUi.LINE, 1);
            empty.setPadding(ui.dp(18), ui.dp(20), ui.dp(18), ui.dp(20));
            empty.addView(ui.text("Không tìm thấy món phù hợp", 15, true, PosUi.INK));
            empty.addView(ui.spaceV(4));
            empty.addView(ui.muted("Thử tìm từ khóa khác hoặc chọn nhóm \"Tất cả\".", 13));
            gridContainer.addView(empty);
            return;
        }

        Map<Integer, Integer> qtyByItem = new HashMap<>();
        for (PosMiniModels.OrderLine line : cart) {
            Integer prev = qtyByItem.get(line.menuItemId);
            qtyByItem.put(line.menuItemId, (prev == null ? 0 : prev) + line.quantity);
        }

        for (int i = 0; i < filtered.size(); i += 2) {
            LinearLayout row = ui.row();
            LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            rowLp.bottomMargin = ui.dp(10);

            PosMiniModels.MenuItem left = filtered.get(i);
            Integer leftQty = qtyByItem.get(left.id);
            row.addView(buildMenuTile(left, leftQty == null ? 0 : leftQty, gridContainer),
                    new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            row.addView(ui.spaceH(10));

            if (i + 1 < filtered.size()) {
                PosMiniModels.MenuItem right = filtered.get(i + 1);
                Integer rightQty = qtyByItem.get(right.id);
                row.addView(buildMenuTile(right, rightQty == null ? 0 : rightQty, gridContainer),
                        new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            } else {
                row.addView(new View(this), new LinearLayout.LayoutParams(0, 1, 1f));
            }
            gridContainer.addView(row, rowLp);
        }
    }

    private View buildMenuTile(PosMiniModels.MenuItem item, int inCartQty, LinearLayout gridContainer) {
        FrameLayout frame = new FrameLayout(this);
        LinearLayout tile = ui.column();
        tile.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(12));
        tile.setMinimumHeight(ui.dp(102));
        tile.setBackground(ui.rippleCard(
                PosUi.TILE,
                Color.parseColor("#E0F2FF"),
                12,
                inCartQty > 0 ? PosUi.PRIMARY : PosUi.TILE_LINE,
                inCartQty > 0 ? 1.5f : 1f));
        tile.setOnClickListener(v -> {
            if (!item.options.isEmpty()) {
                showOptionPickerDialog(item, gridContainer);
            } else {
                addOrIncrementCartLine(
                        item.id, null, item.name, null, item.unitName, 1, item.basePrice, null);
                toast("Đã thêm +1 " + item.name);
                populateMenuGrid(gridContainer);
                updateCartBar();
            }
        });

        TextView nameTv = ui.text(item.name, 14, true, PosUi.INK);
        nameTv.setMaxLines(2);
        nameTv.setEllipsize(TextUtils.TruncateAt.END);
        if (inCartQty > 0) {
            nameTv.setPadding(0, 0, ui.dp(24), 0);
        }
        tile.addView(nameTv);
        tile.addView(ui.spaceV(6));

        String priceText = OrderMath.formatVnd(item.basePrice) + " / " + item.unitName;
        tile.addView(ui.text(priceText, 13, true, PosUi.PRIMARY));

        if (item.hasExtraPrice) {
            tile.addView(ui.spaceV(4));
            TextView hint = ui.text("Có phụ thu", 11, true, PosUi.WARNING);
            tile.addView(hint);
        } else if (!item.options.isEmpty()) {
            tile.addView(ui.spaceV(4));
            TextView hint = ui.muted(item.options.size() + " cách chế biến", 11);
            tile.addView(hint);
        }

        frame.addView(tile, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        if (inCartQty > 0) {
            TextView badge = ui.text(Integer.toString(inCartQty), 12, true, Color.WHITE);
            badge.setGravity(Gravity.CENTER);
            badge.setMinWidth(ui.dp(24));
            badge.setMinHeight(ui.dp(24));
            badge.setPadding(ui.dp(6), ui.dp(2), ui.dp(6), ui.dp(2));
            badge.setBackground(ui.shape(PosUi.PRIMARY, 999, Color.WHITE, 1.5f));
            FrameLayout.LayoutParams bLp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                    Gravity.TOP | Gravity.END);
            bLp.setMargins(0, ui.dp(6), ui.dp(6), 0);
            frame.addView(badge, bLp);
        }
        return frame;
    }

    private void showOptionPickerDialog(PosMiniModels.MenuItem item, LinearLayout gridContainer) {
        dismissCurrentDialog();
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(20));

        LinearLayout header = ui.row();
        LinearLayout titleBox = ui.column();
        titleBox.addView(ui.text(item.name, 18, true, PosUi.INK));
        titleBox.addView(ui.muted("Giá gốc: " + OrderMath.formatVnd(item.basePrice) + " / " + item.unitName, 13));
        header.addView(titleBox, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView closeX = ui.iconButton("×", "Đóng", PosUi.MUTED, PosUi.SELECTED);
        header.addView(closeX, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));
        body.addView(header);
        body.addView(ui.spaceV(14));

        body.addView(ui.text("Chọn cách chế biến", 14, true, PosUi.SECONDARY));
        body.addView(ui.spaceV(8));

        final int[] selectedIndex = {0};
        final int[] qty = {1};
        LinearLayout optionsWrap = ui.column();
        body.addView(optionsWrap);

        body.addView(ui.spaceV(14));
        body.addView(ui.text("Ghi chú bếp (tùy chọn)", 13, true, PosUi.SECONDARY));
        body.addView(ui.spaceV(6));
        EditText noteInput = ui.input("VD: Ít cay, không hành...");
        noteInput.setSingleLine(true);
        body.addView(noteInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        body.addView(ui.spaceV(16));

        // Qty stepper
        LinearLayout qtyRow = ui.row();
        qtyRow.addView(ui.text("Số lượng", 15, true, PosUi.INK), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button minusBtn = ui.button("−", PosUi.BTN_OUTLINE);
        minusBtn.setTextSize(18);
        TextView qtyTv = ui.text("1", 18, true, PosUi.INK);
        qtyTv.setGravity(Gravity.CENTER);
        qtyTv.setMinWidth(ui.dp(48));
        Button plusBtn = ui.button("+", PosUi.BTN_OUTLINE);
        plusBtn.setTextSize(18);
        qtyRow.addView(minusBtn, new LinearLayout.LayoutParams(ui.dp(48), ui.dp(46)));
        qtyRow.addView(qtyTv, new LinearLayout.LayoutParams(ui.dp(48), ui.dp(46)));
        qtyRow.addView(plusBtn, new LinearLayout.LayoutParams(ui.dp(48), ui.dp(46)));
        body.addView(qtyRow);
        body.addView(ui.spaceV(16));

        Button confirmBtn = ui.button("", PosUi.BTN_PRIMARY);
        confirmBtn.setMinHeight(ui.dp(50));
        body.addView(confirmBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        final Runnable[] refreshOptionUi = new Runnable[1];
        refreshOptionUi[0] = () -> {
            optionsWrap.removeAllViews();
            for (int i = 0; i < item.options.size(); i++) {
                final int idx = i;
                PosMiniModels.MenuOption opt = item.options.get(i);
                boolean active = (i == selectedIndex[0]);
                LinearLayout optRow = ui.row();
                optRow.setPadding(ui.dp(14), ui.dp(12), ui.dp(14), ui.dp(12));
                optRow.setMinimumHeight(ui.dp(48));
                optRow.setBackground(ui.rippleCard(
                        active ? PosUi.SELECTED : PosUi.PANEL,
                        PosUi.SELECTED,
                        12,
                        active ? PosUi.PRIMARY : PosUi.LINE,
                        active ? 1.5f : 1f));
                optRow.setOnClickListener(v -> {
                    selectedIndex[0] = idx;
                    refreshOptionUi[0].run();
                });

                TextView optName = ui.text(opt.name, 15, active, active ? PosUi.PRIMARY : PosUi.INK);
                optRow.addView(optName, new LinearLayout.LayoutParams(
                        0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                String extraTag = opt.extraPrice > 0
                        ? OrderMath.formatShortPlus(opt.extraPrice)
                        : OrderMath.formatVnd(opt.salePrice);
                TextView tagTv = ui.pill(
                        extraTag,
                        opt.extraPrice > 0 ? PosUi.WARNING : (active ? PosUi.PRIMARY : PosUi.MUTED),
                        opt.extraPrice > 0 ? PosUi.WARNING_BG : PosUi.SURFACE,
                        opt.extraPrice > 0 ? PosUi.WARNING_DOT : PosUi.LINE);
                optRow.addView(tagTv);

                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                lp.bottomMargin = ui.dp(8);
                optionsWrap.addView(optRow, lp);
            }
            PosMiniModels.MenuOption chosen = item.options.get(selectedIndex[0]);
            long total = OrderMath.lineTotal(chosen.salePrice, 0L, qty[0]);
            qtyTv.setText(Integer.toString(qty[0]));
            minusBtn.setEnabled(qty[0] > 1);
            confirmBtn.setText("Thêm vào đơn · " + OrderMath.formatVnd(total));
        };

        minusBtn.setOnClickListener(v -> {
            if (qty[0] > 1) {
                qty[0]--;
                refreshOptionUi[0].run();
            }
        });
        plusBtn.setOnClickListener(v -> {
            qty[0]++;
            refreshOptionUi[0].run();
        });

        Dialog dialog = ui.createRoundedDialog(ui.scroll(body), true);
        closeX.setOnClickListener(v -> dialog.dismiss());
        confirmBtn.setOnClickListener(v -> {
            PosMiniModels.MenuOption chosen = item.options.get(selectedIndex[0]);
            addOrIncrementCartLine(
                    item.id,
                    chosen.id,
                    item.name,
                    chosen.name,
                    item.unitName,
                    qty[0],
                    chosen.salePrice,
                    noteInput.getText().toString());
            dialog.dismiss();
            if (gridContainer != null) populateMenuGrid(gridContainer);
            updateCartBar();
            toast("Đã thêm " + qty[0] + " " + item.name);
        });
        refreshOptionUi[0].run();
        currentDialog = dialog;
        dialog.show();
    }

    private void addOrIncrementCartLine(
            int menuItemId,
            Integer optionId,
            String itemName,
            String optionName,
            String unitName,
            int addQty,
            long unitPrice,
            String note) {
        String cleanNote = (note == null || note.trim().isEmpty()) ? null : note.trim();
        PosMiniModels.OrderLine candidate = new PosMiniModels.OrderLine(
                menuItemId, optionId, itemName, optionName, unitName, addQty, unitPrice, cleanNote);
        String key = candidate.cartKey();
        for (PosMiniModels.OrderLine existing : cart) {
            if (existing.cartKey().equals(key)) {
                existing.quantity += addQty;
                resetOrderAttemptSyncIds();
                return;
            }
        }
        cart.add(candidate);
        resetOrderAttemptSyncIds();
    }

    private void resetOrderAttemptSyncIds() {
        pendingSaveSyncId = null;
        pendingPaySyncId = null;
    }

    // -------------------------------------------------------------------------
    // Tab 3: Đơn hôm nay (Orders)
    // -------------------------------------------------------------------------

    private void renderOrdersTab() {
        contentContainer.removeAllViews();
        LinearLayout wrapper = ui.column();

        if (!lastError.isEmpty()) {
            wrapper.addView(buildErrorBanner());
        }

        // Filter chips: Đang mở | Đã thanh toán
        LinearLayout filterRow = ui.row();
        filterRow.setBackgroundColor(PosUi.PANEL);
        filterRow.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));

        int openCount = bootstrap == null ? 0 : bootstrap.openOrders.size();
        int paidCount = bootstrap == null ? 0 : bootstrap.paidOrders.size();

        TextView openChip = ui.chip("Đang mở (" + openCount + ")", ordersFilter == ORDERS_FILTER_OPEN);
        openChip.setOnClickListener(v -> {
            ordersFilter = ORDERS_FILTER_OPEN;
            renderOrdersTab();
        });
        filterRow.addView(openChip);
        filterRow.addView(ui.spaceH(8));

        TextView paidChip = ui.chip("Đã thanh toán (" + paidCount + ")", ordersFilter == ORDERS_FILTER_PAID);
        paidChip.setOnClickListener(v -> {
            ordersFilter = ORDERS_FILTER_PAID;
            renderOrdersTab();
        });
        filterRow.addView(paidChip);

        wrapper.addView(filterRow);
        wrapper.addView(ui.divider());

        LinearLayout listBody = ui.column();
        listBody.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(24));

        List<PosMiniModels.OrderSummary> source = bootstrap == null
                ? new ArrayList<PosMiniModels.OrderSummary>()
                : (ordersFilter == ORDERS_FILTER_OPEN ? bootstrap.openOrders : bootstrap.paidOrders);

        if (source.isEmpty()) {
            LinearLayout empty = ui.card(PosUi.PANEL, 14, PosUi.LINE, 1);
            empty.setPadding(ui.dp(18), ui.dp(24), ui.dp(18), ui.dp(24));
            empty.addView(ui.text(
                    ordersFilter == ORDERS_FILTER_OPEN
                            ? "Không có đơn nào đang mở"
                            : "Chưa có đơn đã thanh toán hôm nay",
                    15, true, PosUi.INK));
            empty.addView(ui.spaceV(6));
            empty.addView(ui.muted("Bấm ↻ ở góc trên để cập nhật danh sách mới nhất.", 13));
            listBody.addView(empty);
        } else {
            for (PosMiniModels.OrderSummary order : source) {
                listBody.addView(buildOrderCard(order));
            }
        }

        wrapper.addView(ui.scroll(listBody), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        contentContainer.addView(wrapper, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private View buildOrderCard(PosMiniModels.OrderSummary order) {
        boolean isOpen = !order.isPaid();
        LinearLayout card = ui.column();
        card.setPadding(ui.dp(14), ui.dp(14), ui.dp(14), ui.dp(14));
        card.setBackground(ui.rippleCard(
                PosUi.PANEL, PosUi.SELECTED, 14,
                isOpen ? PosUi.WARNING_DOT : PosUi.LINE,
                isOpen ? 1.2f : 1f));
        card.setOnClickListener(v -> {
            if (isOpen) {
                loadOrderIntoCart(order);
                updateCartBar();
                showCartDialog();
            } else {
                showReadOnlyOrderDialog(order);
            }
        });

        LinearLayout top = ui.row();
        String code = order.orderCode.isEmpty() ? "Đơn chưa mã" : order.orderCode;
        top.addView(ui.text(code, 15, true, PosUi.INK), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        String statusLabel = isOpen ? "Đang mở" : (order.isDebt() ? "Ghi nợ" : "Đã thanh toán");
        TextView statusPill = ui.pill(
                statusLabel,
                isOpen ? PosUi.WARNING : (order.isDebt() ? PosUi.DANGER : PosUi.SUCCESS),
                isOpen ? PosUi.WARNING_BG : (order.isDebt() ? PosUi.DANGER_BG : PosUi.SUCCESS_BG),
                isOpen ? PosUi.WARNING_DOT : (order.isDebt() ? PosUi.DANGER_LINE : PosUi.SUCCESS_LINE));
        top.addView(statusPill);
        card.addView(top);
        card.addView(ui.spaceV(6));

        LinearLayout mid = ui.row();
        String tableLabel = order.isTakeaway()
                ? "Mang về"
                : (order.tableName != null ? order.tableName : bootstrap.findTableName(order.tableId));
        String timeStr = OrderMath.formatTimeShort(isOpen ? order.orderTime : (order.paidAt != null ? order.paidAt : order.orderTime));
        String subtitle = tableLabel + (timeStr.isEmpty() ? "" : " · " + timeStr)
                + " · " + order.totalQty() + " món";
        mid.addView(ui.muted(subtitle, 13), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        mid.addView(ui.text(OrderMath.formatVnd(order.totalAmount), 16, true, PosUi.PRIMARY));
        card.addView(mid);

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ui.dp(10);
        card.setLayoutParams(lp);
        return card;
    }

    // -------------------------------------------------------------------------
    // Cart & Order Detail Dialog (NO print buttons)
    // -------------------------------------------------------------------------

    private void showCartDialog() {
        dismissCurrentDialog();
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(16), ui.dp(16), ui.dp(16), ui.dp(18));

        // Header
        LinearLayout header = ui.row();
        LinearLayout hLeft = ui.column();
        hLeft.addView(ui.text(activeOrderTitle(), 19, true, PosUi.INK));
        LinearLayout badgeRow = ui.row();
        badgeRow.addView(ui.pill(
                "TAKEAWAY".equals(activeOrderType) ? "Mang về" : "Tại quán",
                PosUi.PRIMARY, PosUi.SELECTED, PosUi.TILE_LINE));
        if (editingOrderCode != null && !editingOrderCode.isEmpty()) {
            badgeRow.addView(ui.spaceH(8));
            badgeRow.addView(ui.muted(editingOrderCode, 12));
        }
        hLeft.addView(ui.spaceV(4));
        hLeft.addView(badgeRow);
        header.addView(hLeft, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView closeX = ui.iconButton("×", "Đóng", PosUi.MUTED, PosUi.SELECTED);
        header.addView(closeX, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));
        body.addView(header);
        body.addView(ui.spaceV(12));
        body.addView(ui.divider());

        // Scrollable line items
        LinearLayout linesWrap = ui.column();
        linesWrap.setPadding(0, ui.dp(8), 0, ui.dp(8));
        ScrollView linesScroll = ui.scroll(linesWrap);
        int maxListHeight = Math.round(getResources().getDisplayMetrics().heightPixels * 0.40f);
        body.addView(linesScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, maxListHeight));

        body.addView(ui.divider());
        body.addView(ui.spaceV(10));

        // Order note
        EditText orderNoteInput = ui.input("Ghi chú đơn hàng (tùy chọn)...");
        orderNoteInput.setText(activeOrderNote);
        orderNoteInput.setSingleLine(true);
        orderNoteInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                activeOrderNote = s.toString();
                resetOrderAttemptSyncIds();
            }
        });
        body.addView(orderNoteInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        body.addView(ui.spaceV(12));

        // Summary
        LinearLayout sumRow = ui.row();
        TextView sumLabel = ui.text("", 14, true, PosUi.SECONDARY);
        TextView sumValue = ui.text("", 21, true, PosUi.PRIMARY);
        sumRow.addView(sumLabel, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        sumRow.addView(sumValue);
        body.addView(sumRow);
        body.addView(ui.spaceV(14));

        // Action row: Lưu đơn (outline) | Thanh toán (solid)
        LinearLayout actions = ui.row();
        Button saveBtn = ui.button("Lưu đơn", PosUi.BTN_OUTLINE);
        saveBtn.setMinHeight(ui.dp(50));
        Button payBtn = ui.button("Thanh toán", PosUi.BTN_PRIMARY);
        payBtn.setMinHeight(ui.dp(50));
        actions.addView(saveBtn, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        actions.addView(ui.spaceH(10));
        actions.addView(payBtn, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.25f));
        body.addView(actions);

        // Subtle void action for existing OPEN orders
        Button voidBtn = null;
        if (editingOrderId != null || (editingOrderCode != null && !editingOrderCode.isEmpty())) {
            body.addView(ui.spaceV(8));
            voidBtn = ui.button("Hủy đơn", PosUi.BTN_DANGER_QUIET);
            voidBtn.setTextSize(14);
            body.addView(voidBtn, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }

        Dialog dialog = ui.createRoundedDialog(body, true);
        closeX.setOnClickListener(v -> dialog.dismiss());

        final Runnable[] refreshCartUi = new Runnable[1];
        refreshCartUi[0] = () -> {
            linesWrap.removeAllViews();
            if (cart.isEmpty()) {
                LinearLayout empty = ui.column();
                empty.setPadding(ui.dp(8), ui.dp(28), ui.dp(8), ui.dp(28));
                empty.setGravity(Gravity.CENTER_HORIZONTAL);
                empty.addView(ui.muted("Giỏ hàng trống. Quay lại tab Gọi món để thêm món.", 14));
                linesWrap.addView(empty);
            } else {
                for (int i = 0; i < cart.size(); i++) {
                    final int idx = i;
                    PosMiniModels.OrderLine line = cart.get(i);
                    LinearLayout row = ui.row();
                    row.setPadding(0, ui.dp(8), 0, ui.dp(8));

                    LinearLayout info = ui.column();
                    info.addView(ui.text(line.itemName, 15, true, PosUi.INK));
                    if (line.optionName != null) {
                        info.addView(ui.text(line.optionName, 12, false, PosUi.PRIMARY));
                    }
                    if (line.note != null) {
                        info.addView(ui.muted("Ghi chú: " + line.note, 12));
                    }
                    info.addView(ui.text(OrderMath.formatVnd(line.lineTotal()), 14, true, PosUi.SECONDARY));
                    row.addView(info, new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                    Button minus = ui.button("−", PosUi.BTN_OUTLINE);
                    minus.setPadding(0, 0, 0, 0);
                    minus.setTextSize(17);
                    minus.setOnClickListener(v -> {
                        if (line.quantity <= 1) {
                            cart.remove(idx);
                        } else {
                            line.quantity--;
                        }
                        resetOrderAttemptSyncIds();
                        refreshCartUi[0].run();
                        renderCurrentState();
                    });
                    TextView qtyTv = ui.text(Integer.toString(line.quantity), 15, true, PosUi.INK);
                    qtyTv.setGravity(Gravity.CENTER);
                    Button plus = ui.button("+", PosUi.BTN_OUTLINE);
                    plus.setPadding(0, 0, 0, 0);
                    plus.setTextSize(17);
                    plus.setOnClickListener(v -> {
                        line.quantity++;
                        resetOrderAttemptSyncIds();
                        refreshCartUi[0].run();
                        renderCurrentState();
                    });
                    row.addView(minus, new LinearLayout.LayoutParams(ui.dp(42), ui.dp(42)));
                    row.addView(qtyTv, new LinearLayout.LayoutParams(ui.dp(34), ui.dp(42)));
                    row.addView(plus, new LinearLayout.LayoutParams(ui.dp(42), ui.dp(42)));

                    linesWrap.addView(row);
                    if (i < cart.size() - 1) linesWrap.addView(ui.divider());
                }
            }
            int totalQty = cartTotalQty();
            long subtotal = cartSubtotal();
            sumLabel.setText("Tổng tạm tính (" + totalQty + " món)");
            sumValue.setText(OrderMath.formatVnd(subtotal));
            saveBtn.setEnabled(!cart.isEmpty() && !orderActionInFlight);
            payBtn.setEnabled(!cart.isEmpty() && !orderActionInFlight);
        };

        saveBtn.setOnClickListener(v -> submitSaveOrder(dialog, saveBtn, payBtn));
        payBtn.setOnClickListener(v -> {
            if (cart.isEmpty()) return;
            dialog.dismiss();
            showPaymentDialog();
        });
        if (voidBtn != null) {
            voidBtn.setOnClickListener(v -> confirmVoidOrder(dialog));
        }

        refreshCartUi[0].run();
        currentDialog = dialog;
        dialog.show();
    }

    private void showReadOnlyOrderDialog(PosMiniModels.OrderSummary order) {
        dismissCurrentDialog();
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(20));

        LinearLayout header = ui.row();
        LinearLayout hLeft = ui.column();
        hLeft.addView(ui.text(order.orderCode.isEmpty() ? "Chi tiết đơn" : order.orderCode, 18, true, PosUi.INK));
        String tableLabel = order.isTakeaway()
                ? "Mang về"
                : (order.tableName != null ? order.tableName : bootstrap.findTableName(order.tableId));
        hLeft.addView(ui.muted(tableLabel + " · " + OrderMath.formatTimeShort(order.paidAt != null ? order.paidAt : order.orderTime), 13));
        header.addView(hLeft, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        header.addView(ui.pill(
                order.isDebt() ? "Ghi nợ" : "Đã thanh toán",
                order.isDebt() ? PosUi.DANGER : PosUi.SUCCESS,
                order.isDebt() ? PosUi.DANGER_BG : PosUi.SUCCESS_BG,
                order.isDebt() ? PosUi.DANGER_LINE : PosUi.SUCCESS_LINE));
        body.addView(header);
        body.addView(ui.spaceV(12));
        body.addView(ui.divider());

        for (PosMiniModels.OrderLine line : order.items) {
            LinearLayout row = ui.row();
            row.setPadding(0, ui.dp(8), 0, ui.dp(8));
            LinearLayout left = ui.column();
            left.addView(ui.text(line.quantity + "× " + line.itemName, 14, true, PosUi.INK));
            if (line.optionName != null) left.addView(ui.muted(line.optionName, 12));
            if (line.note != null) left.addView(ui.muted("Ghi chú: " + line.note, 12));
            row.addView(left, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            row.addView(ui.text(OrderMath.formatVnd(line.lineTotal()), 14, true, PosUi.SECONDARY));
            body.addView(row);
        }

        body.addView(ui.divider());
        body.addView(ui.spaceV(10));
        addSummaryRow(body, "Tạm tính", OrderMath.formatVnd(order.subtotalAmount), PosUi.SECONDARY, false);
        if (order.discountAmount > 0) {
            addSummaryRow(body, "Giảm giá", "-" + OrderMath.formatVnd(order.discountAmount), PosUi.WARNING, false);
        }
        addSummaryRow(body, "Tổng cộng", OrderMath.formatVnd(order.totalAmount), PosUi.PRIMARY, true);

        if (order.actualReceivedAmount != null) {
            addSummaryRow(body, "Thực thu", OrderMath.formatVnd(order.actualReceivedAmount), PosUi.SUCCESS, false);
        }
        if (order.fundAccountId != null && bootstrap != null) {
            String accName = bootstrap.findFundAccountName(order.fundAccountId);
            if (accName != null) {
                addSummaryRow(body, "Tài khoản nhận", accName, PosUi.MUTED, false);
            }
        }
        if (order.note != null) {
            body.addView(ui.spaceV(6));
            body.addView(ui.muted("Ghi chú: " + order.note, 13));
        }
        body.addView(ui.spaceV(14));

        Button closeBtn = ui.button("Đóng", PosUi.BTN_OUTLINE);
        Dialog dialog = ui.createRoundedDialog(ui.scroll(body), false);
        closeBtn.setOnClickListener(v -> dialog.dismiss());
        body.addView(closeBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        currentDialog = dialog;
        dialog.show();
    }

    private void addSummaryRow(LinearLayout parent, String label, String value, int valueColor, boolean large) {
        LinearLayout row = ui.row();
        row.setPadding(0, ui.dp(3), 0, ui.dp(3));
        row.addView(ui.text(label, large ? 16 : 14, large, large ? PosUi.INK : PosUi.MUTED),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(ui.text(value, large ? 20 : 14, true, valueColor));
        parent.addView(row);
    }

    // -------------------------------------------------------------------------
    // Payment Dialog (NO print buttons)
    // -------------------------------------------------------------------------

    private void showPaymentDialog() {
        dismissCurrentDialog();
        long subtotal = cartSubtotal();

        LinearLayout body = ui.column();
        body.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(20));

        LinearLayout header = ui.row();
        LinearLayout hLeft = ui.column();
        hLeft.addView(ui.text("Thanh toán", 20, true, PosUi.INK));
        hLeft.addView(ui.muted(activeOrderHeaderSubtitle() + " · " + cartTotalQty() + " món", 13));
        header.addView(hLeft, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView closeX = ui.iconButton("×", "Đóng", PosUi.MUTED, PosUi.SELECTED);
        header.addView(closeX, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));
        body.addView(header);
        body.addView(ui.spaceV(14));

        // Summary box
        LinearLayout summaryCard = ui.card(PosUi.SURFACE, 12, PosUi.LINE, 1);
        summaryCard.setPadding(ui.dp(14), ui.dp(12), ui.dp(14), ui.dp(12));
        addSummaryRow(summaryCard, "Tổng tiền hàng", OrderMath.formatVnd(subtotal), PosUi.INK, false);
        summaryCard.addView(ui.spaceV(8));

        // Discount input
        LinearLayout discRow = ui.row();
        discRow.addView(ui.text("Giảm giá (đ)", 14, false, PosUi.MUTED), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        EditText discountInput = ui.input("0");
        discountInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        discountInput.setGravity(Gravity.END);
        discountInput.setSingleLine(true);
        discRow.addView(discountInput, new LinearLayout.LayoutParams(ui.dp(150), ViewGroup.LayoutParams.WRAP_CONTENT));
        summaryCard.addView(discRow);

        summaryCard.addView(ui.spaceV(10));
        summaryCard.addView(ui.divider());
        summaryCard.addView(ui.spaceV(8));

        LinearLayout netRow = ui.row();
        netRow.addView(ui.text("Khách cần trả", 16, true, PosUi.INK), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView netValueTv = ui.text(OrderMath.formatVnd(subtotal), 22, true, PosUi.PRIMARY);
        netRow.addView(netValueTv);
        summaryCard.addView(netRow);
        body.addView(summaryCard);
        body.addView(ui.spaceV(14));

        // Settlement selector chips: active fund accounts + Ghi nợ
        body.addView(ui.text("Hình thức thanh toán", 14, true, PosUi.SECONDARY));
        body.addView(ui.spaceV(8));

        List<PosMiniModels.FundAccount> accounts = bootstrap == null
                ? new ArrayList<PosMiniModels.FundAccount>()
                : bootstrap.fundAccounts;
        PosMiniModels.FundAccount defaultAcc = bootstrap == null ? null : bootstrap.defaultFundAccount();
        final boolean[] isDebt = {defaultAcc == null};
        final Integer[] selectedFundId = {defaultAcc == null ? null : defaultAcc.id};
        final boolean[] manualReceivedEdited = {false};
        final boolean[] updatingText = {false};

        HorizontalScrollView fundScroll = new HorizontalScrollView(this);
        fundScroll.setHorizontalScrollBarEnabled(false);
        LinearLayout fundRow = ui.row();
        fundScroll.addView(fundRow);
        body.addView(fundScroll);
        body.addView(ui.spaceV(14));

        // Received amount section (hidden when Ghi nợ)
        LinearLayout receivedSection = ui.column();
        receivedSection.addView(ui.text("Thực thu (đ)", 14, true, PosUi.SECONDARY));
        receivedSection.addView(ui.spaceV(6));
        EditText receivedInput = ui.input("0");
        receivedInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        receivedInput.setText(Long.toString(subtotal));
        receivedInput.setSingleLine(true);
        receivedSection.addView(receivedInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        receivedSection.addView(ui.spaceV(6));
        TextView diffHintTv = ui.text("", 13, true, PosUi.SUCCESS);
        receivedSection.addView(diffHintTv);
        body.addView(receivedSection);
        body.addView(ui.spaceV(16));

        Button confirmPayBtn = ui.button("Xác nhận thanh toán", PosUi.BTN_PRIMARY);
        confirmPayBtn.setMinHeight(ui.dp(52));
        body.addView(confirmPayBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        final Runnable[] refreshPayUi = new Runnable[1];
        refreshPayUi[0] = () -> {
            long rawDisc = OrderMath.parseMoneyInput(discountInput.getText().toString());
            long disc = OrderMath.clampDiscount(subtotal, rawDisc);
            long net = OrderMath.netTotal(subtotal, disc);
            netValueTv.setText(OrderMath.formatVnd(net));

            // Rebuild settlement chips
            fundRow.removeAllViews();
            for (int i = 0; i < accounts.size(); i++) {
                final PosMiniModels.FundAccount acc = accounts.get(i);
                boolean active = !isDebt[0] && selectedFundId[0] != null && selectedFundId[0] == acc.id;
                TextView chip = ui.chip(acc.name, active);
                chip.setOnClickListener(v -> {
                    isDebt[0] = false;
                    selectedFundId[0] = acc.id;
                    refreshPayUi[0].run();
                });
                LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                cp.rightMargin = ui.dp(8);
                fundRow.addView(chip, cp);
            }
            TextView debtChip = ui.chip("Ghi nợ", isDebt[0]);
            debtChip.setOnClickListener(v -> {
                isDebt[0] = true;
                selectedFundId[0] = null;
                refreshPayUi[0].run();
            });
            fundRow.addView(debtChip);

            receivedSection.setVisibility(isDebt[0] ? View.GONE : View.VISIBLE);
            receivedInput.setEnabled(!isDebt[0]);

            if (!isDebt[0]) {
                if (!manualReceivedEdited[0]) {
                    updatingText[0] = true;
                    receivedInput.setText(Long.toString(net));
                    receivedInput.setSelection(receivedInput.getText().length());
                    updatingText[0] = false;
                }
                long actual = OrderMath.parseMoneyInput(receivedInput.getText().toString());
                long diff = OrderMath.receivedDifference(net, actual);
                if (diff > 0) {
                    diffHintTv.setText("Tiền thừa trả khách: " + OrderMath.formatVnd(diff));
                    diffHintTv.setTextColor(PosUi.SUCCESS);
                    diffHintTv.setVisibility(View.VISIBLE);
                } else if (diff < 0) {
                    diffHintTv.setText("Còn thiếu: " + OrderMath.formatVnd(-diff));
                    diffHintTv.setTextColor(PosUi.WARNING);
                    diffHintTv.setVisibility(View.VISIBLE);
                } else {
                    diffHintTv.setText("Thu đủ tiền");
                    diffHintTv.setTextColor(PosUi.SUCCESS);
                    diffHintTv.setVisibility(View.VISIBLE);
                }
            }
        };

        discountInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                refreshPayUi[0].run();
            }
        });

        receivedInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                if (!updatingText[0]) {
                    manualReceivedEdited[0] = true;
                    refreshPayUi[0].run();
                }
            }
        });

        Dialog dialog = ui.createRoundedDialog(ui.scroll(body), true);
        closeX.setOnClickListener(v -> dialog.dismiss());
        confirmPayBtn.setOnClickListener(v -> {
            long disc = OrderMath.clampDiscount(subtotal, OrderMath.parseMoneyInput(discountInput.getText().toString()));
            long net = OrderMath.netTotal(subtotal, disc);
            Long actual = isDebt[0] ? null : OrderMath.parseMoneyInput(receivedInput.getText().toString());
            if (!isDebt[0] && selectedFundId[0] == null) {
                toast("Vui lòng chọn tài khoản nhận tiền hoặc Ghi nợ.");
                return;
            }
            submitPayOrder(dialog, confirmPayBtn, disc, net, isDebt[0] ? "DEBT" : "PAID", selectedFundId[0], actual);
        });

        refreshPayUi[0].run();
        currentDialog = dialog;
        dialog.show();
    }

    // -------------------------------------------------------------------------
    // Network Actions: Bootstrap / Save / Pay / Void
    // -------------------------------------------------------------------------

    private void loadCachedBootstrap() {
        String raw = store.loadBootstrapCache();
        if (raw == null || raw.trim().isEmpty()) return;
        try {
            bootstrap = PosMiniModels.BootstrapData.parse(new JSONObject(raw));
        } catch (Exception ignored) {}
    }

    private void fetchBootstrap(boolean userTriggered) {
        if (!store.isPaired() || bootstrapInFlight) return;
        bootstrapInFlight = true;
        cloudState = CLOUD_LOADING;
        updateCloudBadge();
        final String url = store.getCloudUrl();
        final String token = store.getDeviceToken();

        executor.execute(() -> {
            try {
                PosMiniApiClient client = new PosMiniApiClient(url, token);
                JSONObject json = client.bootstrap();
                PosMiniModels.BootstrapData parsed = PosMiniModels.BootstrapData.parse(json);
                store.saveBootstrapCache(json.toString(), nowDisplay());
                mainHandler.post(() -> {
                    bootstrapInFlight = false;
                    if (destroyed || isFinishing()) return;
                    bootstrap = parsed;
                    cloudState = CLOUD_OK;
                    lastError = "";
                    renderCurrentState();
                    if (userTriggered) toast("Đã đồng bộ dữ liệu Cloud.");
                });
            } catch (Exception err) {
                final String message = friendlyError(err);
                mainHandler.post(() -> {
                    bootstrapInFlight = false;
                    if (destroyed || isFinishing()) return;
                    cloudState = CLOUD_ERROR;
                    lastError = message;
                    renderCurrentState();
                    if (userTriggered) toast(message);
                });
            }
        });
    }

    private JSONObject buildOrderBasePayload(String clientSyncId) throws Exception {
        JSONObject body = new JSONObject();
        body.put("client_sync_id", clientSyncId);
        if (editingOrderId != null) body.put("order_id", editingOrderId);
        if (editingOrderCode != null && !editingOrderCode.isEmpty()) body.put("order_code", editingOrderCode);
        if (editingOrderVersion > 0) body.put("expected_version", editingOrderVersion);
        body.put("order_type", activeOrderType);
        body.put("table_id", activeTableId == null ? JSONObject.NULL : activeTableId);
        String note = activeOrderNote == null ? "" : activeOrderNote.trim();
        body.put("note", note.isEmpty() ? JSONObject.NULL : note);
        JSONArray items = new JSONArray();
        for (PosMiniModels.OrderLine line : cart) {
            items.put(line.toJson());
        }
        body.put("items", items);
        return body;
    }

    private void submitSaveOrder(Dialog dialog, Button saveBtn, Button payBtn) {
        if (orderActionInFlight || cart.isEmpty()) return;
        if (!store.isPaired()) {
            toast("Chưa kết nối Cloud.");
            return;
        }
        if (pendingSaveSyncId == null) {
            pendingSaveSyncId = "pm-save-" + UUID.randomUUID().toString();
        }
        orderActionInFlight = true;
        saveBtn.setEnabled(false);
        payBtn.setEnabled(false);
        saveBtn.setText("Đang lưu...");

        final String url = store.getCloudUrl();
        final String token = store.getDeviceToken();
        final String syncId = pendingSaveSyncId;

        executor.execute(() -> {
            try {
                JSONObject payload = buildOrderBasePayload(syncId);
                PosMiniApiClient client = new PosMiniApiClient(url, token);
                JSONObject reply = client.saveOrder(payload);
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    JSONObject orderObj = reply.optJSONObject("order");
                    JSONObject src = orderObj != null ? orderObj : reply;
                    if (src.has("order_id") && !src.isNull("order_id")) {
                        editingOrderId = src.optLong("order_id");
                    } else if (src.has("id") && !src.isNull("id")) {
                        editingOrderId = src.optLong("id");
                    }
                    String code = src.optString("order_code", "");
                    if (!code.isEmpty()) editingOrderCode = code;
                    if (src.has("version")) editingOrderVersion = src.optInt("version", editingOrderVersion);
                    pendingSaveSyncId = null;
                    dialog.dismiss();
                    toast("✓ Đã lưu đơn lên Cloud" + (code.isEmpty() ? "" : " · " + code));
                    currentTab = TAB_TABLES;
                    renderCurrentState();
                    fetchBootstrap(false);
                });
            } catch (Exception err) {
                final String msg = friendlyError(err);
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    saveBtn.setEnabled(true);
                    payBtn.setEnabled(true);
                    saveBtn.setText("Lưu đơn");
                    lastError = msg;
                    toast(msg);
                });
            }
        });
    }

    private void submitPayOrder(
            Dialog dialog,
            Button confirmBtn,
            long discountAmount,
            long netAmount,
            String settlementStatus,
            Integer fundAccountId,
            Long actualReceived) {
        if (orderActionInFlight || cart.isEmpty()) return;
        if (!store.isPaired()) {
            toast("Chưa kết nối Cloud.");
            return;
        }
        // Reuse the same client_sync_id across retries of the same payment attempt!
        if (pendingPaySyncId == null) {
            pendingPaySyncId = "pm-pay-" + UUID.randomUUID().toString();
        }
        orderActionInFlight = true;
        confirmBtn.setEnabled(false);
        confirmBtn.setText("Đang thanh toán...");

        final String url = store.getCloudUrl();
        final String token = store.getDeviceToken();
        final String syncId = pendingPaySyncId;

        executor.execute(() -> {
            try {
                JSONObject payload = buildOrderBasePayload(syncId);
                payload.put("discount_amount", discountAmount);
                payload.put("total_amount", netAmount);
                payload.put("settlement_status", settlementStatus);
                payload.put("fund_account_id", fundAccountId == null ? JSONObject.NULL : fundAccountId);
                payload.put("actual_received_amount", actualReceived == null ? JSONObject.NULL : actualReceived);
                payload.put("received_difference",
                        actualReceived == null ? 0L : OrderMath.receivedDifference(netAmount, actualReceived));

                PosMiniApiClient client = new PosMiniApiClient(url, token);
                JSONObject reply = client.payOrder(payload);
                JSONObject orderObj = reply.optJSONObject("order");
                String code = (orderObj != null ? orderObj : reply).optString("order_code", "");
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    dialog.dismiss();
                    clearActiveOrder();
                    toast("✓ Đã thanh toán & đồng bộ Cloud" + (code.isEmpty() ? "" : " · " + code));
                    currentTab = TAB_TABLES;
                    renderCurrentState();
                    fetchBootstrap(false);
                });
            } catch (Exception err) {
                final String msg = friendlyError(err);
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    confirmBtn.setEnabled(true);
                    confirmBtn.setText("Xác nhận thanh toán");
                    lastError = msg;
                    toast(msg);
                });
            }
        });
    }

    private void confirmVoidOrder(Dialog parentDialog) {
        EditText reasonInput = ui.input("Lý do hủy đơn (tùy chọn)");
        reasonInput.setSingleLine(true);
        LinearLayout wrap = ui.column();
        wrap.setPadding(ui.dp(18), ui.dp(6), ui.dp(18), 0);
        wrap.addView(ui.muted("Đơn này sẽ được đánh dấu Hủy trên Cloud và giải phóng bàn.", 14));
        wrap.addView(ui.spaceV(10));
        wrap.addView(reasonInput);

        AlertDialog confirm = new AlertDialog.Builder(this, R.style.Theme_Oc11PosMini_Dialog)
                .setTitle("Hủy đơn " + (editingOrderCode == null ? "" : editingOrderCode) + "?")
                .setView(wrap)
                .setNegativeButton("Quay lại", null)
                .setPositiveButton("Xác nhận hủy", (d, which) ->
                        submitVoidOrder(parentDialog, reasonInput.getText().toString().trim()))
                .show();
        ui.styleAlertDialog(confirm, true);
    }

    private void submitVoidOrder(Dialog parentDialog, String reason) {
        if (orderActionInFlight) return;
        orderActionInFlight = true;
        final String url = store.getCloudUrl();
        final String token = store.getDeviceToken();
        final Long orderId = editingOrderId;
        final String orderCode = editingOrderCode;
        final int version = editingOrderVersion;

        executor.execute(() -> {
            try {
                JSONObject payload = new JSONObject();
                payload.put("client_sync_id", "pm-void-" + UUID.randomUUID().toString());
                if (orderId != null) payload.put("order_id", orderId);
                if (orderCode != null && !orderCode.isEmpty()) payload.put("order_code", orderCode);
                if (version > 0) payload.put("expected_version", version);
                payload.put("void_reason", reason.isEmpty() ? "Hủy từ POS Mini" : reason);

                PosMiniApiClient client = new PosMiniApiClient(url, token);
                client.voidOrder(payload);
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    if (parentDialog != null && parentDialog.isShowing()) parentDialog.dismiss();
                    clearActiveOrder();
                    toast("✓ Đã hủy đơn trên Cloud.");
                    currentTab = TAB_TABLES;
                    renderCurrentState();
                    fetchBootstrap(false);
                });
            } catch (Exception err) {
                final String msg = friendlyError(err);
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    toast(msg);
                });
            }
        });
    }

    private void clearActiveOrder() {
        activeTableId = null;
        activeOrderType = "DINE_IN";
        editingOrderId = null;
        editingOrderCode = null;
        editingOrderVersion = 0;
        activeOrderNote = "";
        pendingSaveSyncId = null;
        pendingPaySyncId = null;
        cart.clear();
    }

    private View buildErrorBanner() {
        LinearLayout banner = ui.row();
        banner.setBackgroundColor(PosUi.DANGER_BG);
        banner.setPadding(ui.dp(14), ui.dp(8), ui.dp(8), ui.dp(8));
        banner.addView(ui.text(lastError, 12, true, PosUi.DANGER), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button retry = ui.button("Thử lại", PosUi.BTN_DANGER_QUIET);
        retry.setTextSize(12);
        retry.setPadding(ui.dp(10), ui.dp(4), ui.dp(10), ui.dp(4));
        retry.setMinHeight(ui.dp(36));
        retry.setMinimumHeight(ui.dp(36));
        retry.setOnClickListener(v -> fetchBootstrap(true));
        banner.addView(retry, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return banner;
    }

    // -------------------------------------------------------------------------
    // Settings Dialog
    // -------------------------------------------------------------------------

    private void showSettingsDialog() {
        dismissCurrentDialog();
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(20));

        LinearLayout header = ui.row();
        header.addView(ui.text("Cài đặt kết nối", 19, true, PosUi.INK), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView closeX = ui.iconButton("×", "Đóng", PosUi.MUTED, PosUi.SELECTED);
        header.addView(closeX, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));
        body.addView(header);
        body.addView(ui.spaceV(10));

        LinearLayout info = ui.card(PosUi.SURFACE, 12, PosUi.LINE, 1);
        info.setPadding(ui.dp(14), ui.dp(12), ui.dp(14), ui.dp(12));
        info.addView(ui.text(store.isPaired() ? "Đã ghép nối Cloud" : "Chưa ghép nối", 15, true,
                store.isPaired() ? PosUi.SUCCESS : PosUi.WARNING));
        info.addView(ui.spaceV(6));
        info.addView(ui.muted("Cửa hàng: " + store.getStoreName()
                + (store.getStoreId().isEmpty() ? "" : " (" + store.getStoreId() + ")"), 13));
        info.addView(ui.muted("URL: " + store.getCloudUrl(), 12));
        info.addView(ui.muted("Token: " + store.maskedToken(), 12));
        if (!store.getCacheUpdatedAt().isEmpty()) {
            info.addView(ui.muted("Đồng bộ gần nhất: " + store.getCacheUpdatedAt(), 12));
        }
        body.addView(info);
        body.addView(ui.spaceV(14));

        Dialog dialog = ui.createRoundedDialog(ui.scroll(body), false);
        closeX.setOnClickListener(v -> dialog.dismiss());

        Button scanBtn = ui.button(store.isPaired() ? "Quét mã QR ghép lại" : "Quét mã QR kết nối", PosUi.BTN_PRIMARY);
        scanBtn.setOnClickListener(v -> {
            dialog.dismiss();
            startQrScan();
        });
        body.addView(scanBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        body.addView(ui.spaceV(8));

        if (store.isPaired()) {
            Button syncNow = ui.button("Đồng bộ lại ngay", PosUi.BTN_OUTLINE);
            syncNow.setOnClickListener(v -> {
                dialog.dismiss();
                fetchBootstrap(true);
            });
            body.addView(syncNow, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            body.addView(ui.spaceV(8));
        }

        Button manualBtn = ui.button("Nhập URL & Token thủ công", PosUi.BTN_OUTLINE);
        manualBtn.setOnClickListener(v -> {
            dialog.dismiss();
            showManualPairDialog();
        });
        body.addView(manualBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        if (store.isPaired()) {
            body.addView(ui.spaceV(10));
            Button unpairBtn = ui.button("Ngắt kết nối", PosUi.BTN_DANGER);
            unpairBtn.setOnClickListener(v -> {
                dialog.dismiss();
                ui.showConfirm(
                        "Ngắt kết nối thiết bị?",
                        "Xóa thông tin kết nối Cloud và bộ nhớ đệm trên điện thoại này?",
                        "Ngắt kết nối",
                        true,
                        () -> {
                            store.clearCredentials();
                            bootstrap = null;
                            clearActiveOrder();
                            cloudState = CLOUD_UNPAIRED;
                            lastError = "";
                            renderCurrentState();
                        });
            });
            body.addView(unpairBtn, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }

        currentDialog = dialog;
        dialog.show();
    }

    private void showManualPairDialog() {
        dismissCurrentDialog();
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(20));

        LinearLayout header = ui.row();
        header.addView(ui.text("Nhập thông tin Cloud", 18, true, PosUi.INK), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView closeX = ui.iconButton("×", "Đóng", PosUi.MUTED, PosUi.SELECTED);
        header.addView(closeX, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));
        body.addView(header);
        body.addView(ui.spaceV(12));

        Dialog dialog = ui.createRoundedDialog(ui.scroll(body), false);
        closeX.setOnClickListener(v -> dialog.dismiss());
        buildManualCredentialForm(body, dialog);
        currentDialog = dialog;
        dialog.show();
    }

    // -------------------------------------------------------------------------
    // ZXing QR Scan & Pairing Poll
    // -------------------------------------------------------------------------

    private void startQrScan() {
        if (pairingInFlight) {
            toast("Đang chờ duyệt mã QR hiện tại.");
            return;
        }
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_REQUEST);
            return;
        }
        openScanner();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != CAMERA_REQUEST) return;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            openScanner();
            return;
        }
        ui.showConfirm(
                "Cần quyền máy ảnh",
                "Vui lòng cấp quyền máy ảnh trong Cài đặt ứng dụng để quét mã QR ghép nối.",
                "Mở cài đặt",
                false,
                () -> {
                    Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", getPackageName(), null));
                    startActivity(intent);
                });
    }

    @SuppressWarnings("deprecation")
    private void openScanner() {
        Intent intent = new Intent(this, CaptureActivity.class)
                .setAction(Intents.Scan.ACTION)
                .putExtra(Intents.Scan.FORMATS, "QR_CODE")
                .putExtra(Intents.Scan.PROMPT_MESSAGE, "Quét mã QR Cloud trên PC hoặc Manager Online")
                .putExtra(Intents.Scan.BEEP_ENABLED, false)
                .putExtra(Intents.Scan.ORIENTATION_LOCKED, true);
        startActivityForResult(intent, QR_REQUEST);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != QR_REQUEST || resultCode != RESULT_OK || data == null) return;
        String raw = data.getStringExtra(Intents.Scan.RESULT);
        if (raw == null) return;
        try {
            PosMiniModels.PairQrPayload qr = PosMiniModels.PairQrPayload.parse(raw);
            beginCloudPairing(qr);
        } catch (Exception err) {
            toast(friendlyError(err));
        }
    }

    private void beginCloudPairing(PosMiniModels.PairQrPayload qr) {
        pairingCancelled = false;
        pairingInFlight = true;
        final String model = Build.MODEL == null ? "Android POS Mini" : Build.MODEL;
        final String token = qr.pc.equals(store.getStoreId()) && store.getDeviceToken().length() >= 32
                ? store.getDeviceToken()
                : PosMiniApiClient.randomHex(32);

        String shortCode = "--------";
        try {
            shortCode = PosMiniModels.sha256Hex(token).substring(0, 8).toUpperCase(Locale.ROOT);
        } catch (Exception ignored) {}
        final String approveCode = shortCode;
        pairingStatusText = "Đang kết nối Cloud...";
        updatePairingBanner();

        executor.execute(() -> {
            try {
                PosMiniApiClient client = new PosMiniApiClient(qr.url, token);
                JSONObject res = client.pair(qr.ticket, token, model);
                mainHandler.post(() -> {
                    if (destroyed || isFinishing()) return;
                    pairingStatusText = "Mã " + approveCode + " · Bấm Duyệt trên PC / Manager Online";
                    updatePairingBanner();
                });

                long deadline = SystemClock.elapsedRealtime() + 120_000L;
                while (!res.optBoolean("approved", false)) {
                    if (pairingCancelled || destroyed) return;
                    if (SystemClock.elapsedRealtime() >= deadline) {
                        throw new Exception("Hết thời gian chờ duyệt mã QR.");
                    }
                    Thread.sleep(1500L);
                    if (pairingCancelled || destroyed) return;
                    res = client.pair(qr.ticket, token, model);
                }

                if (!store.saveCredentials(qr.url, qr.pc, qr.name, token, nowDisplay())) {
                    throw new Exception("Không lưu được thông tin ghép nối.");
                }
                mainHandler.post(() -> {
                    pairingInFlight = false;
                    pairingStatusText = "";
                    if (destroyed || isFinishing()) return;
                    updatePairingBanner();
                    cloudState = CLOUD_LOADING;
                    lastError = "";
                    toast("✓ Đã ghép nối thành công với " + qr.name);
                    renderCurrentState();
                    fetchBootstrap(false);
                });
            } catch (InterruptedException ignored) {
                mainHandler.post(() -> {
                    pairingInFlight = false;
                    pairingStatusText = "";
                    updatePairingBanner();
                });
            } catch (Exception err) {
                final String msg = friendlyError(err);
                mainHandler.post(() -> {
                    pairingInFlight = false;
                    pairingStatusText = "";
                    if (destroyed || isFinishing()) return;
                    updatePairingBanner();
                    toast(msg);
                });
            }
        });
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private int cartTotalQty() {
        int total = 0;
        for (PosMiniModels.OrderLine line : cart) total += line.quantity;
        return total;
    }

    private long cartSubtotal() {
        long sum = 0L;
        for (PosMiniModels.OrderLine line : cart) sum += line.lineTotal();
        return sum;
    }

    private String activeOrderTitle() {
        if ("TAKEAWAY".equals(activeOrderType) || activeTableId == null) {
            return "Đơn mang về";
        }
        String tableName = bootstrap == null
                ? ("Bàn " + activeTableId)
                : bootstrap.findTableName(activeTableId);
        return "Đơn " + tableName;
    }

    private String activeOrderHeaderSubtitle() {
        if ("TAKEAWAY".equals(activeOrderType) || activeTableId == null) {
            return "Đơn mang về";
        }
        if (bootstrap == null) return "Bàn " + activeTableId;
        String tableName = bootstrap.findTableName(activeTableId);
        String areaName = "";
        for (PosMiniModels.TableInfo t : bootstrap.tables) {
            if (t.id == activeTableId) {
                areaName = bootstrap.findAreaName(t.areaId);
                break;
            }
        }
        return areaName.isEmpty() ? tableName : (tableName + " · " + areaName);
    }

    private void dismissCurrentDialog() {
        if (currentDialog != null && currentDialog.isShowing()) {
            try {
                currentDialog.dismiss();
            } catch (Exception ignored) {}
        }
        currentDialog = null;
    }

    private void toast(String message) {
        if (destroyed || isFinishing() || message == null || message.isEmpty()) return;
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }

    private static String nowDisplay() {
        return new SimpleDateFormat("dd/MM HH:mm:ss", Locale.US).format(new Date());
    }

    private static String friendlyError(Exception err) {
        if (err instanceof PosMiniApiClient.ApiProblem) {
            return err.getMessage();
        }
        if (err instanceof javax.net.ssl.SSLException) {
            return "Không xác minh được chứng chỉ HTTPS Cloud.";
        }
        if (err instanceof java.io.IOException) {
            return "Không kết nối được Cloud. Kiểm tra 4G/Wi-Fi rồi thử lại.";
        }
        String msg = err.getMessage();
        return (msg == null || msg.trim().isEmpty()) ? "Có lỗi xảy ra. Vui lòng thử lại." : msg;
    }
}

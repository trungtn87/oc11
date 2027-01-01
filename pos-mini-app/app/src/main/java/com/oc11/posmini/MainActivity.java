package com.oc11.posmini;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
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
import android.widget.ImageView;
import android.widget.PopupMenu;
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
import java.util.Collections;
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

    private static final int SCREEN_MAIN = 0;
    private static final int SCREEN_CART = 1;
    private static final int SCREEN_PAY = 2;

    private int screen = SCREEN_MAIN;
    private OrderDraft draft = new OrderDraft(new ArrayList<PosMiniModels.OrderLine>(), "");
    private String activeOrderTime = "";
    private boolean searchVisible = false;
    private boolean noteVisible = false;
    private final Runnable clockTick = this::onClockTick;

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
    private ImageView topBack;
    private ImageView topAction1;
    private ImageView topAction2;
    private TextView topTitle;
    private TextView topSubtitle;
    private View topDot;
    private LinearLayout contentContainer;
    private LinearLayout pairingBanner;
    private TextView pairingBannerText;
    private LinearLayout stickyCartBar;
    private TextView cartBarSummary;
    private TextView cartBarWarning;
    private LinearLayout navWrapper;
    private final ImageView[] navIcons = new ImageView[3];
    private final TextView[] navButtons = new TextView[3];
    private TextView navBadge;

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
    protected void onResume() {
        super.onResume();
        mainHandler.removeCallbacks(clockTick);
        mainHandler.postDelayed(clockTick, 60_000L);
    }

    @Override
    protected void onPause() {
        mainHandler.removeCallbacks(clockTick);
        super.onPause();
    }

    /** Cập nhật "ngồi bao lâu" mỗi phút ở danh sách bàn và đơn. */
    private void onClockTick() {
        if (destroyed) return;
        if (store.isPaired() && screen == SCREEN_MAIN && currentTab != TAB_MENU) renderCurrentState();
        mainHandler.postDelayed(clockTick, 60_000L);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (screen != SCREEN_MAIN || (store.isPaired() && currentTab != TAB_TABLES)) {
            goBack();
        } else if (hasUnsavedOrder()) {
            // Giữ app chạy nền để không mất món chưa lưu.
            moveTaskToBack(true);
        } else {
            super.onBackPressed();
        }
    }

    private void goBack() {
        if (screen == SCREEN_PAY && orderActionInFlight) {
            toast("Đang thanh toán, chờ một chút.");
            return;
        }
        if (screen == SCREEN_PAY) {
            screen = SCREEN_CART;
        } else if (screen == SCREEN_CART) {
            screen = SCREEN_MAIN;
        } else {
            currentTab = TAB_TABLES;
        }
        renderCurrentState();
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
        topbar.setPadding(ui.dp(4), ui.dp(6), ui.dp(4), ui.dp(6));
        topbar.setMinimumHeight(ui.dp(58));

        topBack = ui.icon(R.drawable.ic_back, "Quay lại", PosUi.ON_TOPBAR, 0x24FFFFFF);
        topBack.setOnClickListener(v -> goBack());
        topbar.addView(topBack, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));

        LinearLayout titleBox = ui.column();
        titleBox.setPadding(ui.dp(8), 0, 0, 0);
        topTitle = ui.text("POS Mini · Ốc 11", 18, true, PosUi.ON_TOPBAR);
        topTitle.setSingleLine(true);
        titleBox.addView(topTitle);
        LinearLayout subRow = ui.row();
        topDot = new View(this);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(ui.dp(8), ui.dp(8));
        dotLp.rightMargin = ui.dp(6);
        subRow.addView(topDot, dotLp);
        topSubtitle = ui.text("", 12.5f, false, Color.parseColor("#D6E8F2"));
        topSubtitle.setSingleLine(true);
        topSubtitle.setEllipsize(TextUtils.TruncateAt.END);
        subRow.addView(topSubtitle);
        titleBox.addView(subRow);
        topbar.addView(titleBox, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        topAction1 = ui.icon(R.drawable.ic_refresh, "Làm mới dữ liệu", PosUi.ON_TOPBAR, 0x24FFFFFF);
        topbar.addView(topAction1, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));
        topAction2 = ui.icon(R.drawable.ic_gear, "Cài đặt kết nối", PosUi.ON_TOPBAR, 0x24FFFFFF);
        topbar.addView(topAction2, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(44)));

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
        stickyCartBar.setMinimumHeight(ui.dp(66));
        stickyCartBar.setVisibility(View.GONE);
        stickyCartBar.setOnClickListener(v -> showCart());

        LinearLayout cartText = ui.column();
        cartBarSummary = ui.text("0 món · 0đ", 16.5f, true, Color.WHITE);
        cartText.addView(cartBarSummary);
        cartBarWarning = ui.text("", 13, false, Color.parseColor("#FDE68A"));
        cartText.addView(cartBarWarning);
        stickyCartBar.addView(cartText, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView viewOrderPill = ui.text("Xem đơn", 15, true, PosUi.PRIMARY);
        viewOrderPill.setBackground(ui.rippleCard(Color.WHITE, PosUi.SELECTED, 10, Color.TRANSPARENT, 0));
        viewOrderPill.setPadding(ui.dp(18), ui.dp(10), ui.dp(18), ui.dp(10));
        viewOrderPill.setMinHeight(ui.dp(44));
        viewOrderPill.setGravity(Gravity.CENTER);
        viewOrderPill.setOnClickListener(v -> showCart());
        stickyCartBar.addView(viewOrderPill, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(stickyCartBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Bottom navigation (Bàn | Gọi món | Đơn)
        navWrapper = ui.column();
        navWrapper.setBackgroundColor(PosUi.PANEL);
        navWrapper.addView(ui.divider());

        LinearLayout bottomNav = ui.row();
        bottomNav.setMinimumHeight(ui.dp(62));
        String[] labels = {"Bàn", "Gọi món", "Đơn"};
        int[] icons = {R.drawable.ic_table, R.drawable.ic_food, R.drawable.ic_list};
        for (int i = 0; i < 3; i++) {
            final int index = i;
            LinearLayout tabItem = ui.column();
            tabItem.setGravity(Gravity.CENTER);
            tabItem.setPadding(0, ui.dp(7), 0, ui.dp(7));
            tabItem.setBackground(ui.rippleCard(Color.TRANSPARENT, PosUi.SELECTED, 0, Color.TRANSPARENT, 0));
            tabItem.setOnClickListener(v -> switchTab(index));

            ImageView image = new ImageView(this);
            image.setImageResource(icons[i]);
            tabItem.addView(image, new LinearLayout.LayoutParams(ui.dp(22), ui.dp(22)));

            LinearLayout labelRow = ui.row();
            labelRow.setGravity(Gravity.CENTER);
            TextView label = ui.text(labels[i], 12.5f, false, PosUi.MUTED);
            labelRow.addView(label);
            if (i == TAB_ORDERS) {
                navBadge = ui.text("", 11, true, Color.WHITE);
                navBadge.setGravity(Gravity.CENTER);
                navBadge.setMinWidth(ui.dp(18));
                navBadge.setPadding(ui.dp(5), 0, ui.dp(5), 0);
                navBadge.setBackground(ui.shape(PosUi.PRIMARY, 999, Color.TRANSPARENT, 0));
                LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                bp.leftMargin = ui.dp(4);
                labelRow.addView(navBadge, bp);
            }
            tabItem.addView(labelRow);

            navIcons[i] = image;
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
        updateTopBar();
        updatePairingBanner();

        if (!store.isPaired()) {
            screen = SCREEN_MAIN;
            navWrapper.setVisibility(View.GONE);
            stickyCartBar.setVisibility(View.GONE);
            renderUnpairedScreen();
            return;
        }

        navWrapper.setVisibility(
                screen == SCREEN_MAIN && currentTab != TAB_MENU ? View.VISIBLE : View.GONE);
        updateBottomNav();
        updateCartBar();

        if (screen == SCREEN_CART) {
            renderCartScreen();
        } else if (screen == SCREEN_PAY) {
            renderPayScreen();
        } else if (currentTab == TAB_TABLES) {
            renderTablesTab();
        } else if (currentTab == TAB_MENU) {
            renderMenuTab();
        } else {
            renderOrdersTab();
        }
    }

    /** Dữ liệu Cloud về khi đang xem đơn / thanh toán thì không vẽ lại, tránh mất số đang gõ. */
    private void renderAfterSync() {
        if (screen == SCREEN_MAIN) {
            renderCurrentState();
        } else {
            updateTopBar();
        }
    }

    private void updateTopBar() {
        boolean paired = store.isPaired();
        boolean ordering = paired && screen == SCREEN_MAIN && currentTab == TAB_MENU;
        topBack.setVisibility(paired && (screen != SCREEN_MAIN || ordering) ? View.VISIBLE : View.GONE);
        topDot.setVisibility(View.GONE);
        topAction1.setVisibility(View.GONE);
        topAction2.setVisibility(View.GONE);

        if (screen == SCREEN_CART) {
            topTitle.setText(activeOrderTitle());
            String time = OrderMath.formatTimeShort(activeOrderTime);
            topSubtitle.setText(editingOrderCode == null || editingOrderCode.isEmpty()
                    ? "Đơn mới"
                    : editingOrderCode + (time.isEmpty() ? "" : " · vào lúc " + time));
            if (hasExistingOrder()) {
                showAction(topAction2, R.drawable.ic_more, "Thêm thao tác", v -> showPopup(
                        v, new String[]{"Hủy đơn"}, new Runnable[]{this::confirmVoidOrder}));
            }
        } else if (screen == SCREEN_PAY) {
            topTitle.setText("Thanh toán");
            topSubtitle.setText(tableLabel() + " · " + cartTotalQty() + " món");
        } else if (ordering) {
            topTitle.setText(tableLabel());
            topSubtitle.setText(orderingSubtitle());
            showAction(topAction1, R.drawable.ic_search, "Tìm món", v -> {
                searchVisible = !searchVisible;
                if (!searchVisible) searchQuery = "";
                renderCurrentState();
            });
            showAction(topAction2, R.drawable.ic_more, "Thêm thao tác", v -> showPopup(
                    v,
                    new String[]{"Làm mới dữ liệu", "Cài đặt kết nối"},
                    new Runnable[]{() -> fetchBootstrap(true), this::showSettingsDialog}));
        } else {
            topTitle.setText(paired && currentTab == TAB_ORDERS ? "Đơn hôm nay" : "POS Mini · Ốc 11");
            updateSyncSubtitle();
            if (paired) {
                showAction(topAction1, R.drawable.ic_refresh, "Làm mới dữ liệu", v -> fetchBootstrap(true));
            }
            showAction(topAction2, R.drawable.ic_gear, "Cài đặt kết nối", v -> showSettingsDialog());
        }
    }

    private void showAction(ImageView view, int drawable, String description, View.OnClickListener onClick) {
        view.setImageResource(drawable);
        view.setContentDescription(description);
        view.setOnClickListener(onClick);
        view.setVisibility(View.VISIBLE);
    }

    private void showPopup(View anchor, String[] labels, Runnable[] actions) {
        PopupMenu menu = new PopupMenu(this, anchor);
        for (int i = 0; i < labels.length; i++) menu.getMenu().add(0, i, i, labels[i]);
        menu.setOnMenuItemClickListener(item -> {
            actions[item.getItemId()].run();
            return true;
        });
        menu.show();
    }

    private void updateSyncSubtitle() {
        String text;
        int dot;
        if (!store.isPaired() || cloudState == CLOUD_UNPAIRED) {
            text = "Chưa nối Cloud";
            dot = PosUi.WARNING_DOT;
        } else if (cloudState == CLOUD_LOADING) {
            text = "Đang đồng bộ...";
            dot = Color.parseColor("#93C5FD");
        } else if (cloudState == CLOUD_OK) {
            // Định dạng lưu "dd/MM HH:mm:ss"
            String at = store.getCacheUpdatedAt();
            text = at.length() >= 11 ? "Đã đồng bộ lúc " + at.substring(6, 11) : "Đã đồng bộ";
            dot = Color.parseColor("#4ADE80");
        } else {
            text = "Lỗi mạng";
            dot = Color.parseColor("#F87171");
        }
        topSubtitle.setText(text);
        topDot.setVisibility(View.VISIBLE);
        topDot.setBackground(ui.shape(dot, 999, Color.TRANSPARENT, 0));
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
        navBadge.setText(Integer.toString(openCount));
        navBadge.setVisibility(openCount > 0 ? View.VISIBLE : View.GONE);
        for (int i = 0; i < 3; i++) {
            boolean active = (i == currentTab);
            int color = active ? PosUi.PRIMARY : PosUi.MUTED;
            navIcons[i].setImageTintList(ColorStateList.valueOf(color));
            navButtons[i].setTextColor(color);
            navButtons[i].setTypeface(Typeface.create(active ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
        }
    }

    private void updateCartBar() {
        int qty = cartTotalQty();
        boolean dirty = hasUnsavedOrder();
        boolean show = false;
        if (store.isPaired() && screen == SCREEN_MAIN) {
            if (currentTab == TAB_MENU) show = qty > 0 || editingOrderId != null;
            // Ngoài màn gọi món chỉ nhắc khi còn thứ chưa lưu.
            if (currentTab == TAB_TABLES) show = dirty;
        }
        stickyCartBar.setVisibility(show ? View.VISIBLE : View.GONE);
        if (!show) return;
        cartBarSummary.setText(qty + " món · " + OrderMath.formatVnd(cartSubtotal())
                + (currentTab == TAB_MENU ? "" : " · " + tableLabel()));
        int unsaved = draft.unsavedQty(cart);
        cartBarWarning.setText(unsaved > 0 ? "Có " + unsaved + " món chưa lưu" : "Có thay đổi chưa lưu");
        cartBarWarning.setVisibility(dirty ? View.VISIBLE : View.GONE);
    }

    private void switchTab(int tab) {
        screen = SCREEN_MAIN;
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
            contentContainer.addView(wrapper, matchParent());
            return;
        }

        if (!bootstrap.areas.isEmpty()) {
            boolean foundArea = false;
            for (PosMiniModels.Area a : bootstrap.areas) {
                if (a.id == selectedAreaId) foundArea = true;
            }
            if (!foundArea) selectedAreaId = bootstrap.areas.get(0).id;

            LinearLayout areaRow = ui.row();
            for (PosMiniModels.Area area : bootstrap.areas) {
                int occupied = countOccupiedInArea(area.id);
                View tab = ui.tab(occupied > 0 ? area.name + " · " + occupied : area.name,
                        0, area.id == selectedAreaId);
                tab.setOnClickListener(v -> {
                    selectedAreaId = area.id;
                    renderTablesTab();
                });
                areaRow.addView(tab);
            }
            wrapper.addView(tabStrip(areaRow));
            wrapper.addView(ui.divider());
        }

        LinearLayout body = ui.column();
        body.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(20));

        body.addView(totalRow(bootstrap.openOrders.size() + " đơn đang mở", openTotal()));

        body.addView(sectionLabel("Mang về"));
        List<View> takeaway = new ArrayList<>();
        for (PosMiniModels.OrderSummary order : openOrdersOldestFirst()) {
            if (order.isTakeaway()) takeaway.add(buildTakeawayCard(order));
        }
        TextView newTakeaway = ui.text("Đơn mang về mới", 14, true, Color.WHITE);
        newTakeaway.setGravity(Gravity.CENTER);
        newTakeaway.setMinHeight(ui.dp(58));
        newTakeaway.setCompoundDrawablesWithIntrinsicBounds(R.drawable.ic_bag, 0, 0, 0);
        newTakeaway.setCompoundDrawableTintList(ColorStateList.valueOf(Color.WHITE));
        newTakeaway.setCompoundDrawablePadding(ui.dp(8));
        newTakeaway.setPadding(ui.dp(14), ui.dp(8), ui.dp(14), ui.dp(8));
        // Căn icon sát chữ thay vì dính mép trái.
        LinearLayout newBox = ui.row();
        newBox.setGravity(Gravity.CENTER);
        newBox.setBackground(ui.rippleCard(PosUi.PRIMARY, PosUi.PRIMARY_PRESSED, 12, Color.TRANSPARENT, 0));
        newBox.addView(newTakeaway);
        newBox.setOnClickListener(v -> startNewTakeawayOrder());
        newTakeaway.setOnClickListener(v -> startNewTakeawayOrder());
        takeaway.add(newBox);
        addGrid(body, takeaway, 2);

        String areaName = bootstrap.findAreaName(selectedAreaId);
        body.addView(sectionLabel(areaName.isEmpty() ? "Bàn" : areaName));
        List<View> tables = new ArrayList<>();
        for (PosMiniModels.TableInfo t : bootstrap.tables) {
            if (bootstrap.areas.isEmpty() || t.areaId == selectedAreaId) tables.add(buildTableCard(t));
        }
        if (tables.isEmpty()) {
            body.addView(ui.muted("Chưa có bàn trong khu vực này.", 14));
        } else {
            int widthDp = getResources().getConfiguration().screenWidthDp;
            addGrid(body, tables, widthDp >= 600 ? 5 : (widthDp < 340 ? 2 : 3));
        }

        wrapper.addView(ui.scroll(body), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        contentContainer.addView(wrapper, matchParent());
    }

    private static LinearLayout.LayoutParams matchParent() {
        return new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    private View tabStrip(LinearLayout tabs) {
        tabs.setPadding(ui.dp(6), 0, ui.dp(6), 0);
        HorizontalScrollView strip = new HorizontalScrollView(this);
        strip.setHorizontalScrollBarEnabled(false);
        strip.setBackgroundColor(PosUi.PANEL);
        strip.addView(tabs);
        return strip;
    }

    private TextView sectionLabel(String value) {
        TextView view = ui.text(value, 13, true, PosUi.SECONDARY);
        view.setPadding(0, ui.dp(10), 0, ui.dp(8));
        return view;
    }

    private View totalRow(String label, long total) {
        LinearLayout row = ui.row();
        row.addView(ui.muted(label, 14), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(ui.text(OrderMath.formatVnd(total), 14, true, PosUi.INK));
        return row;
    }

    private void addGrid(LinearLayout parent, List<View> cells, int columns) {
        for (int i = 0; i < cells.size(); i += columns) {
            LinearLayout row = ui.row();
            row.setBaselineAligned(false);
            for (int c = 0; c < columns; c++) {
                if (c > 0) row.addView(ui.spaceH(8));
                View cell = i + c < cells.size() ? cells.get(i + c) : new View(this);
                row.addView(cell, new LinearLayout.LayoutParams(0,
                        i + c < cells.size() ? ViewGroup.LayoutParams.WRAP_CONTENT : 1, 1f));
            }
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.bottomMargin = ui.dp(8);
            parent.addView(row, lp);
        }
    }

    private long openTotal() {
        long sum = 0L;
        for (PosMiniModels.OrderSummary o : bootstrap.openOrders) sum += o.totalAmount;
        return sum;
    }

    private List<PosMiniModels.OrderSummary> openOrdersOldestFirst() {
        List<PosMiniModels.OrderSummary> orders = new ArrayList<>(bootstrap.openOrders);
        Collections.sort(orders, (a, b) -> a.orderTime.replace('T', ' ').compareTo(b.orderTime.replace('T', ' ')));
        return orders;
    }

    private View buildTakeawayCard(PosMiniModels.OrderSummary order) {
        LinearLayout card = ui.column();
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(ui.dp(12), ui.dp(8), ui.dp(12), ui.dp(8));
        card.setMinimumHeight(ui.dp(58));
        card.setBackground(ui.rippleCard(PosUi.WARNING_BG, Color.parseColor("#FDE68A"), 12, PosUi.WARNING_DOT, 1));
        String time = OrderMath.formatTimeShort(order.orderTime);
        card.addView(ui.text((time.isEmpty() ? "" : time + " · ") + order.totalQty() + " món",
                13, true, PosUi.WARNING));
        card.addView(ui.text(OrderMath.formatVnd(order.totalAmount), 15, true, PosUi.INK));
        card.setOnClickListener(v -> openOrder(order, false));
        return card;
    }

    private View buildTableCard(PosMiniModels.TableInfo table) {
        PosMiniModels.OrderSummary open = bootstrap.findOpenOrderForTable(table.id);
        boolean occupied = open != null;

        LinearLayout card = ui.column();
        card.setPadding(ui.dp(10), ui.dp(10), ui.dp(8), ui.dp(10));
        card.setMinimumHeight(ui.dp(92));
        card.setBackground(ui.rippleCard(
                occupied ? PosUi.WARNING_BG : PosUi.PANEL,
                occupied ? Color.parseColor("#FDE68A") : PosUi.SELECTED,
                12,
                occupied ? PosUi.WARNING_DOT : PosUi.LINE,
                1f));
        card.setOnClickListener(v -> openTable(table, open));

        card.addView(ui.text(table.name, 16, true, PosUi.INK));
        if (occupied) {
            String elapsed = OrderDraft.elapsedLabel(open.orderTime, System.currentTimeMillis());
            card.addView(ui.text(elapsed.isEmpty() ? "Đang có khách" : elapsed, 13, false, PosUi.WARNING));
            card.addView(ui.text(OrderMath.formatVnd(open.totalAmount), 14.5f, true, PosUi.INK));
        } else {
            card.addView(ui.muted("Trống", 13));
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
            openOrder(existingOpen, true);
            return;
        }
        if (activeTableId != null && activeTableId == table.id) {
            switchTab(TAB_MENU);
            return;
        }
        leaveCurrentOrder(table.name, () -> {
            startEmptyOrder(table.id, "DINE_IN");
            switchTab(TAB_MENU);
        });
    }

    /** Mở một đơn đang mở: toMenu = vào màn gọi món, ngược lại vào màn xem đơn. */
    private void openOrder(PosMiniModels.OrderSummary order, boolean toMenu) {
        Runnable show = () -> {
            if (toMenu) switchTab(TAB_MENU);
            else showCart();
        };
        boolean same = editingOrderId != null && editingOrderId.equals(order.id);
        // Đơn đang sửa dở: giữ nguyên, không nạp đè bản trên Cloud.
        if (same && (hasUnsavedOrder() || order.version <= editingOrderVersion)) {
            show.run();
            return;
        }
        String target = order.isTakeaway() ? "đơn mang về" : bootstrap.findTableName(order.tableId);
        leaveCurrentOrder(target, () -> {
            loadOrderIntoCart(order);
            show.run();
        });
    }

    private void startNewTakeawayOrder() {
        leaveCurrentOrder("đơn mang về mới", () -> {
            startEmptyOrder(null, "TAKEAWAY");
            switchTab(TAB_MENU);
        });
    }

    private void startEmptyOrder(Integer tableId, String orderType) {
        clearActiveOrder();
        activeTableId = tableId;
        activeOrderType = orderType;
    }

    private boolean hasUnsavedOrder() {
        return draft.isDirty(cart, activeOrderNote);
    }

    private boolean hasExistingOrder() {
        return editingOrderId != null || (editingOrderCode != null && !editingOrderCode.isEmpty());
    }

    /** Hỏi trước khi rời đơn còn món chưa lưu, để không mất món. */
    private void leaveCurrentOrder(String target, Runnable proceed) {
        if (orderActionInFlight) {
            toast("Đang gửi đơn lên Cloud, chờ một chút.");
            return;
        }
        if (!hasUnsavedOrder()) {
            proceed.run();
            return;
        }
        dismissCurrentDialog();
        int unsaved = draft.unsavedQty(cart);
        String what = unsaved > 0 ? unsaved + " món chưa lưu" : "thay đổi chưa lưu";

        LinearLayout body = ui.column();
        body.setPadding(ui.dp(20), ui.dp(20), ui.dp(20), ui.dp(16));
        body.addView(ui.text(activeOrderTitle() + " có " + what, 18, true, PosUi.INK));
        body.addView(ui.spaceV(6));
        Dialog dialog = ui.createRoundedDialog(ui.scroll(body), false);

        if (!cart.isEmpty()) {
            body.addView(ui.text("Lưu lại trước khi mở " + target + "?", 15, false, PosUi.SECONDARY));
            body.addView(ui.spaceV(8));
            addChoice(body, "Lưu đơn rồi mở " + target, PosUi.BTN_PRIMARY, v -> {
                dialog.dismiss();
                submitSaveOrder(null, null, proceed);
            });
        }
        addChoice(body, "Quay lại " + activeOrderTitle(), PosUi.BTN_OUTLINE, v -> {
            dialog.dismiss();
            switchTab(TAB_MENU);
        });
        addChoice(body, "Bỏ " + what, PosUi.BTN_DANGER_QUIET, v -> {
            dialog.dismiss();
            proceed.run();
        });
        currentDialog = dialog;
        dialog.show();
    }

    private void addChoice(LinearLayout parent, String label, int style, View.OnClickListener onClick) {
        Button button = ui.button(label, style);
        button.setMinHeight(ui.dp(50));
        button.setOnClickListener(onClick);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = ui.dp(8);
        parent.addView(button, lp);
    }

    private void loadOrderIntoCart(PosMiniModels.OrderSummary order) {
        activeTableId = order.tableId;
        activeOrderType = order.isTakeaway() ? "TAKEAWAY" : "DINE_IN";
        editingOrderId = order.id;
        editingOrderCode = order.orderCode;
        editingOrderVersion = order.version;
        activeOrderTime = order.orderTime;
        activeOrderNote = order.note == null ? "" : order.note;
        noteVisible = !activeOrderNote.isEmpty();
        pendingSaveSyncId = null;
        pendingPaySyncId = null;
        cart.clear();
        for (PosMiniModels.OrderLine src : order.items) {
            cart.add(copyLine(src));
        }
        draft = new OrderDraft(cart, activeOrderNote);
    }

    private static PosMiniModels.OrderLine copyLine(PosMiniModels.OrderLine src) {
        return new PosMiniModels.OrderLine(
                src.menuItemId, src.optionId, src.itemName, src.optionName,
                src.unitName, src.quantity, src.unitPrice, src.note);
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

        LinearLayout menuGrid = ui.column();
        menuGrid.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(16));

        if (searchVisible) {
            LinearLayout searchRow = ui.row();
            searchRow.setBackgroundColor(PosUi.PANEL);
            searchRow.setPadding(ui.dp(12), ui.dp(8), ui.dp(12), ui.dp(4));
            EditText searchInput = ui.input("Tìm món không dấu (vd: oc huong, bia)...");
            searchInput.setSingleLine(true);
            searchInput.setText(searchQuery);
            searchInput.setSelection(searchQuery.length());
            searchRow.addView(searchInput, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            searchInput.addTextChangedListener(onTextChange(value -> {
                searchQuery = value;
                populateMenuGrid(menuGrid);
            }));
            searchInput.requestFocus();
            wrapper.addView(searchRow);
        }

        if (bootstrap != null && !bootstrap.menuGroups.isEmpty()) {
            Map<Integer, Integer> inCartByGroup = new HashMap<>();
            for (PosMiniModels.OrderLine line : cart) {
                for (PosMiniModels.MenuItem item : bootstrap.menuItems) {
                    if (item.id != line.menuItemId) continue;
                    Integer prev = inCartByGroup.get(item.menuGroupId);
                    inCartByGroup.put(item.menuGroupId, (prev == null ? 0 : prev) + line.quantity);
                    break;
                }
            }
            LinearLayout catRow = ui.row();
            View all = ui.tab("Tất cả", 0, selectedGroupId == 0);
            all.setOnClickListener(v -> {
                selectedGroupId = 0;
                renderMenuTab();
            });
            catRow.addView(all);
            for (PosMiniModels.MenuGroup group : bootstrap.menuGroups) {
                Integer count = inCartByGroup.get(group.id);
                View tab = ui.tab(group.name, count == null ? 0 : count, selectedGroupId == group.id);
                tab.setOnClickListener(v -> {
                    selectedGroupId = group.id;
                    renderMenuTab();
                });
                catRow.addView(tab);
            }
            wrapper.addView(tabStrip(catRow));
        }
        wrapper.addView(ui.divider());

        ScrollView menuScroll = ui.scroll(menuGrid);
        wrapper.addView(menuScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        populateMenuGrid(menuGrid);
        contentContainer.addView(wrapper, matchParent());
    }

    private interface TextConsumer {
        void accept(String value);
    }

    private static TextWatcher onTextChange(TextConsumer consumer) {
        return new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                consumer.accept(s.toString());
            }
        };
    }

    private void populateMenuGrid(LinearLayout gridContainer) {
        gridContainer.removeAllViews();
        if (bootstrap == null || bootstrap.menuItems.isEmpty()) {
            gridContainer.addView(ui.muted("Chưa có thực đơn. Quay lại và bấm nút làm mới để tải từ Cloud.", 14));
            return;
        }

        String normQuery = OrderMath.normalizeSearch(searchQuery);
        Map<Integer, Integer> qtyByItem = new HashMap<>();
        for (PosMiniModels.OrderLine line : cart) {
            Integer prev = qtyByItem.get(line.menuItemId);
            qtyByItem.put(line.menuItemId, (prev == null ? 0 : prev) + line.quantity);
        }

        List<View> tiles = new ArrayList<>();
        for (PosMiniModels.MenuItem item : bootstrap.menuItems) {
            if (selectedGroupId != 0 && item.menuGroupId != selectedGroupId) continue;
            if (!OrderMath.matchesSearch(normQuery, item.searchKey)) continue;
            Integer qty = qtyByItem.get(item.id);
            tiles.add(buildMenuTile(item, qty == null ? 0 : qty, gridContainer));
        }
        if (tiles.isEmpty()) {
            gridContainer.addView(ui.muted("Không tìm thấy món phù hợp. Thử từ khóa khác.", 14));
            return;
        }
        addGrid(gridContainer, tiles, getResources().getConfiguration().screenWidthDp >= 600 ? 4 : 2);
    }

    private View buildMenuTile(PosMiniModels.MenuItem item, int inCartQty, LinearLayout gridContainer) {
        LinearLayout tile = ui.column();
        tile.setPadding(ui.dp(11), ui.dp(9), ui.dp(7), ui.dp(7));
        tile.setMinimumHeight(ui.dp(99));
        tile.setBackground(ui.rippleCard(
                inCartQty > 0 ? PosUi.SELECTED : PosUi.PANEL,
                PosUi.SELECTED,
                12,
                inCartQty > 0 ? PosUi.PRIMARY : PosUi.LINE,
                1f));
        Runnable changed = () -> {
            // Vẽ lại cả tab để số trên nhóm món đổi theo.
            int scrollY = ((View) gridContainer.getParent()).getScrollY();
            renderMenuTab();
            updateCartBar();
            restoreMenuScroll(scrollY);
        };
        Runnable add = () -> {
            if (!item.options.isEmpty()) {
                showOptionPickerDialog(item, changed);
            } else {
                addOrIncrementCartLine(
                        item.id, null, item.name, null, item.unitName, 1, item.basePrice, null);
                changed.run();
            }
        };
        tile.setOnClickListener(v -> add.run());

        TextView nameTv = ui.text(item.name, 14.5f, true, PosUi.INK);
        nameTv.setMaxLines(2);
        nameTv.setEllipsize(TextUtils.TruncateAt.END);
        tile.addView(nameTv, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        LinearLayout bottom = ui.row();
        bottom.addView(ui.text(OrderMath.formatNumberOnly(item.basePrice), 14, true, PosUi.PRIMARY),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        if (!item.options.isEmpty()) {
            boolean chosen = inCartQty > 0;
            TextView choose = ui.text(chosen ? inCartQty + " · Chọn kiểu" : "Chọn kiểu", 13, false,
                    chosen ? Color.WHITE : PosUi.PRIMARY);
            choose.setGravity(Gravity.CENTER);
            choose.setSingleLine(true);
            choose.setPadding(ui.dp(9), 0, ui.dp(9), 0);
            choose.setMinHeight(ui.dp(38));
            choose.setBackground(ui.rippleCard(chosen ? PosUi.PRIMARY : PosUi.PANEL,
                    chosen ? PosUi.PRIMARY_PRESSED : PosUi.SELECTED, 9, PosUi.TILE_LINE, 1));
            choose.setOnClickListener(v -> add.run());
            bottom.addView(choose);
        } else if (inCartQty > 0) {
            bottom.addView(stepButton("−", "Bớt " + item.name, () -> {
                removeOne(item.id);
                changed.run();
            }), new LinearLayout.LayoutParams(ui.dp(38), ui.dp(38)));
            TextView qty = ui.text(Integer.toString(inCartQty), 16, true, PosUi.INK);
            qty.setGravity(Gravity.CENTER);
            bottom.addView(qty, new LinearLayout.LayoutParams(ui.dp(28), ui.dp(38)));
            bottom.addView(stepButton("+", "Thêm " + item.name, add),
                    new LinearLayout.LayoutParams(ui.dp(38), ui.dp(38)));
        } else {
            bottom.addView(stepButton("+", "Thêm " + item.name, add),
                    new LinearLayout.LayoutParams(ui.dp(38), ui.dp(38)));
        }
        tile.addView(bottom);
        return tile;
    }

    private void restoreMenuScroll(int scrollY) {
        if (contentContainer.getChildCount() == 0) return;
        ViewGroup wrapper = (ViewGroup) contentContainer.getChildAt(0);
        View last = wrapper.getChildAt(wrapper.getChildCount() - 1);
        if (last instanceof ScrollView) last.post(() -> last.setScrollY(scrollY));
    }

    private TextView stepButton(String symbol, String description, Runnable onClick) {
        TextView view = ui.text(symbol, 21, false, PosUi.PRIMARY);
        view.setGravity(Gravity.CENTER);
        view.setIncludeFontPadding(false);
        view.setContentDescription(description);
        view.setBackground(ui.rippleCard(PosUi.PANEL, PosUi.SELECTED, 9, PosUi.TILE_LINE, 1));
        view.setOnClickListener(v -> onClick.run());
        return view;
    }

    /** Bớt 1 phần của món không có kiểu chế biến (lấy dòng thêm sau cùng). */
    private void removeOne(int menuItemId) {
        for (int i = cart.size() - 1; i >= 0; i--) {
            PosMiniModels.OrderLine line = cart.get(i);
            if (line.menuItemId != menuItemId) continue;
            if (line.quantity <= 1) cart.remove(i);
            else line.quantity--;
            resetOrderAttemptSyncIds();
            return;
        }
    }

    private void showOptionPickerDialog(PosMiniModels.MenuItem item, Runnable changed) {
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
            changed.run();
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

        boolean open = ordersFilter == ORDERS_FILTER_OPEN;
        LinearLayout filterRow = ui.row();
        filterRow.setBackgroundColor(PosUi.PANEL);
        String[] labels = {
                "Đang mở · " + (bootstrap == null ? 0 : bootstrap.openOrders.size()),
                "Đã thanh toán · " + (bootstrap == null ? 0 : bootstrap.paidOrders.size())
        };
        for (int i = 0; i < 2; i++) {
            final int filter = i == 0 ? ORDERS_FILTER_OPEN : ORDERS_FILTER_PAID;
            LinearLayout tab = ui.tab(labels[i], 0, ordersFilter == filter);
            tab.setGravity(Gravity.CENTER_HORIZONTAL);
            tab.setOnClickListener(v -> {
                ordersFilter = filter;
                renderOrdersTab();
            });
            filterRow.addView(tab, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
        wrapper.addView(filterRow);
        wrapper.addView(ui.divider());

        LinearLayout listBody = ui.column();
        listBody.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(24));

        List<PosMiniModels.OrderSummary> source = bootstrap == null
                ? new ArrayList<PosMiniModels.OrderSummary>()
                : (open ? openOrdersOldestFirst() : bootstrap.paidOrders);

        if (source.isEmpty()) {
            listBody.addView(ui.muted(
                    open ? "Không có đơn nào đang mở." : "Chưa có đơn đã thanh toán hôm nay.", 14));
        } else {
            if (open) {
                listBody.addView(totalRow("Ngồi lâu nhất ở trên", openTotal()));
                listBody.addView(ui.spaceV(12));
            }
            for (PosMiniModels.OrderSummary order : source) {
                listBody.addView(buildOrderCard(order));
            }
        }

        wrapper.addView(ui.scroll(listBody), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        contentContainer.addView(wrapper, matchParent());
    }

    private View buildOrderCard(PosMiniModels.OrderSummary order) {
        boolean isOpen = !order.isPaid();
        LinearLayout card = ui.row();
        card.setPadding(ui.dp(14), ui.dp(12), ui.dp(14), ui.dp(12));
        card.setBackground(ui.rippleCard(PosUi.PANEL, PosUi.SELECTED, 12, PosUi.LINE, 1));
        card.setOnClickListener(v -> {
            if (isOpen) {
                openOrder(order, false);
            } else {
                showReadOnlyOrderDialog(order);
            }
        });

        LinearLayout left = ui.column();
        String tableName = order.isTakeaway()
                ? "Mang về"
                : (order.tableName != null ? order.tableName : bootstrap.findTableName(order.tableId));
        left.addView(ui.text(tableName, 17, true, PosUi.INK));
        String time = isOpen
                ? OrderDraft.elapsedLabel(order.orderTime, System.currentTimeMillis())
                : OrderMath.formatTimeShort(order.paidAt != null ? order.paidAt : order.orderTime);
        String details = (time.isEmpty() ? "" : time + " · ") + order.totalQty() + " món"
                + (order.orderCode.isEmpty() ? "" : " · " + order.orderCode);
        left.addView(ui.muted(details, 13));
        if (!isOpen && order.isDebt()) {
            left.addView(ui.text("Ghi nợ", 13, true, PosUi.DANGER));
        }
        card.addView(left, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        card.addView(ui.text(OrderMath.formatVnd(order.totalAmount), 17, true, PosUi.INK));

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ui.dp(8);
        card.setLayoutParams(lp);
        return card;
    }

    // -------------------------------------------------------------------------
    // Xem đơn & chi tiết đơn (NO print buttons)
    // -------------------------------------------------------------------------

    private void showCart() {
        dismissCurrentDialog();
        screen = SCREEN_CART;
        renderCurrentState();
    }

    private void renderCartScreen() {
        contentContainer.removeAllViews();
        LinearLayout wrapper = ui.column();
        wrapper.setBackgroundColor(PosUi.PANEL);

        LinearLayout list = ui.column();
        list.setPadding(ui.dp(16), ui.dp(4), ui.dp(16), ui.dp(16));
        List<PosMiniModels.OrderLine> fresh = new ArrayList<>();
        List<PosMiniModels.OrderLine> saved = new ArrayList<>();
        for (PosMiniModels.OrderLine line : cart) {
            (draft.addedQty(line) > 0 ? fresh : saved).add(line);
        }
        if (cart.isEmpty()) {
            list.addView(sectionLabel("Đơn chưa có món nào."));
        }
        if (!fresh.isEmpty()) {
            TextView label = sectionLabel("Mới thêm, chưa lưu");
            label.setTextColor(PosUi.WARNING);
            list.addView(label);
            for (PosMiniModels.OrderLine line : fresh) addCartLine(list, line);
        }
        if (!saved.isEmpty()) {
            list.addView(sectionLabel("Đã lưu"));
            for (PosMiniModels.OrderLine line : saved) addCartLine(list, line);
        }

        list.addView(link("+ Thêm món", () -> switchTab(TAB_MENU)));
        Button saveBtn = ui.button("Lưu đơn", PosUi.BTN_OUTLINE);
        Button payBtn = ui.button("Thanh toán", PosUi.BTN_PRIMARY);
        if (noteVisible) {
            EditText note = ui.input("Ghi chú đơn hàng (tùy chọn)...");
            note.setText(activeOrderNote);
            note.setSingleLine(true);
            note.addTextChangedListener(onTextChange(value -> {
                activeOrderNote = value;
                resetOrderAttemptSyncIds();
            }));
            list.addView(ui.spaceV(8));
            list.addView(note, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        } else {
            list.addView(link("+ Ghi chú cho đơn", () -> {
                noteVisible = true;
                renderCartScreen();
            }));
        }
        wrapper.addView(ui.scroll(list), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        wrapper.addView(ui.divider());

        LinearLayout footer = ui.column();
        footer.setPadding(ui.dp(16), ui.dp(12), ui.dp(16), ui.dp(16));
        LinearLayout sum = ui.row();
        sum.addView(ui.text("Tạm tính · " + cartTotalQty() + " món", 14.5f, false, PosUi.SECONDARY),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        sum.addView(ui.text(OrderMath.formatVnd(cartSubtotal()), 23, true, PosUi.INK));
        footer.addView(sum);
        footer.addView(ui.spaceV(10));

        LinearLayout actions = ui.row();
        saveBtn.setMinHeight(ui.dp(54));
        payBtn.setMinHeight(ui.dp(54));
        saveBtn.setEnabled(!cart.isEmpty() && !orderActionInFlight);
        payBtn.setEnabled(!cart.isEmpty() && !orderActionInFlight);
        saveBtn.setOnClickListener(v -> submitSaveOrder(saveBtn, payBtn, () -> switchTab(TAB_TABLES)));
        payBtn.setOnClickListener(v -> {
            screen = SCREEN_PAY;
            renderCurrentState();
        });
        actions.addView(saveBtn, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        actions.addView(ui.spaceH(10));
        actions.addView(payBtn, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        footer.addView(actions);
        wrapper.addView(footer);
        contentContainer.addView(wrapper, matchParent());
    }

    private TextView link(String label, Runnable onClick) {
        TextView view = ui.text(label, 15, true, PosUi.PRIMARY);
        view.setGravity(Gravity.CENTER_VERTICAL);
        view.setMinHeight(ui.dp(48));
        view.setOnClickListener(v -> onClick.run());
        return view;
    }

    private void addCartLine(LinearLayout parent, PosMiniModels.OrderLine line) {
        LinearLayout row = ui.row();
        row.setPadding(0, ui.dp(9), 0, ui.dp(9));

        LinearLayout info = ui.column();
        info.addView(ui.text(line.itemName, 15.5f, true, PosUi.INK));
        String extra = line.optionName == null ? "" : line.optionName;
        if (line.note != null) extra += (extra.isEmpty() ? "" : " · ") + line.note;
        if (!extra.isEmpty()) info.addView(ui.muted(extra, 13));
        int added = draft.addedQty(line);
        String money = OrderMath.formatVnd(line.lineTotal());
        if (added > 0 && added < line.quantity) money += " · +" + added + " mới";
        info.addView(ui.text(money, 14, false, PosUi.SECONDARY));
        row.addView(info, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        row.addView(stepButton("−", "Bớt " + line.itemName, () -> {
            if (line.quantity <= 1) cart.remove(line);
            else line.quantity--;
            resetOrderAttemptSyncIds();
            renderCurrentState();
        }), new LinearLayout.LayoutParams(ui.dp(42), ui.dp(42)));
        TextView qty = ui.text(Integer.toString(line.quantity), 16, true, PosUi.INK);
        qty.setGravity(Gravity.CENTER);
        row.addView(qty, new LinearLayout.LayoutParams(ui.dp(34), ui.dp(42)));
        row.addView(stepButton("+", "Thêm " + line.itemName, () -> {
            line.quantity++;
            resetOrderAttemptSyncIds();
            renderCurrentState();
        }), new LinearLayout.LayoutParams(ui.dp(42), ui.dp(42)));

        parent.addView(row);
        parent.addView(ui.divider());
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

    // -------------------------------------------------------------------------
    // Thanh toán
    // -------------------------------------------------------------------------

    private void renderPayScreen() {
        contentContainer.removeAllViews();
        long subtotal = cartSubtotal();
        LinearLayout wrapper = ui.column();
        wrapper.setBackgroundColor(PosUi.PANEL);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(16), ui.dp(16), ui.dp(16), ui.dp(16));

        TextView dueLabel = ui.muted("Khách cần trả", 14);
        dueLabel.setGravity(Gravity.CENTER);
        body.addView(dueLabel);
        TextView dueValue = ui.text("", 38, true, PosUi.INK);
        dueValue.setGravity(Gravity.CENTER);
        body.addView(dueValue);
        TextView discountLink = link("+ Giảm giá", () -> {});
        discountLink.setGravity(Gravity.CENTER);
        body.addView(discountLink);
        EditText discountInput = ui.input("Số tiền giảm");
        discountInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        discountInput.setGravity(Gravity.END);
        discountInput.setSingleLine(true);
        discountInput.setVisibility(View.GONE);
        body.addView(discountInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        discountLink.setOnClickListener(v -> {
            discountLink.setVisibility(View.GONE);
            discountInput.setVisibility(View.VISIBLE);
            discountInput.requestFocus();
        });

        List<PosMiniModels.FundAccount> accounts = bootstrap == null
                ? new ArrayList<PosMiniModels.FundAccount>()
                : bootstrap.fundAccounts;
        PosMiniModels.FundAccount defaultAcc = bootstrap == null ? null : bootstrap.defaultFundAccount();
        // null = Ghi nợ
        final PosMiniModels.FundAccount[] account = {defaultAcc};
        final boolean[] edited = {false};
        final boolean[] updating = {false};
        final long[] net = {subtotal};

        body.addView(sectionLabel("Hình thức"));
        LinearLayout funds = ui.row();
        HorizontalScrollView fundScroll = new HorizontalScrollView(this);
        fundScroll.setHorizontalScrollBarEnabled(false);
        fundScroll.setFillViewport(true);
        fundScroll.addView(funds);
        body.addView(fundScroll);

        LinearLayout receivedSection = ui.column();
        TextView receivedLabel = sectionLabel("");
        receivedSection.addView(receivedLabel);
        EditText receivedInput = ui.input("0");
        receivedInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        receivedInput.setGravity(Gravity.END);
        receivedInput.setTextSize(25);
        receivedInput.setSingleLine(true);
        receivedSection.addView(receivedInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        receivedSection.addView(ui.spaceV(8));
        LinearLayout quick = ui.row();
        receivedSection.addView(quick);
        receivedSection.addView(ui.spaceV(16));
        LinearLayout changeBox = ui.row();
        changeBox.setPadding(ui.dp(16), ui.dp(14), ui.dp(16), ui.dp(14));
        TextView changeLabel = ui.text("", 16, false, PosUi.SUCCESS);
        TextView changeValue = ui.text("", 26, true, PosUi.SUCCESS);
        changeBox.addView(changeLabel, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        changeBox.addView(changeValue);
        receivedSection.addView(changeBox);
        body.addView(receivedSection);

        wrapper.addView(ui.scroll(body), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        wrapper.addView(ui.divider());
        Button confirm = ui.button("", PosUi.BTN_PRIMARY);
        confirm.setMinHeight(ui.dp(54));
        LinearLayout footer = ui.column();
        footer.setPadding(ui.dp(16), ui.dp(12), ui.dp(16), ui.dp(16));
        footer.addView(confirm, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        wrapper.addView(footer);

        final Runnable[] refresh = new Runnable[1];
        refresh[0] = () -> {
            long disc = OrderMath.clampDiscount(
                    subtotal, OrderMath.parseMoneyInput(discountInput.getText().toString()));
            net[0] = OrderMath.netTotal(subtotal, disc);
            dueValue.setText(OrderMath.formatVnd(net[0]));

            funds.removeAllViews();
            for (PosMiniModels.FundAccount acc : accounts) {
                addSegment(funds, acc.name, account[0] != null && account[0].id == acc.id, () -> {
                    account[0] = acc;
                    edited[0] = false;
                    refresh[0].run();
                });
            }
            addSegment(funds, "Ghi nợ", account[0] == null, () -> {
                account[0] = null;
                refresh[0].run();
            });

            if (account[0] == null) {
                receivedSection.setVisibility(View.GONE);
                confirm.setText("Ghi nợ " + OrderMath.formatVnd(net[0]));
                return;
            }
            receivedSection.setVisibility(View.VISIBLE);
            boolean cash = isCash(account[0]);
            receivedLabel.setText(cash ? "Khách đưa" : "Số tiền đã nhận");
            if (!edited[0]) {
                updating[0] = true;
                receivedInput.setText(OrderMath.formatNumberOnly(net[0]));
                updating[0] = false;
            }
            long received = OrderMath.parseMoneyInput(receivedInput.getText().toString());

            quick.removeAllViews();
            quick.setVisibility(cash ? View.VISIBLE : View.GONE);
            if (cash) {
                addSegment(quick, "Đủ tiền", received == net[0], () -> {
                    edited[0] = false;
                    refresh[0].run();
                });
                for (long value : OrderDraft.cashSuggestions(net[0])) {
                    addSegment(quick, OrderMath.formatNumberOnly(value), received == value,
                            () -> receivedInput.setText(OrderMath.formatNumberOnly(value)));
                }
            }

            long diff = OrderMath.receivedDifference(net[0], received);
            int color = diff < 0 ? PosUi.WARNING : PosUi.SUCCESS;
            changeBox.setBackground(ui.shape(
                    diff < 0 ? PosUi.WARNING_BG : PosUi.SUCCESS_BG, 12, Color.TRANSPARENT, 0));
            changeLabel.setTextColor(color);
            changeValue.setTextColor(color);
            if (diff > 0) {
                changeLabel.setText(cash ? "Trả lại khách" : "Nhận dư");
            } else {
                changeLabel.setText(diff < 0 ? "Còn thiếu" : "Thu đủ tiền");
            }
            changeValue.setText(diff == 0 ? "" : OrderMath.formatVnd(Math.abs(diff)));
            confirm.setText("Đã thu " + OrderMath.formatVnd(recordedAmount(account[0], net[0], received)));
        };

        discountInput.addTextChangedListener(onTextChange(value -> refresh[0].run()));
        receivedInput.addTextChangedListener(onTextChange(value -> {
            if (updating[0]) return;
            edited[0] = true;
            // Hiện dấu chấm hàng nghìn ngay khi gõ.
            String formatted = value.isEmpty()
                    ? ""
                    : OrderMath.formatNumberOnly(OrderMath.parseMoneyInput(value));
            if (!formatted.equals(value)) {
                updating[0] = true;
                receivedInput.setText(formatted);
                receivedInput.setSelection(formatted.length());
                updating[0] = false;
            }
            refresh[0].run();
        }));

        confirm.setOnClickListener(v -> {
            long disc = OrderMath.clampDiscount(
                    subtotal, OrderMath.parseMoneyInput(discountInput.getText().toString()));
            boolean debt = account[0] == null;
            Long actual = null;
            if (!debt) {
                long received = OrderMath.parseMoneyInput(receivedInput.getText().toString());
                if (net[0] > 0 && received <= 0) {
                    toast("Nhập số tiền khách đưa, hoặc chọn Ghi nợ.");
                    return;
                }
                actual = recordedAmount(account[0], net[0], received);
            }
            submitPayOrder(confirm, disc, net[0], debt ? "DEBT" : "PAID",
                    debt ? null : account[0].id, actual);
        });

        refresh[0].run();
        contentContainer.addView(wrapper, matchParent());
    }

    private static boolean isCash(PosMiniModels.FundAccount account) {
        return !"BANK".equalsIgnoreCase(account.type);
    }

    /** Tiền mặt: tiền thừa đã trả khách nên quỹ chỉ nhận tiền đơn. Ngân hàng: ghi đúng số đã vào tài khoản. */
    private static long recordedAmount(PosMiniModels.FundAccount account, long net, long received) {
        return isCash(account) ? OrderDraft.amountToRecord(net, received) : received;
    }

    private void addSegment(LinearLayout row, String label, boolean selected, Runnable onClick) {
        TextView view = ui.text(label, 14, selected, selected ? PosUi.PRIMARY : PosUi.INK);
        view.setGravity(Gravity.CENTER);
        view.setSingleLine(true);
        view.setMinHeight(ui.dp(50));
        view.setPadding(ui.dp(8), 0, ui.dp(8), 0);
        view.setBackground(ui.rippleCard(selected ? PosUi.SELECTED : PosUi.PANEL, PosUi.SELECTED, 11,
                selected ? PosUi.PRIMARY : PosUi.LINE, selected ? 2 : 1));
        view.setOnClickListener(v -> onClick.run());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        if (row.getChildCount() > 0) lp.leftMargin = ui.dp(8);
        lp.width = ViewGroup.LayoutParams.WRAP_CONTENT;
        row.addView(view, lp);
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
        updateTopBar();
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
                    renderAfterSync();
                    if (userTriggered) toast("Đã đồng bộ dữ liệu Cloud.");
                });
            } catch (Exception err) {
                final String message = friendlyError(err);
                mainHandler.post(() -> {
                    bootstrapInFlight = false;
                    if (destroyed || isFinishing()) return;
                    cloudState = CLOUD_ERROR;
                    lastError = message;
                    renderAfterSync();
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

    /** saveBtn/payBtn = null khi lưu từ hộp thoại chuyển bàn. */
    private void submitSaveOrder(Button saveBtn, Button payBtn, Runnable onSaved) {
        if (orderActionInFlight || cart.isEmpty()) return;
        if (!store.isPaired()) {
            toast("Chưa kết nối Cloud.");
            return;
        }
        if (pendingSaveSyncId == null) {
            pendingSaveSyncId = "pm-save-" + UUID.randomUUID().toString();
        }
        final JSONObject payload;
        try {
            payload = buildOrderBasePayload(pendingSaveSyncId);
        } catch (Exception err) {
            toast(friendlyError(err));
            return;
        }
        // Bản đúng như đã gửi; món thêm trong lúc chờ vẫn tính là chưa lưu.
        List<PosMiniModels.OrderLine> sent = new ArrayList<>();
        for (PosMiniModels.OrderLine line : cart) sent.add(copyLine(line));
        final OrderDraft sentDraft = new OrderDraft(sent, activeOrderNote);

        orderActionInFlight = true;
        if (saveBtn != null) {
            saveBtn.setEnabled(false);
            payBtn.setEnabled(false);
            saveBtn.setText("Đang lưu...");
        }

        final String url = store.getCloudUrl();
        final String token = store.getDeviceToken();

        executor.execute(() -> {
            try {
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
                    draft = sentDraft;
                    toast("✓ Đã lưu đơn lên Cloud" + (code.isEmpty() ? "" : " · " + code));
                    onSaved.run();
                    fetchBootstrap(false);
                });
            } catch (Exception err) {
                final String msg = friendlyError(err);
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    if (saveBtn != null) {
                        saveBtn.setEnabled(true);
                        payBtn.setEnabled(true);
                        saveBtn.setText("Lưu đơn");
                    }
                    lastError = msg;
                    toast(msg);
                });
            }
        });
    }

    private void submitPayOrder(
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
        final JSONObject payload;
        try {
            payload = buildOrderBasePayload(pendingPaySyncId);
        } catch (Exception err) {
            toast(friendlyError(err));
            return;
        }
        final CharSequence confirmLabel = confirmBtn.getText();
        orderActionInFlight = true;
        confirmBtn.setEnabled(false);
        confirmBtn.setText("Đang thanh toán...");

        final String url = store.getCloudUrl();
        final String token = store.getDeviceToken();

        executor.execute(() -> {
            try {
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
                    clearActiveOrder();
                    toast("✓ Đã thanh toán & đồng bộ Cloud" + (code.isEmpty() ? "" : " · " + code));
                    switchTab(TAB_TABLES);
                    fetchBootstrap(false);
                });
            } catch (Exception err) {
                final String msg = friendlyError(err);
                mainHandler.post(() -> {
                    orderActionInFlight = false;
                    if (destroyed || isFinishing()) return;
                    confirmBtn.setEnabled(true);
                    confirmBtn.setText(confirmLabel);
                    lastError = msg;
                    toast(msg);
                });
            }
        });
    }

    private void confirmVoidOrder() {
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
                        submitVoidOrder(reasonInput.getText().toString().trim()))
                .show();
        ui.styleAlertDialog(confirm, true);
    }

    private void submitVoidOrder(String reason) {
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
                    clearActiveOrder();
                    toast("✓ Đã hủy đơn trên Cloud.");
                    switchTab(TAB_TABLES);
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
        activeOrderTime = "";
        noteVisible = false;
        pendingSaveSyncId = null;
        pendingPaySyncId = null;
        cart.clear();
        draft = new OrderDraft(cart, "");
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

    private String tableLabel() {
        if ("TAKEAWAY".equals(activeOrderType) || activeTableId == null) return "Mang về";
        return bootstrap == null ? "Bàn " + activeTableId : bootstrap.findTableName(activeTableId);
    }

    private String orderingSubtitle() {
        String area = "";
        if (bootstrap != null && activeTableId != null) {
            for (PosMiniModels.TableInfo t : bootstrap.tables) {
                if (t.id == activeTableId) area = bootstrap.findAreaName(t.areaId);
            }
        }
        String elapsed = hasExistingOrder()
                ? OrderDraft.elapsedLabel(activeOrderTime, System.currentTimeMillis())
                : "đơn mới";
        if (area.isEmpty()) return elapsed;
        return elapsed.isEmpty() ? area : area + " · " + elapsed;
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

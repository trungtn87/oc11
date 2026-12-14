package com.oc11.purchase;

import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AdapterView;
import android.widget.AutoCompleteTextView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import android.app.Activity;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.DecimalFormat;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Calendar;
import java.util.HashSet;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {
    private static final String PREFS = "oc11_mobile_prefs";
    private static final String KEY_API_URL = "api_url";
    private static final String KEY_OPEN_LATEST_RECEIPT_DAY = "open_latest_receipt_day";
    private static final DecimalFormat MONEY = new DecimalFormat("#,###");
    private static final int MARKET_BANK_FUND_ID = 1; // BIDV
    private static final int MARKET_CASH_FUND_ID = 3; // Đi chợ
    private static final int RECEIPT_DAYS_PER_PAGE = 20;
    private static final int RECEIPTS_PER_PAGE = 40;

    private LocalStore store;
    private AppUi ui;
    private SharedPreferences prefs;
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private TextView connectionText;
    private TextView pendingText;
    private TextView cacheText;
    private LinearLayout receiptList;
    private LinearLayout stocktakeList;
    private Button syncButton;
    private final Set<String> expandedReceiptDays = new HashSet<>();
    private String latestReceiptDay;
    private int visibleReceiptDays = RECEIPT_DAYS_PER_PAGE;

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private TextView text(String value, float sizeSp, boolean bold) {
        return ui.text(value, sizeSp, bold);
    }

    private Button button(String label) {
        return ui.button(label);
    }

    private View spacer(int heightDp) {
        return ui.space(heightDp);
    }

    private LinearLayout vertical() {
        return ui.column();
    }

    private LinearLayout card() {
        return ui.card();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ui = new AppUi(this);
        store = new LocalStore(this);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        buildHome();
        refreshHome();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (receiptList != null) refreshHome();
    }

    private void buildHome() {
        LinearLayout root = ui.page();
        LinearLayout header = ui.row();
        LinearLayout heading = vertical();
        TextView brand = text("Ốc 11", 16, true);
        brand.setTextColor(AppUi.GREEN);
        heading.addView(brand);
        heading.addView(spacer(4));
        heading.addView(text("Nhập hàng", 28, true));
        header.addView(heading, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button settingsButton = ui.button("Cài đặt", AppUi.BUTTON_QUIET);
        settingsButton.setOnClickListener(v -> showSettings());
        header.addView(settingsButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(header);
        root.addView(spacer(6));
        root.addView(ui.muted("Làm việc offline · Đồng bộ khi bạn bấm"));
        root.addView(spacer(16));

        LinearLayout quickActions = ui.row();
        Button addButton = ui.button("+  Tạo phiếu nhập", AppUi.BUTTON_PRIMARY);
        addButton.setOnClickListener(v -> showReceiptForm(null));
        quickActions.addView(addButton, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));
        Button stocktakeButton = button("Kiểm kho");
        stocktakeButton.setOnClickListener(v ->
                startActivity(new Intent(this, StocktakeActivity.class)));
        LinearLayout.LayoutParams stockActionLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        stockActionLp.setMargins(dp(10), 0, 0, 0);
        quickActions.addView(stocktakeButton, stockActionLp);
        root.addView(quickActions);
        root.addView(spacer(16));

        LinearLayout status = card();
        status.addView(ui.badge("Lưu trên điện thoại", AppUi.GREEN, AppUi.GREEN_SOFT));
        status.addView(spacer(12));
        pendingText = text("", 14, true);
        status.addView(pendingText);
        status.addView(spacer(8));
        connectionText = ui.muted("");
        cacheText = ui.muted("");
        status.addView(connectionText);
        status.addView(spacer(4));
        status.addView(cacheText);
        status.addView(spacer(14));
        syncButton = button("Đồng bộ với máy tính");
        syncButton.setOnClickListener(v -> syncManually());
        status.addView(syncButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(status);
        root.addView(spacer(4));
        root.addView(text("Phiếu nhập", 20, true));
        root.addView(spacer(12));
        receiptList = vertical();
        root.addView(receiptList);
        root.addView(spacer(20));
        root.addView(text("Phiếu kiểm kho", 20, true));
        root.addView(spacer(12));
        stocktakeList = vertical();
        root.addView(stocktakeList);
        ui.setContentView(ui.scroll(root));
    }

    private void refreshHome() {
        int pending = store.pendingCount();
        String updated = store.getCacheUpdatedAt("items");
        String api = prefs.getString(KEY_API_URL, "");
        connectionText.setText(api.isEmpty() ? "Chưa cấu hình máy tính" : "Máy tính: " + api);
        pendingText.setText("Chờ đồng bộ: " + pending + " phiếu nhập · " +
                store.pendingStocktakeCount() + " phiếu kiểm");
        cacheText.setText(updated == null ? "Chưa tải dữ liệu nền" : "Dữ liệu nền: " + updated);

        refreshStocktakeList();
        refreshReceiptList();
    }

    private void refreshReceiptList() {
        receiptList.removeAllViews();
        List<ReceiptHistory.Day> days = ReceiptHistory.group(store.listReceipts());
        if (days.isEmpty()) {
            latestReceiptDay = null;
            expandedReceiptDays.clear();
            receiptList.addView(ui.emptyState("Chưa có phiếu nhập",
                    "Bấm Tạo phiếu nhập để ghi lại lần nhập hàng đầu tiên."));
            return;
        }

        String newest = days.get(0).key;
        if (!newest.equals(latestReceiptDay)) {
            if (prefs.getBoolean(KEY_OPEN_LATEST_RECEIPT_DAY, true)) {
                expandedReceiptDays.add(newest);
            }
            latestReceiptDay = newest;
        }
        JSONArray funds = LocalStore.asArray(store.getCache("fund_accounts"));
        appendReceiptDays(days, funds, 0);
    }

    private void appendReceiptDays(List<ReceiptHistory.Day> days, JSONArray funds, int start) {
        int end = Math.min(days.size(), visibleReceiptDays);
        for (int index = start; index < end; index++) {
            receiptList.addView(receiptDayView(days.get(index), funds));
        }
        if (end < days.size()) {
            Button more = button("Xem ngày cũ hơn");
            more.setOnClickListener(v -> {
                receiptList.removeView(more);
                visibleReceiptDays += RECEIPT_DAYS_PER_PAGE;
                appendReceiptDays(days, funds, end);
            });
            receiptList.addView(more);
        }
    }

    private View receiptDayView(ReceiptHistory.Day day, JSONArray funds) {
        LinearLayout group = vertical();
        LinearLayout summary = card();
        Button header = ui.button("", AppUi.BUTTON_QUIET);
        header.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        header.setPadding(0, dp(4), 0, dp(4));
        summary.addView(header);
        addReceiptAmount(summary, "Tổng chi", day.total, true);
        for (ReceiptHistory.FundTotal fund : day.funds.values()) {
            addReceiptAmount(summary, receiptFundLabel(funds, fund.id, fund.accountType), fund.amount, false);
        }
        group.addView(summary);

        LinearLayout detail = vertical();
        group.addView(detail);
        String label = receiptDayLabel(day.key) + " · " + day.entries.size() + " phiếu";
        showReceiptDay(day, funds, detail, header, label, expandedReceiptDays.contains(day.key));
        header.setOnClickListener(v -> {
            boolean open = !expandedReceiptDays.contains(day.key);
            if (open) expandedReceiptDays.add(day.key);
            else expandedReceiptDays.remove(day.key);
            showReceiptDay(day, funds, detail, header, label, open);
        });
        return group;
    }

    private void showReceiptDay(ReceiptHistory.Day day, JSONArray funds, LinearLayout detail,
                                Button header, String label, boolean open) {
        header.setText((open ? "▾ " : "▸ ") + label);
        header.setContentDescription(label + (open ? ", thu gọn phiếu nhập" : ", mở phiếu nhập"));
        detail.setVisibility(open ? View.VISIBLE : View.GONE);
        if (open && detail.getChildCount() == 0) appendDayReceipts(day, funds, detail, 0);
    }

    private void appendDayReceipts(ReceiptHistory.Day day, JSONArray funds, LinearLayout detail, int start) {
        int end = Math.min(day.entries.size(), start + RECEIPTS_PER_PAGE);
        for (int index = start; index < end; index++) {
            detail.addView(receiptView(day.entries.get(index), funds));
        }
        if (end < day.entries.size()) {
            Button more = button("Xem thêm phiếu trong ngày");
            more.setOnClickListener(v -> {
                detail.removeView(more);
                appendDayReceipts(day, funds, detail, end);
            });
            detail.addView(more);
        }
    }

    private void addReceiptAmount(LinearLayout parent, String label, long total, boolean emphasized) {
        LinearLayout row = ui.row();
        row.setGravity(Gravity.TOP);
        row.addView(text(label, emphasized ? 16 : 14, emphasized), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView amount = text(MONEY.format(total) + " đ", emphasized ? 18 : 15, true);
        amount.setGravity(Gravity.END);
        if (emphasized) amount.setTextColor(AppUi.GREEN);
        LinearLayout.LayoutParams amountParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        amountParams.setMarginStart(dp(8));
        row.addView(amount, amountParams);
        parent.addView(row);
        parent.addView(spacer(4));
    }

    private LinearLayout receiptView(ReceiptHistory.Entry entry, JSONArray funds) {
        LocalStore.PendingReceipt row = entry.receipt;
        LinearLayout c = card();
        addReceiptAmount(c, supplierName(entry.supplierId), entry.amount, true);

        String time = formatReceiptTime(entry.time, "HH:mm");
        if (!time.isEmpty() || row.serverCode != null) {
            c.addView(ui.muted(time + (row.serverCode == null ? "" :
                    (time.isEmpty() ? "" : " · ") + row.serverCode)));
        }
        c.addView(ui.muted(receiptFundLabel(funds, entry.fundId, entry.accountType)));
        c.addView(spacer(8));
        c.addView(syncBadge(row.synced, row.error));
        if (row.error != null) {
            c.addView(spacer(8));
            TextView err = text(row.error, 13, false);
            err.setTextColor(AppUi.ERROR);
            c.addView(err);
        }
        if (row.synced == 0) {
            LinearLayout actions = new LinearLayout(this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            actions.setGravity(Gravity.END);
            actions.setPadding(0, dp(12), 0, 0);

            Button edit = button("Sửa");
            edit.setOnClickListener(v -> showReceiptForm(row));

            Button delete = ui.button("Xóa", AppUi.BUTTON_DANGER);
            delete.setOnClickListener(v -> confirmDelete(row.id));

            actions.addView(edit, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            LinearLayout.LayoutParams deleteLp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            deleteLp.setMargins(dp(10), 0, 0, 0);
            actions.addView(delete, deleteLp);
            c.addView(actions);
        }
        return c;
    }

    private String receiptDayLabel(String day) {
        if (day.isEmpty()) return "Không rõ ngày";
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        Calendar calendar = Calendar.getInstance();
        String today = format.format(calendar.getTime());
        calendar.add(Calendar.DAY_OF_MONTH, -1);
        String yesterday = format.format(calendar.getTime());
        String dateLabel = day.substring(8, 10) + "/" + day.substring(5, 7) + "/" + day.substring(0, 4);
        if (day.equals(today)) return "Hôm nay · " + dateLabel;
        if (day.equals(yesterday)) return "Hôm qua · " + dateLabel;
        return dateLabel;
    }

    private String receiptFundLabel(JSONArray funds, int id, String accountType) {
        if (id == 0) return "Chưa rõ quỹ";

        String name = "Quỹ #" + id;
        if (id == MARKET_CASH_FUND_ID) name = "Đi chợ";
        else if (id == MARKET_BANK_FUND_ID) name = "BIDV";
        for (int i = 0; i < funds.length(); i++) {
            JSONObject fund = funds.optJSONObject(i);
            if (fund == null || fund.optInt("id") != id) continue;
            String cachedName = fund.optString("name").trim();
            if (!cachedName.isEmpty()) name = cachedName;
            if (accountType.isEmpty()) accountType = fund.optString("type");
            break;
        }
        if ("CASH".equals(accountType)) return name + " · Tiền mặt";
        if ("BANK".equals(accountType)) return name + " · Chuyển khoản";
        return name;
    }

    private TextView syncBadge(int synced, String error) {
        if (synced == 1) return ui.badge("Đã đồng bộ", AppUi.GREEN, AppUi.GREEN_SOFT);
        if (error != null) return ui.badge("Lỗi đồng bộ", AppUi.ERROR, AppUi.ERROR_SOFT);
        return ui.badge("Chờ đồng bộ", AppUi.WARNING, AppUi.WARNING_SOFT);
    }

    private void refreshStocktakeList() {
        stocktakeList.removeAllViews();
        List<LocalStore.PendingStocktake> rows = store.listStocktakes();
        if (rows.isEmpty()) {
            stocktakeList.addView(ui.emptyState("Chưa có phiếu kiểm kho",
                    "Mở Kiểm kho để ghi lại số lượng thực tế tại quán."));
            return;
        }
        int shown = 0;
        for (LocalStore.PendingStocktake row : rows) {
            if (shown++ >= 30) break;
            try {
                JSONObject payload = new JSONObject(row.payload);
                JSONArray lines = payload.optJSONArray("items");
                int counted = lines == null ? 0 : lines.length();
                LinearLayout c = card();
                c.addView(text("Kiểm kho · " + counted + " mặt hàng", 17, true));
                c.addView(spacer(8));
                c.addView(ui.muted(formatReceiptTime(row.createdAt) +
                        (row.serverCode == null ? "" : " · " + row.serverCode)));
                c.addView(spacer(10));
                c.addView(syncBadge(row.synced, row.error));
                if (row.error != null) {
                    c.addView(spacer(8));
                    TextView t = text(row.error, 13, false);
                    t.setTextColor(AppUi.ERROR);
                    c.addView(t);
                }
                if (row.synced == 0) {
                    LinearLayout actions = new LinearLayout(this);
                    actions.setOrientation(LinearLayout.HORIZONTAL);
                    actions.setPadding(0, dp(12), 0, 0);
                    Button edit = button("Sửa");
                    edit.setOnClickListener(v -> {
                        Intent intent = new Intent(this, StocktakeActivity.class);
                        intent.putExtra("stocktake_id", row.id);
                        startActivity(intent);
                    });
                    Button delete = ui.button("Xóa", AppUi.BUTTON_DANGER);
                    delete.setOnClickListener(v -> {
                        AlertDialog confirmation = ui.show(ui.dialog("Xóa phiếu kiểm chưa đồng bộ?")
                            .setMessage("Phiếu lưu trên điện thoại sẽ bị xóa. Dữ liệu đã đồng bộ trên máy tính không bị tác động.")
                            .setNegativeButton("Hủy", null)
                            .setPositiveButton("Xóa", (d, w) -> {
                                store.deleteUnsyncedStocktake(row.id);
                                refreshHome();
                            }));
                        ui.styleButton(confirmation.getButton(AlertDialog.BUTTON_POSITIVE), AppUi.BUTTON_DANGER);
                    });
                    actions.addView(edit, new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                    LinearLayout.LayoutParams deleteLp = new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
                    deleteLp.setMargins(dp(10), 0, 0, 0);
                    actions.addView(delete, deleteLp);
                    c.addView(actions);
                }
                stocktakeList.addView(c);
            } catch (Exception ignored) {}
        }
    }

    private void showSettings() {
        LinearLayout form = ui.page();
        form.addView(text("Tùy chỉnh tổng quan", 18, true));
        form.addView(spacer(12));
        Spinner layout = new Spinner(this, Spinner.MODE_DROPDOWN);
        layout.setAdapter(ui.choices(Arrays.asList("Mở ngày mới nhất", "Thu gọn tất cả")));
        boolean wasOpen = prefs.getBoolean(KEY_OPEN_LATEST_RECEIPT_DAY, true);
        layout.setSelection(wasOpen ? 0 : 1);
        ui.field(form, "Bố cục phiếu nhập", layout);
        form.addView(ui.muted("Tổng chi từng quỹ vẫn hiển thị khi thu gọn. Chạm vào ngày để mở các phiếu."));
        form.addView(spacer(16));
        form.addView(ui.divider());
        form.addView(spacer(16));

        form.addView(text("Kết nối máy tính", 18, true));
        form.addView(spacer(8));
        form.addView(ui.muted("Nhập địa chỉ hiển thị trên máy tính Ốc 11. " +
                "Địa chỉ này chỉ được dùng khi bạn bấm Đồng bộ."));
        form.addView(spacer(12));
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint("Ví dụ: http://192.168.1.50:8000");
        input.setText(prefs.getString(KEY_API_URL, ""));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        ui.field(form, "Địa chỉ máy tính", input);

        ui.show(ui.dialog("Cài đặt")
                .setView(ui.scroll(form))
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Lưu", (d, w) -> {
                    boolean openLatestDay = layout.getSelectedItemPosition() == 0;
                    String value = ApiClient.normalizeBaseUrl(input.getText().toString());
                    prefs.edit()
                            .putString(KEY_API_URL, value)
                            .putBoolean(KEY_OPEN_LATEST_RECEIPT_DAY, openLatestDay)
                            .apply();
                    if (openLatestDay != wasOpen) {
                        expandedReceiptDays.clear();
                        latestReceiptDay = null;
                    }
                    refreshHome();
                }));
    }

    private void confirmDelete(long id) {
        AlertDialog confirmation = ui.show(ui.dialog("Xóa phiếu chưa đồng bộ?")
                .setMessage("Phiếu chỉ đang nằm trên điện thoại nên có thể xóa an toàn.")
                .setNegativeButton("Không", null)
                .setPositiveButton("Xóa", (d, w) -> {
                    store.deleteUnsynced(id);
                    refreshHome();
                }));
        ui.styleButton(confirmation.getButton(AlertDialog.BUTTON_POSITIVE), AppUi.BUTTON_DANGER);
    }

    private void syncManually() {
        String baseUrl = prefs.getString(KEY_API_URL, "").trim();
        if (baseUrl.isEmpty()) {
            Toast.makeText(this, "Hãy cấu hình địa chỉ máy tính trước.", Toast.LENGTH_LONG).show();
            showSettings();
            return;
        }

        syncButton.setEnabled(false);
        syncButton.setText("Đang đồng bộ…");

        io.execute(() -> {
            int uploaded = 0;
            int failed = 0;
            int uploadedStocktakes = 0;
            int failedStocktakes = 0;
            String fatal = null;
            try {
                JSONObject health = ApiClient.getObject(baseUrl, "/api/health");
                if (!"ok".equalsIgnoreCase(health.optString("status"))) {
                    throw new Exception("API máy tính không sẵn sàng.");
                }

                for (LocalStore.PendingReceipt row : store.listUnsynced()) {
                    try {
                        JSONObject response = ApiClient.postObject(
                                baseUrl, "/api/purchase-receipts", new JSONObject(row.payload));
                        store.markSynced(row.id, response.optString("receipt_code", null));
                        uploaded++;
                    } catch (Exception ex) {
                        store.markError(row.id, ex.getMessage());
                        failed++;
                    }
                }

                // Send purchases first. Counts based on stale stock must then
                // conflict safely instead of silently overwriting purchases.
                for (LocalStore.PendingStocktake row : store.listUnsyncedStocktakes()) {
                    try {
                        JSONObject response = ApiClient.postObject(
                                baseUrl, "/api/inventory/adjustments/batch",
                                new JSONObject(row.payload));
                        store.markStocktakeSynced(
                                row.id, response.optString("adjustment_code", null));
                        uploadedStocktakes++;
                    } catch (Exception ex) {
                        store.markStocktakeError(row.id, ex.getMessage());
                        failedStocktakes++;
                    }
                }

                // Fetch the whole snapshot before changing any offline cache.
                // Most importantly, latest purchase prices do NOT depend on
                // availability of stock movement snapshots.
                JSONArray latestSuppliers = ApiClient.getArray(baseUrl, "/api/suppliers");
                JSONArray latestItems = ApiClient.getArray(baseUrl, "/api/items");
                JSONArray latestFunds = ApiClient.getArray(baseUrl, "/api/fund-accounts");
                JSONArray latestGroups = ApiClient.getArray(baseUrl, "/api/item-groups");
                JSONArray latestStock = ApiClient.getArray(baseUrl, "/api/inventory/stock");
                JSONArray latestPurchaseDefaults = ApiClient.getArray(
                        baseUrl, "/api/items/purchase-defaults");

                String stamp = nowDisplay();
                store.putCache("suppliers", latestSuppliers.toString(), stamp);
                store.putCache("items", latestItems.toString(), stamp);
                store.putCache("fund_accounts", latestFunds.toString(), stamp);
                store.putCache("item_groups", latestGroups.toString(), stamp);
                store.putCache("inventory", latestStock.toString(), stamp);
                store.putCache("purchase_defaults", latestPurchaseDefaults.toString(), stamp);
            } catch (Exception ex) {
                fatal = ex.getMessage();
            }

            final int okCount = uploaded;
            final int failCount = failed;
            final int stockOkCount = uploadedStocktakes;
            final int stockFailCount = failedStocktakes;
            final String fatalMessage = fatal;
            runOnUiThread(() -> {
                syncButton.setEnabled(true);
                syncButton.setText("Đồng bộ với máy tính");
                refreshHome();
                if (fatalMessage != null) {
                    Toast.makeText(this, "Không đồng bộ được: " + fatalMessage, Toast.LENGTH_LONG).show();
                } else {
                    String msg = "Đồng bộ: " + okCount + " phiếu nhập, " +
                            stockOkCount + " phiếu kiểm";
                    if (failCount + stockFailCount > 0) {
                        msg += ", lỗi " + (failCount + stockFailCount);
                    }
                    Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
                }
            });
        });
    }

    private void showReceiptForm(LocalStore.PendingReceipt editing) {
        JSONArray suppliers = LocalStore.asArray(store.getCache("suppliers"));
        JSONArray items = LocalStore.asArray(store.getCache("items"));
        JSONArray funds = LocalStore.asArray(store.getCache("fund_accounts"));

        if (suppliers.length() == 0 || items.length() == 0 || funds.length() == 0) {
            ui.show(ui.dialog("Chưa có dữ liệu nền")
                    .setMessage("Lần đầu dùng app cần bấm Đồng bộ một lần để tải nhà cung cấp, hàng hóa và quỹ/tài khoản. Sau đó có thể nhập hàng hoàn toàn offline.")
                    .setPositiveButton("Đã hiểu", null));
            return;
        }

        JSONObject existing = null;
        if (editing != null) {
            try { existing = new JSONObject(editing.payload); } catch (Exception ignored) {}
        }

        LinearLayout form = ui.page();
        form.addView(ui.muted("Phiếu lưu trên điện thoại. Đồng bộ sau khi nhập xong."));
        form.addView(spacer(16));
        LinearLayout purchaseInfo = card();
        Spinner supplierSpinner = new Spinner(this);
        List<String> supplierNames = new ArrayList<>();
        List<Integer> supplierIds = new ArrayList<>();
        for (int i = 0; i < suppliers.length(); i++) {
            JSONObject s = suppliers.optJSONObject(i);
            if (s == null) continue;
            supplierNames.add(s.optString("name"));
            supplierIds.add(s.optInt("id"));
        }
        supplierSpinner.setAdapter(ui.choices(supplierNames));
        ui.field(purchaseInfo, "Nhà cung cấp", supplierSpinner);
        purchaseInfo.addView(ui.label("Thanh toán"));
        purchaseInfo.addView(spacer(8));

        LinearLayout paymentRow = new LinearLayout(this);
        paymentRow.setOrientation(LinearLayout.HORIZONTAL);
        Button cashButton = button("Tiền mặt\nĐi chợ");
        Button bankButton = button("Chuyển khoản\nBIDV");
        cashButton.setTextSize(14);
        bankButton.setTextSize(14);
        paymentRow.addView(cashButton, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        LinearLayout.LayoutParams bankLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        bankLp.setMargins(dp(10), 0, 0, 0);
        paymentRow.addView(bankButton, bankLp);
        purchaseInfo.addView(paymentRow);
        form.addView(purchaseInfo);

        final String[] paymentType = new String[]{"CASH"};
        Runnable refreshPaymentButtons = () -> {
            boolean cash = "CASH".equals(paymentType[0]);
            cashButton.setEnabled(!cash);
            bankButton.setEnabled(cash);
            cashButton.setSelected(cash);
            bankButton.setSelected(!cash);
            cashButton.setText(cash ? "Tiền mặt\n✓ Đi chợ" : "Tiền mặt\nĐi chợ");
            bankButton.setText(!cash ? "Chuyển khoản\n✓ BIDV" : "Chuyển khoản\nBIDV");
        };
        cashButton.setOnClickListener(v -> {
            paymentType[0] = "CASH";
            refreshPaymentButtons.run();
        });
        bankButton.setOnClickListener(v -> {
            paymentType[0] = "BANK";
            refreshPaymentButtons.run();
        });

        form.addView(spacer(12));

        final JSONArray lines = new JSONArray();
        if (existing != null) {
            JSONArray src = existing.optJSONArray("items");
            if (src != null) {
                for (int i = 0; i < src.length(); i++) {
                    JSONObject line = src.optJSONObject(i);
                    if (line != null) lines.put(copyJson(line));
                }
            }
            JSONObject oldPayment = existing.optJSONObject("payment");
            if (oldPayment != null && "BANK".equals(oldPayment.optString("account_type"))) {
                paymentType[0] = "BANK";
            }
        }
        refreshPaymentButtons.run();

        LinearLayout goodsHeader = new LinearLayout(this);
        goodsHeader.setOrientation(LinearLayout.HORIZONTAL);
        goodsHeader.setGravity(Gravity.CENTER_VERTICAL);
        TextView goodsTitle = text("Hàng hóa", 18, true);
        TextView goodsCount = text("", 13, false);
        goodsCount.setGravity(Gravity.END);
        goodsCount.setTextColor(AppUi.MUTED);
        goodsHeader.addView(goodsTitle, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        goodsHeader.addView(goodsCount);
        form.addView(goodsHeader);
        form.addView(spacer(12));

        LinearLayout linesBox = vertical();

        Button addLine = button("+ Thêm hàng hóa");
        form.addView(addLine, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        form.addView(spacer(12));
        form.addView(linesBox);
        form.addView(spacer(20));

        LinearLayout totalRow = card();
        TextView totalLabel = ui.muted("Tổng tiền thanh toán");
        TextView totalText = text("0 đ", 28, true);
        totalText.setTextColor(AppUi.GREEN);
        totalRow.addView(totalLabel);
        totalRow.addView(spacer(4));
        totalRow.addView(totalText);
        form.addView(totalRow);

        final Runnable[] refreshLines = new Runnable[1];
        refreshLines[0] = () -> {
            renderLines(linesBox, lines, items, refreshLines[0]);
            goodsCount.setText(lines.length() + " mặt hàng");
            long total = 0;
            for (int i = 0; i < lines.length(); i++) {
                JSONObject line = lines.optJSONObject(i);
                if (line != null) {
                    total += Math.round(
                            line.optDouble("quantity", 0) *
                            line.optLong("unit_price", 0)
                    );
                }
            }
            totalText.setText(MONEY.format(total) + " đ");
        };
        addLine.setOnClickListener(v -> showLineDialog(items, lines, refreshLines[0]));

        if (existing != null) {
            selectId(supplierSpinner, supplierIds, existing.optInt("supplier_id"));
        }
        refreshLines[0].run();

        ScrollView sc = ui.scroll(form);

        JSONObject finalExisting = existing;
        AlertDialog dialog = ui.dialog(editing == null ? "Tạo phiếu nhập" : "Sửa phiếu nhập")
                .setView(sc)
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Lưu phiếu", null)
                .create();

        dialog.setOnShowListener(x -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            try {
                if (lines.length() == 0) throw new Exception("Chưa có hàng hóa.");
                if (supplierSpinner.getSelectedItemPosition() < 0) {
                    throw new Exception("Chưa chọn nhà cung cấp.");
                }

                JSONObject fund = findFixedMarketFund(funds, paymentType[0]);
                if (fund == null) {
                    if ("CASH".equals(paymentType[0])) {
                        throw new Exception("Không tìm thấy quỹ Đi chợ (ID 3). Hãy bấm Đồng bộ lại dữ liệu.");
                    }
                    throw new Exception("Không tìm thấy tài khoản BIDV (ID 1). Hãy bấm Đồng bộ lại dữ liệu.");
                }

                JSONObject payload = finalExisting == null
                        ? new JSONObject()
                        : copyJson(finalExisting);
                if (!payload.has("client_sync_id")) {
                    payload.put("client_sync_id", UUID.randomUUID().toString());
                }
                payload.put(
                        "supplier_id",
                        supplierIds.get(supplierSpinner.getSelectedItemPosition())
                );
                if (!payload.has("receipt_time") || editing == null) {
                    payload.put("receipt_time", nowIso());
                }
                payload.put("description", JSONObject.NULL);
                payload.put("shipping_fee", 0);
                payload.put("replaces_receipt_id", JSONObject.NULL);
                payload.put("items", lines);
                payload.put("payment_status", "PAID");

                JSONObject pay = new JSONObject();
                pay.put("account_type", paymentType[0]);
                pay.put("fund_account_id", fund.optInt("id"));
                payload.put("payment", pay);

                if (editing == null) store.saveReceipt(payload, nowIso());
                else store.updateReceipt(editing.id, payload);

                dialog.dismiss();
                refreshHome();
                Toast.makeText(
                        this,
                        "Đã lưu trên điện thoại. Chưa gửi lên máy tính.",
                        Toast.LENGTH_SHORT
                ).show();
            } catch (Exception ex) {
                Toast.makeText(this, ex.getMessage(), Toast.LENGTH_LONG).show();
            }
        }));
        dialog.show();
        ui.styleDialog(dialog);
    }

    private void renderLines(LinearLayout box, JSONArray lines, JSONArray items, Runnable afterChange) {
        box.removeAllViews();
        if (lines.length() == 0) {
            box.addView(ui.muted("Chưa có hàng hóa. Thêm mặt hàng để ghi số lượng và đơn giá."));
        }
        for (int i = 0; i < lines.length(); i++) {
            JSONObject line = lines.optJSONObject(i);
            if (line == null) continue;
            int index = i;

            LinearLayout row = card();
            LinearLayout lineHeader = ui.row();

            String itemName = itemName(items, line.optInt("item_id"));
            String unitName = unitName(items, line.optInt("item_id"), line.optInt("unit_id"));
            double qty = line.optDouble("quantity", 0);
            long price = line.optLong("unit_price", 0);
            long lineTotal = Math.round(qty * price);

            lineHeader.addView(text(itemName, 16, true), new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            Button remove = ui.button("Bỏ", AppUi.BUTTON_DANGER);
            remove.setContentDescription("Bỏ " + itemName + " khỏi phiếu nhập");
            remove.setOnClickListener(v -> {
                JSONArray next = new JSONArray();
                for (int j = 0; j < lines.length(); j++) if (j != index) next.put(lines.opt(j));
                while (lines.length() > 0) lines.remove(lines.length() - 1);
                for (int j = 0; j < next.length(); j++) lines.put(next.opt(j));
                afterChange.run();
            });
            LinearLayout.LayoutParams removeLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            removeLp.setMargins(dp(8), 0, 0, 0);
            lineHeader.addView(remove, removeLp);
            row.addView(lineHeader);
            row.addView(spacer(6));
            row.addView(ui.muted(trimNumber(qty) + " " + unitName + " × " + MONEY.format(price) + " đ"));
            row.addView(spacer(6));
            TextView amount = text(MONEY.format(lineTotal) + " đ", 18, true);
            amount.setTextColor(AppUi.GREEN);
            row.addView(amount);
            box.addView(row);
        }
    }

    private void showLineDialog(JSONArray items, JSONArray lines, Runnable afterAdd) {
        JSONArray inventory = LocalStore.asArray(store.getCache("inventory"));
        JSONArray purchaseDefaults = LocalStore.asArray(store.getCache("purchase_defaults"));

        LinearLayout form = ui.page();
        AutoCompleteTextView itemInput = new AutoCompleteTextView(this);
        itemInput.setSingleLine(true);
        itemInput.setHint("Gõ tên hàng hóa...");
        itemInput.setThreshold(0);
        List<String> itemNames = new ArrayList<>();
        List<JSONObject> activeItems = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null || !it.optBoolean("is_active", true)) continue;
            activeItems.add(it);
            itemNames.add(it.optString("name"));
        }
        itemInput.setAdapter(ui.choices(itemNames));
        itemInput.setOnClickListener(v -> itemInput.showDropDown());
        ui.field(form, "Tên hàng hóa", itemInput);

        TextView info = ui.muted("");
        LinearLayout priceInfo = card();
        priceInfo.addView(info);
        form.addView(priceInfo);

        Spinner unitSpinner = new Spinner(this);
        ui.field(form, "Đơn vị nhập", unitSpinner);

        EditText qty = new EditText(this);
        qty.setHint("Ví dụ: 2,5");
        qty.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL);
        ui.field(form, "Số lượng", qty);

        EditText price = new EditText(this);
        price.setHint("Nhập đơn giá");
        price.setInputType(InputType.TYPE_CLASS_NUMBER);
        ui.field(form, "Đơn giá (đ)", price);

        final List<Integer> unitIds = new ArrayList<>();
        final JSONObject[] selectedItem = new JSONObject[]{null};
        // Spinner emits delayed selection callbacks when the adapter changes.
        // Suppress duplicate callbacks so a user-edited price is not overwritten.
        final int[] appliedItemId = new int[]{-1};
        final int[] appliedUnitId = new int[]{-1};

        Runnable refreshItem = () -> {
            JSONObject item = selectedItem[0];
            unitIds.clear();
            if (item == null) {
                unitSpinner.setAdapter(ui.choices(new ArrayList<String>()));
                info.setText("Gõ tên hàng hóa rồi chọn trong danh sách.");
                appliedItemId[0] = -1;
                appliedUnitId[0] = -1;
                price.setText("");
                return;
            }

            List<String> unitNames = new ArrayList<>();
            JSONArray conversions = item.optJSONArray("conversions");
            if (conversions != null) {
                for (int i = 0; i < conversions.length(); i++) {
                    JSONObject c = conversions.optJSONObject(i);
                    if (c == null || !c.optBoolean("is_active", true)) continue;
                    unitIds.add(c.optInt("unit_id"));
                    unitNames.add(c.optString("unit_name"));
                }
            }
            unitSpinner.setAdapter(ui.choices(unitNames));

            int preferredUnitId = item.optInt("default_unit_id", -1);
            int idx = unitIds.indexOf(preferredUnitId);
            if (idx < 0) idx = unitIds.indexOf(item.optInt("smallest_unit_id", -1));
            if (idx < 0 && !unitIds.isEmpty()) idx = 0;
            if (idx >= 0) unitSpinner.setSelection(idx);

            int itemId = item.optInt("id");
            JSONObject stock = findInventory(inventory, itemId);
            JSONObject purchaseDefault = findInventory(purchaseDefaults, itemId);
            if (idx >= 0) {
                int unitId = unitIds.get(idx);
                Long suggested = suggestedPurchasePrice(item, purchaseDefault, stock, unitId);
                price.setText(suggested == null ? "" : String.valueOf(suggested));
                info.setText(purchasePriceHint(
                        stock, purchaseDefault, suggested, unitNames.get(idx)));
                appliedItemId[0] = itemId;
                appliedUnitId[0] = unitId;
            } else {
                price.setText("");
                info.setText("Mặt hàng chưa có đơn vị nhập hợp lệ.");
                appliedItemId[0] = itemId;
                appliedUnitId[0] = -1;
            }
        };

        // Selecting another unit must update the suggested price to match it.
        // Never copy a price for a case/carton into a gram/piece price field.
        unitSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                JSONObject item = selectedItem[0];
                if (item == null || position < 0 || position >= unitIds.size()) return;
                int itemId = item.optInt("id");
                int unitId = unitIds.get(position);
                if (appliedItemId[0] == itemId && appliedUnitId[0] == unitId) {
                    return; // already filled for this item/unit; preserve manual edits
                }
                appliedItemId[0] = itemId;
                appliedUnitId[0] = unitId;
                JSONObject stock = findInventory(inventory, itemId);
                JSONObject purchaseDefault = findInventory(purchaseDefaults, itemId);
                Long suggested = suggestedPurchasePrice(item, purchaseDefault, stock, unitId);
                price.setText(suggested == null ? "" : String.valueOf(suggested));
                info.setText(purchasePriceHint(
                        stock, purchaseDefault, suggested,
                        String.valueOf(parent.getItemAtPosition(position))));
            }

            @Override
            public void onNothingSelected(AdapterView<?> parent) {}
        });

        itemInput.setOnItemClickListener((parent, view, position, id) -> {
            String chosenName = String.valueOf(parent.getItemAtPosition(position));
            selectedItem[0] = findItemByName(activeItems, chosenName);
            refreshItem.run();
        });

        itemInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                JSONObject exact = findItemByName(activeItems, s.toString().trim());
                JSONObject chosen = selectedItem[0];
                if (exact == null && chosen != null) {
                    selectedItem[0] = null;
                    refreshItem.run();
                } else if (exact != null
                        && (chosen == null || chosen.optInt("id") != exact.optInt("id"))) {
                    // Typing the complete item name also triggers default unit/price.
                    selectedItem[0] = exact;
                    refreshItem.run();
                }
            }
            @Override public void afterTextChanged(Editable s) {}
        });

        refreshItem.run();

        AlertDialog dialog = ui.dialog("Thêm hàng hóa")
                .setView(ui.scroll(form))
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Thêm vào phiếu", null)
                .create();

        dialog.setOnShowListener(x -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            try {
                if (activeItems.isEmpty()) throw new Exception("Không có hàng hóa.");
                JSONObject item = selectedItem[0];
                if (item == null) {
                    item = findItemByName(activeItems, itemInput.getText().toString());
                    selectedItem[0] = item;
                    if (item != null) refreshItem.run();
                }
                if (item == null) throw new Exception("Hãy chọn hàng hóa trong danh sách gợi ý.");
                if (unitIds.isEmpty() || unitSpinner.getSelectedItemPosition() < 0) throw new Exception("Hàng hóa chưa có đơn vị nhập.");
                double q = Double.parseDouble(qty.getText().toString().trim().replace(",", "."));
                if (q <= 0) throw new Exception("Số lượng phải lớn hơn 0.");
                if (price.getText().toString().trim().isEmpty()) {
                    throw new Exception("Hãy nhập giá cho mặt hàng chưa có lịch sử nhập.");
                }
                long p = parseLong(price.getText().toString());
                JSONObject line = new JSONObject();
                line.put("item_id", item.optInt("id"));
                line.put("unit_id", unitIds.get(unitSpinner.getSelectedItemPosition()));
                line.put("quantity", q);
                line.put("unit_price", p);
                line.put("note", JSONObject.NULL);
                lines.put(line);
                dialog.dismiss();
                afterAdd.run();
            } catch (Exception ex) {
                Toast.makeText(this, "Kiểm tra lại số lượng / đơn giá.", Toast.LENGTH_LONG).show();
            }
        }));
        dialog.show();
        ui.styleDialog(dialog);
    }

    private Long suggestedPurchasePrice(
            JSONObject item,
            JSONObject purchaseDefault,
            JSONObject stock,
            int unitId) {
        if (purchaseDefault != null) {
            JSONArray prices = purchaseDefault.optJSONArray("unit_prices");
            if (prices == null) return null;
            for (int i = 0; i < prices.length(); i++) {
                JSONObject row = prices.optJSONObject(i);
                if (row != null && row.optInt("unit_id") == unitId
                        && row.has("suggested_unit_price")
                        && !row.isNull("suggested_unit_price")) {
                    return row.optLong("suggested_unit_price");
                }
            }
            return null; // Real lack of history, not stale inventory cache.
        }
        // Compatibility with an old local cache before the first new sync.
        return suggestedPurchasePrice(item, stock, unitId);
    }

    private String purchasePriceHint(
            JSONObject stock,
            JSONObject purchaseDefault,
            Long suggested,
            String unitName) {
        String msg = stock == null
                ? "Chưa có dữ liệu tồn"
                : "Tồn trước: " +
                  trimNumber(stock.optDouble("stock_quantity", 0)) + " " +
                  stock.optString("smallest_unit_name");
        if (suggested == null) {
            return msg + (purchaseDefault == null
                    ? " • Bấm Đồng bộ để tải giá nhập gần nhất"
                    : " • Chưa có giá nhập gần nhất, hãy nhập tay");
        }
        msg += " • Giá nhập gần nhất: " + MONEY.format(suggested) + " đ / " + unitName;
        if (purchaseDefault != null) {
            String receipt = purchaseDefault.optString("last_purchase_receipt_code", "");
            if (!receipt.isEmpty()) msg += " (" + receipt + ")";
        } else {
            msg += " • Cần đồng bộ giá mới";
        }
        return msg;
    }

    private Long suggestedPurchasePrice(JSONObject item, JSONObject stock, int unitId) {
        if (stock == null || stock.isNull("last_purchase_unit_price")
                || !stock.has("last_purchase_unit_price")) return null;

        if (stock.optInt("last_purchase_unit_id", -1) == unitId) {
            return stock.optLong("last_purchase_unit_price");
        }

        // Normalize from the saved conversion of the previous purchase and
        // convert to the CURRENT conversion of the selected item/unit.
        if (stock.isNull("last_purchase_price_per_smallest_unit")
                || !stock.has("last_purchase_price_per_smallest_unit")) return null;
        double smallestUnitPrice = stock.optDouble("last_purchase_price_per_smallest_unit", Double.NaN);
        JSONArray conversions = item.optJSONArray("conversions");
        if (conversions == null) return null;
        for (int i = 0; i < conversions.length(); i++) {
            JSONObject conversion = conversions.optJSONObject(i);
            if (conversion == null || !conversion.optBoolean("is_active", true)
                    || conversion.optInt("unit_id") != unitId) continue;
            double factor = conversion.optDouble("quantity_in_smallest_unit", 0);
            double suggested = smallestUnitPrice * factor;
            if (!Double.isFinite(suggested) || suggested < 0 || suggested > Long.MAX_VALUE) {
                return null;
            }
            return Math.round(suggested);
        }
        return null;
    }

    private JSONObject findFixedMarketFund(JSONArray funds, String type) {
        int targetId = "CASH".equals(type)
                ? MARKET_CASH_FUND_ID
                : MARKET_BANK_FUND_ID;

        for (int i = 0; i < funds.length(); i++) {
            JSONObject fund = funds.optJSONObject(i);
            if (fund == null) continue;
            if (fund.optInt("id") != targetId) continue;
            if (!type.equals(fund.optString("type"))) return null;
            if (!fund.optBoolean("is_active", true)) return null;
            return fund;
        }
        return null;
    }

    private JSONObject findItemByName(List<JSONObject> items, String name) {
        String wanted = name == null ? "" : name.trim();
        for (JSONObject item : items) {
            if (item.optString("name").equalsIgnoreCase(wanted)) return item;
        }
        return null;
    }

    private JSONObject findInventory(JSONArray inventory, int itemId) {
        for (int i = 0; i < inventory.length(); i++) {
            JSONObject row = inventory.optJSONObject(i);
            if (row != null && row.optInt("item_id") == itemId) return row;
        }
        return null;
    }

    private String supplierName(int id) {
        JSONArray arr = LocalStore.asArray(store.getCache("suppliers"));
        for (int i = 0; i < arr.length(); i++) {
            JSONObject s = arr.optJSONObject(i);
            if (s != null && s.optInt("id") == id) return s.optString("name");
        }
        return "Nhà cung cấp #" + id;
    }

    private String itemName(JSONArray items, int id) {
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it != null && it.optInt("id") == id) return it.optString("name");
        }
        return "Hàng #" + id;
    }

    private String unitName(JSONArray items, int itemId, int unitId) {
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null || it.optInt("id") != itemId) continue;
            JSONArray a = it.optJSONArray("conversions");
            if (a == null) break;
            for (int j = 0; j < a.length(); j++) {
                JSONObject c = a.optJSONObject(j);
                if (c != null && c.optInt("unit_id") == unitId) return c.optString("unit_name");
            }
        }
        return "";
    }

    private static JSONObject copyJson(JSONObject source) {
        try { return new JSONObject(source.toString()); }
        catch (Exception e) { return new JSONObject(); }
    }

    private static long parseLong(String value) {
        String s = value == null ? "" : value.replace(".", "").replace(",", "").replace(" ", "").trim();
        if (s.isEmpty()) return 0;
        return Long.parseLong(s);
    }

    private static String nowIso() {
        return new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).format(new Date());
    }

    private static String nowDisplay() {
        return new SimpleDateFormat("dd/MM HH:mm", Locale.getDefault()).format(new Date());
    }

    private static String formatReceiptTime(String iso) {
        return formatReceiptTime(iso, "dd/MM/yyyy HH:mm");
    }

    private static String formatReceiptTime(String iso, String pattern) {
        if (iso == null || iso.length() < 10) return iso == null ? "" : iso;
        try {
            Date d = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse(iso);
            return new SimpleDateFormat(pattern, Locale.getDefault()).format(d);
        } catch (Exception e) {
            return iso;
        }
    }

    private static String trimNumber(double value) {
        if (Math.abs(value - Math.rint(value)) < 1e-9) return String.valueOf((long) Math.rint(value));
        return new DecimalFormat("0.###").format(value);
    }

    private static void selectId(Spinner spinner, List<Integer> ids, int id) {
        int index = ids.indexOf(id);
        if (index >= 0) spinner.setSelection(index);
    }
}

package com.oc11.purchase;

import android.app.AlertDialog;
import android.Manifest;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.Settings;
import com.google.zxing.client.android.Intents;
import com.journeyapps.barcodescanner.CaptureActivity;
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
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.function.IntConsumer;

public class MainActivity extends Activity {
    private static final String PREFS = "oc11_mobile_prefs";
    private static final String KEY_OPEN_LATEST_RECEIPT_DAY = "open_latest_receipt_day";
    private static final DecimalFormat MONEY = new DecimalFormat("#,###");
    private static final int RECEIPT_DAYS_PER_PAGE = 20;
    private static final int RECEIPTS_PER_PAGE = 40;

    private LocalStore store;
    private AppUi ui;
    private SharedPreferences prefs;

    private TextView connectionText;
    private TextView pendingText;
    private TextView cacheText;
    private TextView stocktakeActionBadge;
    private LinearLayout pendingSection;
    private LinearLayout pendingList;
    private LinearLayout receiptList;
    private LinearLayout stocktakeList;
    private LinearLayout transferList;
    private Button syncButton, retryScan;
    private final Set<String> expandedReceiptDays = new HashSet<>();
    private Map<Integer, String> receiptSuppliers;
    private String latestReceiptDay;
    private int visibleReceiptDays = RECEIPT_DAYS_PER_PAGE;
    private AlertDialog receiptDialog, lineDialog;
    private Consumer<Bundle> saveReceiptDraft, saveLineDraft;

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
        Bundle draft = savedInstanceState == null ? null : savedInstanceState.getBundle("receipt");
        if (draft != null && canStartForm()) {
            long id = draft.getLong("editingId");
            if (id == 0) {
                showReceiptForm(null, draft);
            } else {
                for (LocalStore.PendingReceipt row : store.listUnsynced()) {
                    if (row.id == id && row.synced == LocalStore.READY) {
                        showReceiptForm(row, draft);
                        return;
                    }
                }
                Toast.makeText(this, "Phiếu nhập không còn có thể sửa.", Toast.LENGTH_LONG).show();
            }
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (receiptDialog != null && receiptDialog.isShowing()) {
            Bundle draft = new Bundle();
            saveReceiptDraft.accept(draft);
            if (lineDialog != null && lineDialog.isShowing()) {
                Bundle line = new Bundle();
                saveLineDraft.accept(line);
                draft.putBundle("line", line);
            }
            state.putBundle("receipt", draft);
        }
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
        addButton.setOnClickListener(v -> { if (canStartForm()) showReceiptForm(null); });
        quickActions.addView(addButton, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));

        android.widget.FrameLayout stockWrap = new android.widget.FrameLayout(this);
        Button stocktakeButton = button("Kiểm kho");
        stocktakeButton.setOnClickListener(v -> {
            if (canStartForm()) startActivity(new Intent(this, StocktakeActivity.class));
        });
        stockWrap.addView(stocktakeButton, new android.widget.FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        stocktakeActionBadge = ui.badge("0", android.graphics.Color.WHITE, AppUi.ERROR);
        stocktakeActionBadge.setPadding(dp(7), dp(2), dp(7), dp(2));
        stocktakeActionBadge.setTextSize(11);
        stocktakeActionBadge.setVisibility(View.GONE);
        android.widget.FrameLayout.LayoutParams badgeLp = new android.widget.FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP | Gravity.END);
        badgeLp.setMargins(0, dp(-4), dp(-4), 0);
        stockWrap.addView(stocktakeActionBadge, badgeLp);
        stockWrap.setClipChildren(false);
        stockWrap.setClipToPadding(false);
        LinearLayout.LayoutParams stockActionLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        stockActionLp.setMargins(dp(10), 0, 0, 0);
        quickActions.setClipChildren(false);
        quickActions.addView(stockWrap, stockActionLp);
        root.setClipChildren(false);
        root.addView(quickActions);
        root.addView(spacer(10));
        Button transferButton = button("Chuyển tiền đi chợ");
        transferButton.setOnClickListener(v -> {
            if (canStartForm()) showMarketTransferForm(null);
        });
        root.addView(transferButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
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
        retryScan = ui.button("Quét lại mã PC", AppUi.BUTTON_QUIET);
        retryScan.setOnClickListener(v -> scanPc());
        status.addView(retryScan);
        Button history = ui.button("Xem lịch sử", AppUi.BUTTON_QUIET);
        history.setOnClickListener(v -> showHistory());
        status.addView(history);
        root.addView(status);

        // Prominent pending sync queue above receipt history so conflicts are never buried.
        pendingSection = vertical();
        pendingSection.setVisibility(View.GONE);
        LinearLayout pendingHead = ui.row();
        pendingHead.addView(text("Cần đồng bộ", 20, true), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button viewAllPending = ui.button("Xem tất cả ›", AppUi.BUTTON_QUIET);
        viewAllPending.setPadding(dp(8), dp(6), dp(4), dp(6));
        viewAllPending.setOnClickListener(v -> {
            if (!canStartForm()) return;
            Intent intent = new Intent(this, StocktakeActivity.class);
            intent.putExtra(StocktakeActivity.EXTRA_INITIAL_TAB, StocktakeActivity.TAB_PENDING);
            startActivity(intent);
        });
        pendingHead.addView(viewAllPending, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        pendingSection.addView(pendingHead);
        pendingSection.addView(spacer(8));
        pendingList = vertical();
        pendingSection.addView(pendingList);
        pendingSection.addView(spacer(12));
        root.addView(pendingSection);

        root.addView(spacer(4));
        root.addView(text("Phiếu nhập", 20, true));
        root.addView(spacer(12));
        receiptList = vertical();
        root.addView(receiptList);
        root.addView(spacer(20));
        LinearLayout stockHead = ui.row();
        stockHead.addView(text("Phiếu kiểm kho", 20, true), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button openStockHistory = ui.button("Quản lý ›", AppUi.BUTTON_QUIET);
        openStockHistory.setPadding(dp(8), dp(6), dp(4), dp(6));
        openStockHistory.setOnClickListener(v -> {
            if (!canStartForm()) return;
            Intent intent = new Intent(this, StocktakeActivity.class);
            intent.putExtra(StocktakeActivity.EXTRA_INITIAL_TAB, StocktakeActivity.TAB_PENDING);
            startActivity(intent);
        });
        stockHead.addView(openStockHistory, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(stockHead);
        root.addView(spacer(12));
        stocktakeList = vertical();
        root.addView(stocktakeList);
        root.addView(spacer(20));
        root.addView(text("Chuyển tiền đi chợ", 20, true));
        root.addView(spacer(12));
        transferList = vertical();
        root.addView(transferList);
        ui.setContentView(ui.scroll(root));
    }

    private void refreshHome() {
        int pending = store.pendingCount();
        int pendingStock = store.pendingStocktakeCount();
        int pendingTransfer = store.pendingTransferCount();
        int actionStock = store.actionNeededStocktakeCount();
        String updated = store.getCacheUpdatedAt("items");
        SharedPreferences pc = SyncRun.prefs(this);
        boolean busy = SyncRun.busy.get();
        syncButton.removeCallbacks(watchSync);
        retryScan.setVisibility(!busy && pc.getBoolean("failed", false) && pc.contains("pin") ? View.VISIBLE : View.GONE);
        syncButton.setEnabled(!busy);
        boolean isCloud = "cloud".equals(pc.getString("mode", ""));
        syncButton.setText(!pc.contains("pin") ? "Quét mã kết nối" : pc.getBoolean("reload", false)
                ? "Tải lại dữ liệu" : pc.getBoolean("failed", false) ? "Thử lại"
                : isCloud ? "Đồng bộ Cloud" : "Đồng bộ với máy tính");
        String label = pc.contains("pin")
                ? (isCloud ? "Cloud · " : "") + pc.getString("name", "Quán Ốc 11")
                : "Chưa ghép thiết bị";
        connectionText.setText(label + "\n"
                + pc.getString("summary", "Mở Cài đặt → Kết nối Android trên PC."));
        if (busy) watchSync.run();
        pendingText.setText("Chờ đồng bộ: " + pending + " phiếu nhập · " +
                pendingStock + " phiếu kiểm"
                + (pendingTransfer > 0 ? " · " + pendingTransfer + " chuyển tiền" : "")
                + (actionStock > 0 ? " (" + actionStock + " lỗi)" : ""));
        if (stocktakeActionBadge != null) {
            if (pendingStock > 0) {
                stocktakeActionBadge.setVisibility(View.VISIBLE);
                stocktakeActionBadge.setText(String.valueOf(pendingStock));
                stocktakeActionBadge.setBackground(ui.shape(
                        actionStock > 0 ? AppUi.ERROR : AppUi.WARNING, 20, android.graphics.Color.TRANSPARENT, 0));
            } else {
                stocktakeActionBadge.setVisibility(View.GONE);
            }
        }
        cacheText.setText(updated == null ? "Chưa tải dữ liệu nền" : "Dữ liệu nền: " + updated);

        refreshPendingSection();
        refreshStocktakeList();
        refreshTransferList();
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
        receiptSuppliers = PurchaseCatalog.suppliers(LocalStore.asArray(store.getCache("suppliers")));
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
        addReceiptAmount(c, receiptSuppliers.getOrDefault(
                entry.supplierId, "Nhà cung cấp #" + entry.supplierId), entry.amount, true);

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
        if (row.synced == LocalStore.CONFLICT) review(c, true, row.id, row.serverCode);
        if (row.synced == 0) {
            LinearLayout actions = new LinearLayout(this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            actions.setGravity(Gravity.END);
            actions.setPadding(0, dp(12), 0, 0);

            Button edit = button("Sửa");
            edit.setOnClickListener(v -> { if (canStartForm()) showReceiptForm(row); });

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
        if (id == PurchaseCatalog.MARKET_CASH_FUND_ID) name = "Đi chợ";
        else if (id == PurchaseCatalog.MARKET_BANK_FUND_ID) name = "BIDV";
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

    private void review(LinearLayout card, boolean purchase, long id, String code) {
        boolean missingCode = code == null || code.trim().isEmpty();
        if (missingCode) {
            TextView warning = text("PC không trả mã chứng từ. Hãy kiểm tra thủ công trên PC trước khi xác nhận.", 14, true);
            warning.setTextColor(AppUi.ERROR);
            card.addView(warning);
        }
        Button confirm = button("Đối chiếu phiếu");
        confirm.setOnClickListener(v -> {
            EditText input = new EditText(this);
            input.setHint("Nhập mã chứng từ trên PC");
            input.setSingleLine(true);
            AlertDialog.Builder dialog = ui.dialog("Đã kiểm tra chứng từ trên PC?")
                    .setMessage("Chỉ xác nhận nếu đã kiểm tra và xử lý chênh lệch. Phiếu sẽ được giữ trong lịch sử, không gửi lại.")
                    .setNegativeButton("Hủy", null)
                    .setPositiveButton("Đã đối chiếu", (d,w) -> {
                        if (missingCode || code.equalsIgnoreCase(input.getText().toString().trim())) {
                            store.reviewed(purchase, id, code);
                            refreshHome();
                        } else Toast.makeText(this, "Mã chứng từ không khớp.", Toast.LENGTH_LONG).show();
                    });
            if (!missingCode) dialog.setView(input);
            ui.show(dialog);
        });
        card.addView(confirm);
    }

    private TextView syncBadge(int synced, String error) {
        if (synced == LocalStore.REVIEWED) return ui.badge("Đã đối chiếu thủ công", AppUi.GREEN, AppUi.GREEN_SOFT);
        if (synced == LocalStore.UNCERTAIN) return ui.badge("Chưa rõ PC đã nhận · Đã khóa", AppUi.WARNING, AppUi.WARNING_SOFT);
        if (synced == LocalStore.CONFLICT) return ui.badge("Cần đối chiếu trên PC", AppUi.ERROR, AppUi.ERROR_SOFT);
        if (synced == LocalStore.RECOUNT) return ui.badge("Cần kiểm lại tồn", AppUi.ERROR, AppUi.ERROR_SOFT);
        if (synced == 1) return ui.badge("Đã đồng bộ", AppUi.GREEN, AppUi.GREEN_SOFT);
        if (error != null) return ui.badge("Lỗi đồng bộ", AppUi.ERROR, AppUi.ERROR_SOFT);
        return ui.badge("Chờ đồng bộ", AppUi.WARNING, AppUi.WARNING_SOFT);
    }

    private void refreshPendingSection() {
        if (pendingSection == null || pendingList == null) return;
        pendingList.removeAllViews();
        List<LocalStore.PendingStocktake> pendingStocktakes = store.listUnsyncedStocktakes();
        List<LocalStore.PendingReceipt> pendingReceipts = store.listUnsynced();
        List<LocalStore.PendingTransfer> pendingTransfers = store.listUnsyncedTransfers();
        if (pendingStocktakes.isEmpty() && pendingReceipts.isEmpty() && pendingTransfers.isEmpty()) {
            pendingSection.setVisibility(View.GONE);
            return;
        }
        pendingSection.setVisibility(View.VISIBLE);
        Map<Integer, JSONObject> invMap = StocktakeHelper.inventoryMap(
                LocalStore.asArray(store.getCache("inventory")));

        for (LocalStore.PendingTransfer row : pendingTransfers) {
            pendingList.addView(buildTransferCard(row, true));
        }

        // Show conflicts/recounts first so urgent 409 items are immediately visible.
        pendingStocktakes.sort((a, b) -> {
            int pa = (a.synced == LocalStore.RECOUNT || a.synced == LocalStore.CONFLICT) ? 0 : 1;
            int pb = (b.synced == LocalStore.RECOUNT || b.synced == LocalStore.CONFLICT) ? 0 : 1;
            return pa != pb ? Integer.compare(pa, pb) : Long.compare(b.id, a.id);
        });

        for (LocalStore.PendingStocktake row : pendingStocktakes) {
            pendingList.addView(buildPendingStocktakeSummaryCard(row, invMap));
        }

        if (!pendingReceipts.isEmpty()) {
            int conflictReceipts = 0;
            for (LocalStore.PendingReceipt r : pendingReceipts) {
                if (r.synced == LocalStore.CONFLICT) conflictReceipts++;
            }
            LinearLayout rc = ui.column();
            rc.setBackground(ui.shape(
                    conflictReceipts > 0 ? StocktakeHelper.CONFLICT_SURFACE : StocktakeHelper.PENDING_SURFACE,
                    14,
                    conflictReceipts > 0 ? StocktakeHelper.CONFLICT_BORDER : StocktakeHelper.PENDING_BORDER,
                    1));
            rc.setPadding(dp(13), dp(11), dp(13), dp(11));
            LinearLayout head = ui.row();
            head.addView(text("Phiếu nhập chờ gửi · " + pendingReceipts.size() + " phiếu", 15, true),
                    new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            head.addView(ui.badge(
                    conflictReceipts > 0 ? conflictReceipts + " cần đối chiếu" : "Chờ gửi",
                    conflictReceipts > 0 ? AppUi.ERROR : AppUi.WARNING,
                    conflictReceipts > 0 ? AppUi.ERROR_SOFT : AppUi.WARNING_SOFT));
            rc.addView(head);
            rc.addView(spacer(4));
            rc.addView(ui.muted("Bấm Đồng bộ với máy tính để gửi hoặc mở mục Phiếu nhập bên dưới để sửa/xóa."));
            LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            rlp.bottomMargin = dp(10);
            pendingList.addView(rc, rlp);
        }
    }

    private LinearLayout buildPendingStocktakeSummaryCard(
            LocalStore.PendingStocktake row, Map<Integer, JSONObject> invMap) {
        boolean isRecount = row.synced == LocalStore.RECOUNT;
        boolean isConflict = row.synced == LocalStore.CONFLICT;
        LinearLayout c = ui.column();
        c.setBackground(ui.shape(
                (isRecount || isConflict) ? StocktakeHelper.CONFLICT_SURFACE : StocktakeHelper.PENDING_SURFACE,
                14,
                (isRecount || isConflict) ? StocktakeHelper.CONFLICT_BORDER : StocktakeHelper.PENDING_BORDER,
                isRecount ? 2 : 1));
        c.setPadding(dp(13), dp(11), dp(13), dp(11));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(10);
        c.setLayoutParams(lp);

        JSONArray lines = new JSONArray();
        try {
            JSONArray parsed = new JSONObject(row.payload).optJSONArray("items");
            if (parsed != null) lines = parsed;
        } catch (Exception ignored) {}

        LinearLayout head = ui.row();
        head.addView(text("Kiểm kho · " + lines.length() + " mặt hàng", 15.5f, true),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        head.addView(syncBadge(row.synced, row.error));
        c.addView(head);

        if (isRecount && row.error != null) {
            c.addView(spacer(4));
            TextView err = text(row.error, 12.5f, false);
            err.setTextColor(AppUi.ERROR);
            c.addView(err);
        } else if (lines.length() > 0) {
            c.addView(spacer(4));
            c.addView(ui.muted(formatReceiptTime(row.createdAt, "HH:mm") + " · "
                    + buildStocktakePreviewText(lines, invMap)));
        }

        if (isConflict) {
            review(c, false, row.id, row.serverCode);
        } else if (row.synced == LocalStore.READY || isRecount) {
            LinearLayout actions = new LinearLayout(this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            actions.setPadding(0, dp(10), 0, 0);
            Button edit = ui.button(isRecount ? "Xử lý mốc mới" : "Sửa",
                    isRecount ? AppUi.BUTTON_PRIMARY : AppUi.BUTTON_SECONDARY);
            if (isRecount) {
                edit.setBackground(ui.shape(AppUi.ERROR, 12, android.graphics.Color.TRANSPARENT, 0));
                edit.setTextColor(android.graphics.Color.WHITE);
            }
            edit.setOnClickListener(v -> {
                if (!canStartForm()) return;
                Intent intent = new Intent(this, StocktakeActivity.class);
                intent.putExtra(StocktakeActivity.EXTRA_STOCKTAKE_ID, row.id);
                startActivity(intent);
            });
            Button delete = ui.button("Xóa", AppUi.BUTTON_DANGER);
            delete.setOnClickListener(v -> confirmDeleteStocktake(row.id));
            actions.addView(edit, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, isRecount ? 1.45f : 1f));
            LinearLayout.LayoutParams deleteLp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            deleteLp.setMargins(dp(8), 0, 0, 0);
            actions.addView(delete, deleteLp);
            c.addView(actions);
        }
        return c;
    }

    private String buildStocktakePreviewText(JSONArray lines, Map<Integer, JSONObject> invMap) {
        StringBuilder sb = new StringBuilder();
        int max = Math.min(lines.length(), 2);
        for (int i = 0; i < max; i++) {
            JSONObject line = lines.optJSONObject(i);
            if (line == null) continue;
            int id = line.optInt("item_id");
            JSONObject inv = invMap.get(id);
            String name = StocktakeHelper.itemDisplayName(id, inv, null);
            String unit = inv == null ? "" : inv.optString("smallest_unit_name", "");
            double delta = line.optDouble("actual_quantity", 0) - line.optDouble("expected_quantity", 0);
            if (sb.length() > 0) sb.append(", ");
            sb.append(name).append(" (").append(StocktakeHelper.formatDelta(delta, unit)).append(")");
        }
        if (lines.length() > max) sb.append(" +").append(lines.length() - max);
        return sb.toString();
    }

    private void confirmDeleteStocktake(long id) {
        AlertDialog confirmation = ui.show(ui.dialog("Xóa phiếu kiểm chưa đồng bộ?")
                .setMessage("Phiếu lưu trên điện thoại sẽ bị xóa. Dữ liệu đã đồng bộ trên máy tính không bị tác động.")
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Xóa", (d, w) -> {
                    store.deleteUnsyncedStocktake(id);
                    refreshHome();
                }));
        ui.styleButton(confirmation.getButton(AlertDialog.BUTTON_POSITIVE), AppUi.BUTTON_DANGER);
    }

    private void refreshStocktakeList() {
        stocktakeList.removeAllViews();
        List<LocalStore.PendingStocktake> rows = new ArrayList<>();
        for (LocalStore.PendingStocktake row : store.listStocktakes()) {
            if (row.synced == LocalStore.RECEIVED || row.synced == LocalStore.REVIEWED) {
                rows.add(row);
            }
        }
        if (rows.isEmpty()) {
            stocktakeList.addView(ui.emptyState(
                    store.pendingStocktakeCount() > 0
                            ? "Các phiếu đang chờ nằm ở mục Cần đồng bộ phía trên"
                            : "Chưa có phiếu kiểm kho đã đồng bộ",
                    "Mở Kiểm kho để ghi lại số lượng thực tế hoặc xem danh sách chờ đồng bộ."));
            return;
        }
        Map<Integer, JSONObject> invMap = StocktakeHelper.inventoryMap(
                LocalStore.asArray(store.getCache("inventory")));
        int shown = 0;
        for (LocalStore.PendingStocktake row : rows) {
            if (shown++ >= 20) break;
            try {
                JSONObject payload = new JSONObject(row.payload);
                JSONArray lines = payload.optJSONArray("items");
                int counted = lines == null ? 0 : lines.length();
                LinearLayout c = card();
                c.addView(text("Kiểm kho · " + counted + " mặt hàng", 16, true));
                c.addView(spacer(4));
                c.addView(ui.muted(formatReceiptTime(row.createdAt) +
                        (row.serverCode == null ? "" : " · " + row.serverCode)));
                if (lines != null && lines.length() > 0) {
                    c.addView(spacer(4));
                    c.addView(ui.muted(buildStocktakePreviewText(lines, invMap)));
                }
                c.addView(spacer(8));
                c.addView(syncBadge(row.synced, row.error));
                stocktakeList.addView(c);
            } catch (Exception ignored) {}
        }
    }

    private void refreshTransferList() {
        if (transferList == null) return;
        transferList.removeAllViews();
        List<LocalStore.PendingTransfer> rows = new ArrayList<>();
        for (LocalStore.PendingTransfer row : store.listTransfers()) {
            if (row.synced == LocalStore.RECEIVED || row.synced == LocalStore.REVIEWED) {
                rows.add(row);
            }
        }
        if (rows.isEmpty()) {
            transferList.addView(ui.emptyState(
                    store.pendingTransferCount() > 0
                            ? "Các phiếu chuyển đang chờ nằm ở mục Cần đồng bộ phía trên"
                            : "Chưa có giao dịch chuyển tiền đi chợ",
                    "Bấm Chuyển tiền đi chợ để chuyển tiền mặt từ Quỹ quán sang Quỹ đi chợ."));
            return;
        }
        int shown = 0;
        for (LocalStore.PendingTransfer row : rows) {
            if (shown++ >= 20) break;
            transferList.addView(buildTransferCard(row, false));
        }
    }

    private LinearLayout buildTransferCard(LocalStore.PendingTransfer row, boolean compact) {
        boolean isConflict = row.synced == LocalStore.CONFLICT;
        LinearLayout c = compact ? ui.column() : card();
        if (compact) {
            c.setBackground(ui.shape(
                    isConflict ? StocktakeHelper.CONFLICT_SURFACE : StocktakeHelper.PENDING_SURFACE,
                    14,
                    isConflict ? StocktakeHelper.CONFLICT_BORDER : StocktakeHelper.PENDING_BORDER,
                    isConflict ? 2 : 1));
            c.setPadding(dp(13), dp(11), dp(13), dp(11));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.bottomMargin = dp(10);
            c.setLayoutParams(lp);
        }

        JSONObject payload = new JSONObject();
        try { payload = new JSONObject(row.payload); } catch (Exception ignored) {}
        JSONArray funds = LocalStore.asArray(store.getCache("fund_accounts"));
        int fromId = payload.optInt("from_fund_account_id", 0);
        int toId = payload.optInt("to_fund_account_id", MarketTransferHelper.MARKET_CASH_ID);
        long amount = payload.optLong("amount", 0);
        String txTime = payload.optString("transaction_time", row.createdAt);
        String note = payload.isNull("note") ? "" : payload.optString("note", "").trim();

        LinearLayout head = ui.row();
        head.addView(text("Chuyển tiền đi chợ", compact ? 15.5f : 16, true),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView amtView = text(MONEY.format(amount) + " đ", compact ? 16 : 18, true);
        amtView.setTextColor(AppUi.GREEN);
        head.addView(amtView);
        c.addView(head);
        c.addView(spacer(4));
        c.addView(ui.muted(receiptFundLabel(funds, fromId, "CASH")
                + " → " + receiptFundLabel(funds, toId, "CASH")));
        c.addView(ui.muted(formatReceiptTime(txTime)
                + (row.serverCode == null ? "" : " · " + row.serverCode)));
        if (!note.isEmpty()) {
            c.addView(spacer(2));
            c.addView(ui.muted("Ghi chú: " + note));
        }
        c.addView(spacer(8));
        c.addView(syncBadge(row.synced, row.error));
        if (row.error != null) {
            c.addView(spacer(6));
            TextView err = text(row.error, 12.5f, false);
            err.setTextColor(AppUi.ERROR);
            c.addView(err);
        }
        if (isConflict) {
            Button confirm = button("Đối chiếu phiếu");
            String code = row.serverCode;
            boolean missingCode = code == null || code.trim().isEmpty();
            confirm.setOnClickListener(v -> {
                EditText input = new EditText(this);
                input.setHint("Nhập mã chứng từ trên PC");
                input.setSingleLine(true);
                AlertDialog.Builder dialog = ui.dialog("Đã kiểm tra chứng từ trên PC?")
                        .setMessage("Chỉ xác nhận nếu đã kiểm tra và xử lý chênh lệch. Phiếu sẽ được giữ trong lịch sử, không gửi lại.")
                        .setNegativeButton("Hủy", null)
                        .setPositiveButton("Đã đối chiếu", (d, w) -> {
                            if (missingCode || code.equalsIgnoreCase(input.getText().toString().trim())) {
                                store.reviewedTransfer(row.id, code);
                                refreshHome();
                            } else Toast.makeText(this, "Mã chứng từ không khớp.", Toast.LENGTH_LONG).show();
                        });
                if (!missingCode) dialog.setView(input);
                ui.show(dialog);
            });
            c.addView(confirm);
        } else if (row.synced == LocalStore.READY) {
            LinearLayout actions = new LinearLayout(this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            actions.setPadding(0, dp(10), 0, 0);
            Button edit = button("Sửa");
            edit.setOnClickListener(v -> { if (canStartForm()) showMarketTransferForm(row); });
            Button delete = ui.button("Xóa", AppUi.BUTTON_DANGER);
            delete.setOnClickListener(v -> confirmDeleteTransfer(row.id));
            actions.addView(edit, new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            LinearLayout.LayoutParams deleteLp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            deleteLp.setMargins(dp(8), 0, 0, 0);
            actions.addView(delete, deleteLp);
            c.addView(actions);
        }
        return c;
    }

    private void confirmDeleteTransfer(long id) {
        AlertDialog confirmation = ui.show(ui.dialog("Xóa phiếu chuyển tiền chưa đồng bộ?")
                .setMessage("Phiếu lưu trên điện thoại sẽ bị xóa. Dữ liệu đã đồng bộ không bị tác động.")
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Xóa", (d, w) -> {
                    store.deleteUnsyncedTransfer(id);
                    refreshHome();
                }));
        ui.styleButton(confirmation.getButton(AlertDialog.BUTTON_POSITIVE), AppUi.BUTTON_DANGER);
    }

    private void showMarketTransferForm(LocalStore.PendingTransfer editing) {
        JSONArray funds = LocalStore.asArray(store.getCache("fund_accounts"));
        if (funds.length() == 0) {
            ui.show(ui.dialog("Chưa có dữ liệu nền")
                    .setMessage("Hãy bấm Đồng bộ một lần để tải danh sách quỹ và số dư.")
                    .setPositiveButton("Đã hiểu", null));
            return;
        }
        JSONObject source = MarketTransferHelper.shopCashAccount(funds);
        JSONObject destination = MarketTransferHelper.marketCashAccount(funds);
        JSONObject existing = null;
        if (editing != null) {
            try { existing = new JSONObject(editing.payload); } catch (Exception ignored) {}
        }

        LinearLayout form = ui.page();
        LinearLayout route = card();
        String sourceName = source == null ? "Chưa xác định Quỹ quán" : source.optString("name");
        String destName = destination == null ? "Chưa có Quỹ đi chợ" : destination.optString("name");
        long pendingOut = source == null ? 0L : MarketTransferHelper.pendingOutgoingAmount(
                store.listUnsyncedTransfers(), source.optInt("id"), editing == null ? 0L : editing.id);
        boolean hasSourceBal = MarketTransferHelper.hasBalance(source);
        boolean hasDestBal = MarketTransferHelper.hasBalance(destination);
        long availableSourceBal = hasSourceBal ? MarketTransferHelper.balanceOf(source) - pendingOut : 0L;

        LinearLayout routeRow = ui.row();
        LinearLayout fromCol = vertical();
        fromCol.addView(ui.muted("Chuyển từ"));
        fromCol.addView(text(sourceName, 16, true));
        if (hasSourceBal) {
            fromCol.addView(ui.muted("Số dư: " + MONEY.format(MarketTransferHelper.balanceOf(source)) + " đ"
                    + (pendingOut > 0 ? "\nChờ gửi: -" + MONEY.format(pendingOut) + " đ" : "")));
        } else {
            fromCol.addView(ui.muted("Bấm Đồng bộ để cập nhật số dư"));
        }
        TextView arrow = text("  →  ", 18, true);
        arrow.setTextColor(AppUi.GREEN);
        LinearLayout toCol = vertical();
        toCol.addView(ui.muted("Chuyển đến"));
        toCol.addView(text(destName, 16, true));
        if (hasDestBal) {
            toCol.addView(ui.muted("Số dư: " + MONEY.format(MarketTransferHelper.balanceOf(destination)) + " đ"));
        }
        routeRow.addView(fromCol, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        routeRow.addView(arrow);
        routeRow.addView(toCol, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        route.addView(routeRow);
        form.addView(route);

        if (source == null || destination == null) {
            TextView warn = text("Hãy kiểm tra Quỹ quán và Quỹ đi chợ (ID 3) đang hoạt động trên Web quản lý.", 13, true);
            warn.setTextColor(AppUi.ERROR);
            form.addView(spacer(6));
            form.addView(warn);
        }

        form.addView(spacer(12));
        EditText amountInput = new EditText(this);
        amountInput.setHint("Nhập số tiền (đ)");
        amountInput.setRawInputType(InputType.TYPE_CLASS_NUMBER);
        if (existing != null && existing.optLong("amount", 0) > 0) {
            amountInput.setText(String.valueOf(existing.optLong("amount")));
        }
        ui.field(form, "Số tiền chuyển (đ)", amountInput);

        TextView formattedPreview = text("0 đ", 16, true);
        formattedPreview.setTextColor(AppUi.GREEN);
        form.addView(formattedPreview);
        form.addView(spacer(8));

        LinearLayout quickRow = ui.row();
        long[] quickAmounts = new long[]{500_000L, 1_000_000L, 2_000_000L};
        String[] quickLabels = new String[]{"500.000", "1.000.000", "2.000.000"};
        for (int i = 0; i < quickAmounts.length; i++) {
            long val = quickAmounts[i];
            Button q = button(quickLabels[i]);
            q.setTextSize(13);
            q.setOnClickListener(v -> amountInput.setText(String.valueOf(val)));
            LinearLayout.LayoutParams qlp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            if (i > 0) qlp.setMarginStart(dp(8));
            quickRow.addView(q, qlp);
        }
        form.addView(quickRow);
        form.addView(spacer(12));

        EditText noteInput = new EditText(this);
        noteInput.setHint("Tùy chọn");
        noteInput.setSingleLine(true);
        if (existing != null && !existing.isNull("note")) {
            noteInput.setText(existing.optString("note", ""));
        }
        ui.field(form, "Ghi chú", noteInput);
        form.addView(ui.muted("Khi đồng bộ sẽ tự ghi phiếu chi ở Quỹ quán và phiếu thu ở Quỹ đi chợ."));

        Runnable updatePreview = () -> {
            Long parsed = MarketTransferHelper.parsePositiveVnd(amountInput.getText().toString());
            if (parsed == null) {
                formattedPreview.setText("0 đ");
                formattedPreview.setTextColor(AppUi.MUTED);
            } else {
                formattedPreview.setText(MONEY.format(parsed) + " đ");
                formattedPreview.setTextColor(hasSourceBal && parsed > availableSourceBal ? AppUi.ERROR : AppUi.GREEN);
            }
        };
        amountInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) { updatePreview.run(); }
            @Override public void afterTextChanged(Editable s) {}
        });
        updatePreview.run();

        JSONObject finalExisting = existing;
        AlertDialog dialog = ui.dialog(editing == null ? "Chuyển tiền đi chợ" : "Sửa chuyển tiền đi chợ")
                .setView(ui.scroll(form))
                .setNegativeButton("Đóng", null)
                .setPositiveButton("Xác nhận chuyển", null)
                .create();

        dialog.setOnShowListener(x -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            try {
                if (source == null || destination == null) {
                    throw new Exception("Không xác định được Quỹ quán hoặc Quỹ đi chợ.");
                }
                Long amount = MarketTransferHelper.parsePositiveVnd(amountInput.getText().toString());
                if (amount == null) {
                    throw new Exception("Nhập số tiền chuyển hợp lệ (VND).");
                }
                if (hasSourceBal && amount > availableSourceBal) {
                    throw new Exception("Số dư " + sourceName + " khả dụng không đủ (" + MONEY.format(Math.max(0, availableSourceBal)) + " đ).");
                }
                String syncId = finalExisting != null && finalExisting.has("client_sync_id")
                        ? finalExisting.getString("client_sync_id")
                        : UUID.randomUUID().toString();
                String txTime = finalExisting != null && finalExisting.has("transaction_time") && editing != null
                        ? finalExisting.getString("transaction_time")
                        : nowIso();
                JSONObject payload = MarketTransferHelper.buildPayload(
                        syncId,
                        source.optInt("id"),
                        destination.optInt("id"),
                        amount,
                        txTime,
                        noteInput.getText().toString());
                if (editing == null) store.saveTransfer(payload, nowIso());
                else store.updateTransfer(editing.id, payload);
                dialog.dismiss();
                refreshHome();
                Toast.makeText(
                        this,
                        "Đã lưu chuyển " + MONEY.format(amount) + " đ. Bấm Đồng bộ để gửi lên hệ thống.",
                        Toast.LENGTH_SHORT
                ).show();
            } catch (Exception ex) {
                Toast.makeText(this, ex.getMessage(), Toast.LENGTH_LONG).show();
            }
        }));
        dialog.show();
        ui.styleDialog(dialog);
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
        form.addView(ui.muted("Mở OC11 trên PC → Cài đặt → Kết nối Android → Thêm điện thoại."));
        Button scan = button("Quét lại mã PC");

        form.addView(scan);

        AlertDialog settingsDialog = ui.show(ui.dialog("Cài đặt")
                .setView(ui.scroll(form))
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Lưu", (d, w) -> {
                    boolean openLatestDay = layout.getSelectedItemPosition() == 0;
                    prefs.edit()
                            .putBoolean(KEY_OPEN_LATEST_RECEIPT_DAY, openLatestDay)
                            .apply();
                    if (openLatestDay != wasOpen) {
                        expandedReceiptDays.clear();
                        latestReceiptDay = null;
                    }
                    refreshHome();
                }));
        scan.setOnClickListener(v -> { settingsDialog.dismiss(); scanPc(); });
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

    private final Runnable watchSync = new Runnable() {
        @Override public void run() {
            if (isFinishing() || isDestroyed()) return;
            if (SyncRun.busy.get()) {
                syncButton.setEnabled(false);
                syncButton.setText("Đang đồng bộ…");
                connectionText.setText(SyncRun.progress);
                syncButton.postDelayed(this, 300);
            } else refreshHome();
        }
    };

    @Override protected void onPause() {
        syncButton.removeCallbacks(watchSync);
        super.onPause();
    }

    @Override protected void onDestroy() {
        syncButton.removeCallbacks(watchSync);
        if (lineDialog != null) lineDialog.dismiss();
        if (receiptDialog != null) receiptDialog.dismiss();
        store.close();
        super.onDestroy();
    }

    private boolean canStartForm() {
        if (SyncRun.busy.get()) {
            Toast.makeText(this, "Đang đồng bộ. Vui lòng chờ.", Toast.LENGTH_SHORT).show();
            return false;
        }
        if (SyncRun.needsSnapshot(SyncRun.prefs(this), store)) {
            Toast.makeText(this, "Hãy đồng bộ để tải danh mục của PC vừa ghép.", Toast.LENGTH_LONG).show();
            return false;
        }
        return true;
    }

    private void syncManually() {
        if (SyncRun.busy.get()) return;
        SharedPreferences pc = SyncRun.prefs(this);
        if (!pc.contains("pin")) { scanPc(); return; }
        SyncRun.start(this, null, pc.getBoolean("reload", false));
        watchSync.run();
    }

    private static final int CAMERA_REQUEST = 401;
    private static final int QR_REQUEST = 402;

    private void scanPc() {
        if (SyncRun.busy.get()) return;
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_REQUEST);
            return;
        }
        openScanner();
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(request, permissions, grants);
        if (request != CAMERA_REQUEST) return;
        if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) {
            openScanner();
            return;
        }
        ui.show(ui.dialog("Cần quyền máy ảnh")
                .setMessage("Cho phép Ốc 11 dùng máy ảnh để quét mã PC. Bạn vẫn có thể làm việc offline.")
                .setNegativeButton("Đóng", null)
                .setPositiveButton("Mở cài đặt", (d, w) -> {
                    Intent settings = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", getPackageName(), null));
                    if (settings.resolveActivity(getPackageManager()) != null) startActivity(settings);
                }));
    }

    private void openScanner() {
        Intent intent = new Intent(this, CaptureActivity.class)
                .setAction(Intents.Scan.ACTION)
                .putExtra(Intents.Scan.FORMATS, "QR_CODE")
                .putExtra(Intents.Scan.PROMPT_MESSAGE, "Quét mã trên máy thu ngân")
                .putExtra(Intents.Scan.BEEP_ENABLED, false)
                .putExtra(Intents.Scan.ORIENTATION_LOCKED, false);
        try {
            startActivityForResult(intent, QR_REQUEST);
        } catch (android.content.ActivityNotFoundException | SecurityException e) {
            Toast.makeText(this, "Không mở được máy ảnh. Kiểm tra quyền máy ảnh của Ốc 11.",
                    Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != QR_REQUEST || result != RESULT_OK || data == null) return;
        String raw = data.getStringExtra(Intents.Scan.RESULT);
        if (raw == null) return;
        try {
            JSONObject qr = new JSONObject(raw);
            String targetKey;
            if (SyncRun.isCloudQr(qr)) {
                targetKey = qr.getString("pc");
            } else {
                String pin = qr.getString("pin");
                if (!pin.matches("[a-f0-9]{64}") || !pin.substring(0, 24).equals(qr.getString("pc"))
                        || qr.getJSONArray("ips").length() == 0 || !qr.has("ticket")) throw new Exception();
                targetKey = pin;
            }
            String previous = SyncRun.prefs(this).getString("pin", "");
            if (!previous.isEmpty() && !previous.equals(targetKey)) {
                ui.show(ui.dialog("Nguồn kết nối đã thay đổi")
                        .setMessage("Đã dừng kết nối. Kiểm tra đúng quán/máy gốc và dữ liệu trước khi ghép lại.")
                        .setNegativeButton("Đóng", null)
                        .setPositiveButton("Ghép lại", (d,w) -> {
                            if (store.pendingCount() + store.pendingStocktakeCount() + store.pendingTransferCount() > 0) {
                                Toast.makeText(this, "Còn phiếu chờ. Hãy kết nối lại đúng máy cũ.", Toast.LENGTH_LONG).show();
                                return;
                            }
                            confirmPc(qr, true);
                        }));
            } else confirmPc(qr, false);
        } catch (Exception err) {
            Toast.makeText(this, "Hãy quét mã do OC11 trên màn hình quản lý tạo.", Toast.LENGTH_LONG).show();
        }
    }

    private void confirmPc(JSONObject qr, boolean changed) {
        boolean cloud = SyncRun.isCloudQr(qr);
        ui.show(ui.dialog(cloud ? "Xác nhận kết nối Cloud" : "Xác nhận máy thu ngân")
                .setMessage(qr.optString("name") + " · " + qr.optString("pc").substring(0, 8)
                        + (cloud ? "\nĐồng bộ trực tiếp qua HTTPS Cloudflare (dùng được cả 4G/Wi-Fi ngoài quán)." : "")
                        + "\nChỉ tải danh mục sau khi quản lý duyệt. Phiếu sẽ được gửi khi bấm Đồng bộ."
                        + (changed ? "\nXác nhận đây là đúng nguồn dữ liệu mới." : ""))
                .setNegativeButton("Hủy", null)
                .setPositiveButton("Ghép máy", (d,w) -> {
                    SyncRun.start(this, qr, true);
                    watchSync.run();
                }));
    }

    private void showHistory() {
        String log = SyncRun.prefs(this).getString("history", "Chưa có lượt đồng bộ.");
        ui.show(ui.dialog("20 lượt gần nhất").setMessage(log).setNegativeButton("Đóng", null)
                .setPositiveButton("Sao chép chi tiết", (d,w) -> {
                    android.content.ClipboardManager clipboard = getSystemService(android.content.ClipboardManager.class);
                    clipboard.setPrimaryClip(android.content.ClipData.newPlainText("OC11", log));
                }));
    }

    private void showReceiptForm(LocalStore.PendingReceipt editing) {
        showReceiptForm(editing, null);
    }

    private void showReceiptForm(LocalStore.PendingReceipt editing, Bundle draft) {
        Map<Integer, String> suppliers = PurchaseCatalog.suppliers(LocalStore.asArray(store.getCache("suppliers")));
        JSONArray items = LocalStore.asArray(store.getCache("items"));
        JSONArray funds = LocalStore.asArray(store.getCache("fund_accounts"));

        if ((suppliers.isEmpty() && editing == null) || items.length() == 0 || funds.length() == 0) {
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
        List<String> supplierNames = new ArrayList<>(suppliers.values());
        List<Integer> supplierIds = new ArrayList<>(suppliers.keySet());
        int supplierId = draft != null ? draft.getInt("supplierId")
                : existing == null ? 0 : existing.optInt("supplier_id");
        if ((existing != null || draft != null) && PurchaseCatalog.missingSupplier(suppliers, supplierId)) {
            supplierIds.add(0, -1);
            supplierNames.add(0, "-- Chọn lại nhà cung cấp --");
        }
        supplierSpinner.setAdapter(ui.choices(supplierNames));
        ui.field(purchaseInfo, "Nhà cung cấp", supplierSpinner);
        purchaseInfo.addView(ui.label("Thanh toán"));
        purchaseInfo.addView(spacer(8));

        LinearLayout paymentRow = new LinearLayout(this);
        paymentRow.setOrientation(LinearLayout.HORIZONTAL);
        JSONObject cashFund = PurchaseCatalog.selectFund(funds, "CASH");
        JSONObject bankFund = PurchaseCatalog.selectFund(funds, "BANK");
        String cashName = cashFund == null ? "Chưa có quỹ" : cashFund.optString("name");
        String bankName = bankFund == null ? "Chưa có tài khoản" : bankFund.optString("name");
        Button cashButton = button("");
        Button bankButton = button("");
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
            cashButton.setText("Tiền mặt\n" + (cash ? "✓ " : "") + cashName);
            bankButton.setText("Chuyển khoản\n" + (cash ? "" : "✓ ") + bankName);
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

        final JSONArray lines;
        if (draft != null) {
            lines = LocalStore.asArray(draft.getString("lines"));
            paymentType[0] = draft.getString("paymentType", "CASH");
        } else if (existing != null) {
            JSONArray savedLines = existing.optJSONArray("items");
            lines = savedLines == null ? new JSONArray() : savedLines;
            JSONObject oldPayment = existing.optJSONObject("payment");
            if (oldPayment != null && "BANK".equals(oldPayment.optString("account_type"))) {
                paymentType[0] = "BANK";
            }
        } else lines = new JSONArray();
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
            totalText.setText(MONEY.format(ReceiptHistory.totalOf(lines)) + " đ");
        };
        addLine.setOnClickListener(v -> showLineDialog(items, lines, refreshLines[0], null));

        selectId(supplierSpinner, supplierIds, supplierId);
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
                int position = supplierSpinner.getSelectedItemPosition();
                if (position < 0 || PurchaseCatalog.missingSupplier(suppliers, supplierIds.get(position))) {
                    throw new Exception("Hãy chọn lại nhà cung cấp hợp lệ trước khi lưu.");
                }

                JSONObject fund = "CASH".equals(paymentType[0]) ? cashFund : bankFund;
                if (fund == null) {
                    throw new Exception("Không có quỹ đang hoạt động cho hình thức thanh toán này. Hãy đồng bộ lại.");
                }

                JSONObject payload = finalExisting == null
                        ? new JSONObject()
                        : copyJson(finalExisting);
                if (!payload.has("client_sync_id")) {
                    payload.put("client_sync_id", UUID.randomUUID().toString());
                }
                payload.put("supplier_id", supplierIds.get(position));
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
        receiptDialog = dialog;
        saveReceiptDraft = saved -> {
            saved.putLong("editingId", editing == null ? 0 : editing.id);
            int position = supplierSpinner.getSelectedItemPosition();
            saved.putInt("supplierId", position < 0 ? -1 : supplierIds.get(position));
            saved.putString("paymentType", paymentType[0]);
            saved.putString("lines", lines.toString());
        };
        dialog.setOnDismissListener(d -> {
            receiptDialog = null;
            saveReceiptDraft = null;
        });
        dialog.show();
        ui.styleDialog(dialog);
        if (draft != null && draft.containsKey("line"))
            showLineDialog(items, lines, refreshLines[0], draft.getBundle("line"));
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
            long lineTotal = PurchaseMath.lineTotal(qty, price);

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

    private void showLineDialog(JSONArray items, JSONArray lines, Runnable afterAdd, Bundle draft) {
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
        qty.setRawInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL);
        ui.field(form, "Số lượng", qty);

        EditText price = new EditText(this);
        price.setHint("Nhập đơn giá");
        // Keep the numeric keyboard without stripping signs or punctuation from pasted prices.
        price.setRawInputType(InputType.TYPE_CLASS_NUMBER);
        ui.field(form, "Đơn giá (đ)", price);

        final List<Integer> unitIds = new ArrayList<>();
        final JSONObject[] selectedItem = new JSONObject[]{null};
        // Spinner emits delayed selection callbacks when the adapter changes.
        // Suppress duplicate callbacks so a user-edited price is not overwritten.
        final int[] appliedItemId = new int[]{-1};
        final int[] appliedUnitId = new int[]{-1};

        IntConsumer refreshItem = restoredUnitId -> {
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
            int idx = unitIds.indexOf(restoredUnitId);
            if (idx < 0) idx = unitIds.indexOf(preferredUnitId);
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
            refreshItem.accept(-1);
        });

        if (draft == null) {
            refreshItem.accept(-1);
        } else {
            String name = draft.getString("item", "");
            itemInput.setText(name, false);
            selectedItem[0] = findItemByName(activeItems, name);
            int unitId = draft.getInt("unitId", -1);
            refreshItem.accept(unitId);
            qty.setText(draft.getString("quantity"));
            if (appliedUnitId[0] == unitId) price.setText(draft.getString("price"));
        }

        itemInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                JSONObject exact = findItemByName(activeItems, s.toString().trim());
                JSONObject chosen = selectedItem[0];
                if (exact == null && chosen != null) {
                    selectedItem[0] = null;
                    refreshItem.accept(-1);
                } else if (exact != null
                        && (chosen == null || chosen.optInt("id") != exact.optInt("id"))) {
                    // Typing the complete item name also triggers default unit/price.
                    selectedItem[0] = exact;
                    refreshItem.accept(-1);
                }
            }
            @Override public void afterTextChanged(Editable s) {}
        });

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
                    if (item != null) refreshItem.accept(-1);
                }
                if (item == null) throw new Exception("Hãy chọn hàng hóa trong danh sách gợi ý.");
                if (unitIds.isEmpty() || unitSpinner.getSelectedItemPosition() < 0) throw new Exception("Hàng hóa chưa có đơn vị nhập.");
                String quantity = qty.getText().toString().trim().replace(',', '.');
                if (!quantity.matches("[0-9]+(\\.[0-9]*)?|\\.[0-9]+"))
                    throw new Exception("Số lượng không hợp lệ.");
                double q = Double.parseDouble(quantity);
                if (!Double.isFinite(q) || q <= 0) throw new Exception("Số lượng phải lớn hơn 0.");
                if (price.getText().toString().trim().isEmpty()) {
                    throw new Exception("Hãy nhập giá cho mặt hàng chưa có lịch sử nhập.");
                }
                long p = PurchaseMath.parsePrice(price.getText().toString());
                try {
                    Math.addExact(ReceiptHistory.totalOf(lines), PurchaseMath.lineTotal(q, p));
                } catch (ArithmeticException ex) {
                    throw new Exception("Tổng tiền phiếu nhập quá lớn.");
                }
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
                Toast.makeText(this, ex.getMessage(), Toast.LENGTH_LONG).show();
            }
        }));
        lineDialog = dialog;
        saveLineDraft = saved -> {
            saved.putString("item", itemInput.getText().toString());
            saved.putString("quantity", qty.getText().toString());
            saved.putString("price", price.getText().toString());
            int position = unitSpinner.getSelectedItemPosition();
            saved.putInt("unitId", position < 0 ? -1 : unitIds.get(position));
        };
        dialog.setOnDismissListener(d -> {
            lineDialog = null;
            saveLineDraft = null;
        });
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

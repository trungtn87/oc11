package com.oc11.purchase;

import android.app.Activity;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.math.BigDecimal;
import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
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

/** Offline stock count. Only explicitly typed quantities are submitted. */
public final class StocktakeActivity extends Activity {
    private static final DecimalFormat NUMBER = new DecimalFormat("0.###", DecimalFormatSymbols.getInstance(Locale.US));

    private AppUi ui;
    private LocalStore store;
    private final List<JSONObject> stock = new ArrayList<>();
    private final Set<Integer> stockIds = new HashSet<>();
    private final Map<Integer, String> drafts = new HashMap<>();
    private LinearLayout stockContainer;
    private EditText search;
    private TextView countStatus;
    private Button filterButton;
    private boolean showAll = false;
    private boolean useFreshReference = false;
    private boolean hasRevisionData = true;
    private long editingId = -1;
    private JSONObject editingPayload = null;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        ui = new AppUi(this);
        store = new LocalStore(this);

        JSONArray cached = LocalStore.asArray(store.getCache("inventory"));
        for (int i = 0; i < cached.length(); i++) {
            JSONObject row = cached.optJSONObject(i);
            if (row == null) continue;
            stock.add(row);
            stockIds.add(row.optInt("item_id"));
            if (!row.has("stock_revision") || !row.has("is_stock_tracked")) {
                hasRevisionData = false;
            }
        }
        stock.sort(Comparator
                .comparingDouble((JSONObject row) -> row.optDouble("stock_quantity", 0))
                .thenComparing(row -> row.optString("item_name", "").toLowerCase(Locale.ROOT)));

        editingId = getIntent().getLongExtra("stocktake_id", -1);
        if (editingId > 0) {
            for (LocalStore.PendingStocktake row : store.listUnsyncedStocktakes()) {
                if (row.id != editingId) continue;
                try {
                    editingPayload = new JSONObject(row.payload);
                    JSONArray lines = editingPayload.optJSONArray("items");
                    if (lines != null) {
                        for (int i = 0; i < lines.length(); i++) {
                            JSONObject line = lines.optJSONObject(i);
                            if (line != null) {
                                drafts.put(
                                        line.optInt("item_id"),
                                        BigDecimal.valueOf(line.getDouble("actual_quantity"))
                                                .stripTrailingZeros().toPlainString());
                            }
                        }
                    }
                } catch (Exception ignored) {}
                break;
            }
            if (editingPayload == null) {
                Toast.makeText(this, "Phiếu kiểm không còn chờ đồng bộ.", Toast.LENGTH_LONG).show();
                finish();
                return;
            }
        }
        if (state != null) {
            Bundle saved = state.getBundle("drafts");
            if (saved != null) {
                drafts.clear(); // Items cleared while editing must stay cleared.
                for (String id : saved.keySet()) drafts.put(Integer.parseInt(id), saved.getString(id));
            }
            useFreshReference = state.getBoolean("useFreshReference");
            showAll = state.getBoolean("showAll");
        }
        buildScreen(state == null ? "" : state.getString("search", ""));
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        Bundle saved = new Bundle();
        for (Map.Entry<Integer, String> entry : drafts.entrySet())
            saved.putString(entry.getKey().toString(), entry.getValue());
        state.putBundle("drafts", saved);
        state.putBoolean("useFreshReference", useFreshReference);
        state.putBoolean("showAll", showAll);
        state.putString("search", search.getText().toString());
    }

    private String filterLabel() {
        return showAll ? "Tất cả • Chỉ hiện đang theo dõi" : "Đang theo dõi • Hiện cả hàng ngừng";
    }

    private void buildScreen(String query) {
        LinearLayout root = ui.column();
        root.setBackgroundColor(AppUi.BACKGROUND);
        root.setFocusableInTouchMode(true);

        LinearLayout toolbar = ui.row();
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(ui.dp(12), ui.dp(8), ui.dp(20), ui.dp(8));
        toolbar.setBackgroundColor(AppUi.SURFACE);
        Button back = ui.button("‹  Nhập hàng", AppUi.BUTTON_QUIET);
        back.setContentDescription("Quay lại nhập hàng");
        back.setOnClickListener(v -> finish());
        back.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        toolbar.addView(back, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView brand = ui.text("ỐC 11", 13, true);
        brand.setTextColor(AppUi.GREEN);
        brand.setGravity(Gravity.END);
        toolbar.addView(brand, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(toolbar);
        root.addView(ui.divider());

        LinearLayout content = ui.page();
        content.addView(ui.text(editingId > 0 ? "Sửa phiếu kiểm" : "Kiểm kho", 26, true));
        content.addView(ui.space(4));
        content.addView(ui.muted("Nhập số thực tế của từng mặt hàng đã kiểm."));
        content.addView(ui.space(20));

        String updated = store.getCacheUpdatedAt("inventory");
        LinearLayout snapshot = ui.card();
        snapshot.addView(ui.badge("Làm việc offline", AppUi.GREEN, AppUi.GREEN_SOFT));
        snapshot.addView(ui.space(8));
        snapshot.addView(ui.text(
                "Dữ liệu tồn: " + (updated == null ? "Chưa đồng bộ" : updated), 14, true));
        snapshot.addView(ui.space(4));
        snapshot.addView(ui.muted(
                "Phiếu lưu trên điện thoại. Chỉ gửi khi bạn bấm Đồng bộ ở trang nhập hàng."));
        content.addView(snapshot);

        if (!hasRevisionData) {
            LinearLayout warning = ui.card();
            warning.addView(ui.badge("Cần cập nhật dữ liệu", AppUi.ERROR, AppUi.ERROR_SOFT));
            warning.addView(ui.space(8));
            warning.addView(ui.text(
                    "Dữ liệu tồn chưa có phiên bản kiểm kho. Hãy về màn hình chính và Đồng bộ trước.",
                    14, false));
            content.addView(warning);
        }

        if (editingId > 0) {
            LinearLayout reference = ui.card();
            reference.addView(ui.text("Mốc tồn của phiếu", 16, true));
            reference.addView(ui.space(4));
            reference.addView(ui.muted(
                    "Đang sửa phiếu chưa đồng bộ. Giữ mốc tồn gốc để tránh ghi đè phát sinh mới."));
            reference.addView(ui.space(12));
            Button refreshBase = ui.button("Lấy mốc tồn mới (khi có xung đột)");
            refreshBase.setOnClickListener(v -> ui.show(ui.dialog("Làm mới mốc tồn?")
                    .setMessage(
                            "Chỉ chọn khi đã bấm Đồng bộ để tải tồn mới. " +
                            "Số thực tế đã nhập vẫn được giữ, " +
                            "nhưng phiên bản so sánh sẽ đổi theo máy tính.")
                    .setNegativeButton("Hủy", null)
                    .setPositiveButton("Dùng tồn mới", (dialog, which) -> {
                        useFreshReference = true;
                        renderRows();
                    })));
            reference.addView(refreshBase);
            content.addView(reference);
        } else if (store.pendingStocktakeCount() > 0) {
            LinearLayout pending = ui.card();
            pending.addView(ui.badge("Có phiếu chờ đồng bộ", AppUi.WARNING, AppUi.WARNING_SOFT));
            pending.addView(ui.space(8));
            pending.addView(ui.text(
                    "Hãy đồng bộ hoặc sửa/xóa phiếu kiểm kho đang chờ trước khi lưu phiếu mới.",
                    14, false));
            content.addView(pending);
        }

        search = new EditText(this);
        search.setSingleLine(true);
        search.setHint("Nhập tên mặt hàng");
        search.setSaveEnabled(false);
        search.setText(query);
        ui.styleInput(search);
        ui.field(content, "Tìm mặt hàng", search);
        content.addView(ui.space(8));

        filterButton = ui.button(filterLabel());
        filterButton.setOnClickListener(v -> {
            showAll = !showAll;
            filterButton.setText(filterLabel());
            renderRows();
        });
        content.addView(filterButton);
        content.addView(ui.space(20));
        content.addView(ui.text("Danh sách kiểm kho", 18, true));
        content.addView(ui.space(4));
        content.addView(ui.muted("Xếp theo số tồn tăng dần. Để trống hàng chưa kiểm."));
        content.addView(ui.space(12));

        stockContainer = ui.column();
        content.addView(stockContainer);
        root.addView(ui.scroll(content), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        LinearLayout footer = ui.column();
        footer.setPadding(ui.dp(20), ui.dp(12), ui.dp(20), ui.dp(16));
        footer.setBackgroundColor(AppUi.SURFACE);
        countStatus = ui.muted("");
        countStatus.setAccessibilityLiveRegion(android.view.View.ACCESSIBILITY_LIVE_REGION_POLITE);
        footer.addView(countStatus);
        footer.addView(ui.space(8));
        Button save = ui.button(
                editingId > 0 ? "Lưu thay đổi phiếu kiểm" : "Lưu phiếu kiểm kho",
                AppUi.BUTTON_PRIMARY);
        save.setOnClickListener(v -> saveStocktake());
        save.setEnabled(hasRevisionData && !stock.isEmpty());
        footer.addView(save);
        root.addView(ui.divider());
        root.addView(footer);

        search.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                renderRows();
            }
            @Override public void afterTextChanged(Editable s) {}
        });

        ui.setContentView(root);
        root.requestFocus();
        renderRows();
    }

    private void renderRows() {
        if (stockContainer == null) return;
        stockContainer.removeAllViews();
        String keyword = search == null ? "" :
                search.getText().toString().trim().toLowerCase(Locale.ROOT);
        int visible = 0;
        // Missing items have no inventory row, so keep their removal action outside the filters.
        for (int id : drafts.keySet()) {
            if (stockIds.contains(id)) continue;
            visible++;
            LinearLayout card = ui.card();
            card.addView(ui.badge("Không còn trong danh mục", AppUi.WARNING, AppUi.WARNING_SOFT));
            card.addView(ui.text("Mặt hàng #" + id + " · Số thực tế: " + drafts.get(id), 16, true));
            addRemoveButton(card, id, "Bỏ hàng đã xóa khỏi phiếu");
            stockContainer.addView(card);
        }
        for (JSONObject row : stock) {
            int id = row.optInt("item_id");
            boolean tracked = row.optBoolean("is_stock_tracked", false);
            if (!showAll && !tracked) continue;
            if (!row.optString("item_name").toLowerCase(Locale.ROOT).contains(keyword)) {
                continue;
            }
            visible++;
            LinearLayout card = ui.card();
            card.addView(ui.text(row.optString("item_name"), 17, true));
            card.addView(ui.space(8));
            if (!tracked) {
                card.addView(ui.badge("Ngừng theo dõi", AppUi.WARNING, AppUi.WARNING_SOFT));
                card.addView(ui.space(8));
            }

            String unit = row.optString("smallest_unit_name");
            double base = row.optDouble("stock_quantity", 0);
            JSONObject original = originalLine(id);
            if (original != null && !useFreshReference) {
                base = original.optDouble("expected_quantity", base);
            }
            card.addView(ui.muted("Mốc tồn đối chiếu"));
            card.addView(ui.text(NUMBER.format(base) + " " + unit, 20, true));
            card.addView(ui.space(12));

            EditText actual = new EditText(this);
            // Generated view IDs can point at a different item after a search or recreation.
            actual.setSaveEnabled(false);
            actual.setSingleLine(true);
            actual.setHint("Để trống nếu chưa kiểm");
            actual.setInputType(InputType.TYPE_CLASS_NUMBER |
                    InputType.TYPE_NUMBER_FLAG_DECIMAL |
                    InputType.TYPE_NUMBER_FLAG_SIGNED);
            ui.styleInput(actual);
            actual.setEnabled(tracked);
            String previous = drafts.get(id);
            if (previous != null) actual.setText(previous);
            actual.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                    String value = s.toString().trim();
                    if (value.isEmpty()) drafts.remove(id);
                    else drafts.put(id, value);
                    countStatus.setText("Đã nhập thực tế: " + drafts.size() + " mặt hàng");
                }
                @Override public void afterTextChanged(Editable s) {}
            });
            ui.field(card, "Số thực tế (" + unit + ")", actual);
            if (!tracked && drafts.containsKey(id)) {
                addRemoveButton(card, id, "Bỏ hàng đã ngừng theo dõi khỏi phiếu");
            }
            stockContainer.addView(card);
        }
        countStatus.setText(
                "Hiển thị: " + visible + " mặt hàng • Đã nhập: " + drafts.size());
        if (visible == 0) {
            stockContainer.addView(stock.isEmpty()
                    ? ui.emptyState("Chưa có dữ liệu tồn",
                            "Về trang nhập hàng và bấm Đồng bộ để tải danh sách kiểm kho.")
                    : ui.emptyState("Không tìm thấy mặt hàng",
                            "Thử tên khác hoặc đổi bộ lọc theo dõi."));
        }
    }

    private void addRemoveButton(LinearLayout card, int id, String label) {
        card.addView(ui.space(8));
        Button remove = ui.button(label, AppUi.BUTTON_DANGER);
        remove.setOnClickListener(v -> {
            drafts.remove(id);
            renderRows();
        });
        card.addView(remove);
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
        if (editingId < 0 && store.pendingStocktakeCount() > 0) {
            Toast.makeText(this, "Đã có phiếu kiểm chờ đồng bộ. Hãy xử lý phiếu cũ trước.",
                    Toast.LENGTH_LONG).show();
            return;
        }
        if (drafts.isEmpty()) {
            Toast.makeText(this, "Chưa nhập tồn thực tế của mặt hàng nào.",
                    Toast.LENGTH_LONG).show();
            return;
        }

        try {
            JSONArray lines = new JSONArray();
            for (JSONObject row : stock) {
                int id = row.optInt("item_id");
                String value = drafts.get(id);
                if (value == null) continue;
                if (!row.optBoolean("is_stock_tracked", false)) {
                    throw new Exception(
                            row.optString("item_name") + " đã ngừng theo dõi. Không thể kiểm kho.");
                }
                double quantity;
                try {
                    quantity = Double.parseDouble(value.replace(",", "."));
                } catch (NumberFormatException error) {
                    throw new Exception("Số thực tế không hợp lệ: " + row.optString("item_name"));
                }
                if (Double.isNaN(quantity) || Double.isInfinite(quantity) || quantity < 0) {
                    throw new Exception("Tồn thực tế phải là số không âm.");
                }

                JSONObject original = useFreshReference ? null : originalLine(id);
                JSONObject line = new JSONObject();
                line.put("item_id", id);
                line.put("actual_quantity", quantity);
                line.put("expected_quantity",
                        original == null
                                ? row.optDouble("stock_quantity", 0)
                                : original.optDouble("expected_quantity", 0));
                line.put("expected_revision",
                        original == null
                                ? row.optLong("stock_revision", -1L)
                                : original.optLong("expected_revision", -1L));
                if (line.optLong("expected_revision", -1L) < 0) {
                    throw new Exception("Thiếu phiên bản tồn. Đồng bộ lại trước khi kiểm.");
                }
                lines.put(line);
            }
            if (lines.length() != drafts.size()) {
                throw new Exception("Hãy bỏ mặt hàng không còn trong danh mục trước khi lưu.");
            }
            JSONObject payload = new JSONObject();
            payload.put("client_sync_id", UUID.randomUUID().toString());
            payload.put("reason", "Kiểm kho Android");
            payload.put("items", lines);

            if (editingId > 0) store.updateStocktake(editingId, payload);
            else store.saveStocktake(payload, new SimpleDateFormat(
                    "yyyy-MM-dd'T'HH:mm:ss", Locale.US).format(new Date()));

            Toast.makeText(this, "Đã lưu phiếu kiểm offline. Bấm Đồng bộ để gửi lên máy tính.",
                    Toast.LENGTH_LONG).show();
            finish();
        } catch (Exception ex) {
            ui.show(ui.dialog("Chưa lưu được phiếu kiểm")
                    .setMessage(ex.getMessage())
                    .setPositiveButton("Đóng", null));
        }
    }

    @Override
    protected void onDestroy() {
        if (store != null) store.close();
        super.onDestroy();
    }
}

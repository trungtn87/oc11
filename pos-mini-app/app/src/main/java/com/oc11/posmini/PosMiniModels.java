package com.oc11.posmini;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Pure Java + org.json data models and defensive parsers for POS Mini Cloud API. */
public final class PosMiniModels {
    private PosMiniModels() {}

    public static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Integer.toHexString(256 + (b & 255)).substring(1));
        }
        return sb.toString();
    }

    public static String sha256Hex(String value) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256")
                .digest(value.getBytes(StandardCharsets.UTF_8));
        return toHex(digest);
    }

    public static final class PairQrPayload {
        public final String url;
        public final String pc;
        public final String name;
        public final String ticket;

        public PairQrPayload(String url, String pc, String name, String ticket) {
            this.url = url;
            this.pc = pc;
            this.name = name;
            this.ticket = ticket;
        }

        public static PairQrPayload parse(String raw) throws Exception {
            if (raw == null || raw.trim().isEmpty()) {
                throw new Exception("Mã QR trống.");
            }
            JSONObject obj = new JSONObject(raw.trim());
            String mode = obj.optString("mode", "");
            if (!"cloud".equalsIgnoreCase(mode)) {
                throw new Exception("POS Mini chỉ hỗ trợ mã QR chế độ Cloud (trên PC hoặc Manager Online).");
            }
            String url = OrderMath.normalizeCloudUrl(obj.optString("url", ""));
            if (!OrderMath.isValidCloudUrl(url)) {
                throw new Exception("Địa chỉ Cloud trong mã QR phải dùng HTTPS.");
            }
            String pc = obj.optString("pc", "").trim();
            if (!OrderMath.isValidStoreId(pc)) {
                throw new Exception("Mã cửa hàng trong mã QR không hợp lệ.");
            }
            String ticket = obj.optString("ticket", "").trim();
            if (ticket.isEmpty()) {
                throw new Exception("Mã QR thiếu ticket ghép nối.");
            }
            String name = optCleanString(obj, "name");
            if (name == null) name = "Quán Ốc 11";
            return new PairQrPayload(url, pc, name, ticket);
        }
    }

    public static final class Area {
        public final int id;
        public final String name;
        public final int displayOrder;
        public final boolean isActive;

        public Area(int id, String name, int displayOrder, boolean isActive) {
            this.id = id;
            this.name = name;
            this.displayOrder = displayOrder;
            this.isActive = isActive;
        }
    }

    public static final class TableInfo {
        public final int id;
        public final int areaId;
        public final String name;
        public final int seats;
        public final int displayOrder;
        public final boolean isActive;

        public TableInfo(int id, int areaId, String name, int seats, int displayOrder, boolean isActive) {
            this.id = id;
            this.areaId = areaId;
            this.name = name;
            this.seats = seats;
            this.displayOrder = displayOrder;
            this.isActive = isActive;
        }
    }

    public static final class MenuGroup {
        public final int id;
        public final String name;
        public final int displayOrder;

        public MenuGroup(int id, String name, int displayOrder) {
            this.id = id;
            this.name = name;
            this.displayOrder = displayOrder;
        }
    }

    public static final class MenuOption {
        public final int id;
        public final int menuItemId;
        public final String name;
        public final long extraPrice;
        public final long salePrice;
        public final int displayOrder;

        public MenuOption(int id, int menuItemId, String name, long extraPrice, long salePrice, int displayOrder) {
            this.id = id;
            this.menuItemId = menuItemId;
            this.name = name;
            this.extraPrice = extraPrice;
            this.salePrice = salePrice;
            this.displayOrder = displayOrder;
        }
    }

    public static final class MenuItem {
        public final int id;
        public final String name;
        public final int menuGroupId;
        public final String menuGroupName;
        public final String unitName;
        public final long basePrice;
        public final boolean hasExtraPrice;
        public final String searchKey;
        public final List<MenuOption> options;
        public final int displayOrder;

        public MenuItem(
                int id,
                String name,
                int menuGroupId,
                String menuGroupName,
                String unitName,
                long basePrice,
                int displayOrder,
                List<MenuOption> options) {
            this.id = id;
            this.name = name;
            this.menuGroupId = menuGroupId;
            this.menuGroupName = menuGroupName;
            this.unitName = (unitName == null || unitName.isEmpty()) ? "Phần" : unitName;
            this.basePrice = Math.max(0L, basePrice);
            this.displayOrder = displayOrder;
            List<MenuOption> copy = options == null ? new ArrayList<MenuOption>() : new ArrayList<>(options);
            Collections.sort(copy, Comparator.<MenuOption>comparingInt(o -> o.displayOrder)
                    .thenComparing(o -> o.name.toLowerCase(Locale.ROOT)));
            this.options = Collections.unmodifiableList(copy);
            boolean extra = false;
            StringBuilder search = new StringBuilder();
            search.append(OrderMath.normalizeSearch(name));
            if (menuGroupName != null && !menuGroupName.isEmpty()) {
                search.append(' ').append(OrderMath.normalizeSearch(menuGroupName));
            }
            for (MenuOption opt : this.options) {
                if (opt.extraPrice > 0) extra = true;
                search.append(' ').append(OrderMath.normalizeSearch(opt.name));
            }
            this.hasExtraPrice = extra;
            this.searchKey = search.toString();
        }
    }

    public static final class FundAccount {
        public final int id;
        public final String name;
        public final String type;
        public final String accountNumber;
        public final boolean isDefault;
        public final boolean isActive;

        public FundAccount(int id, String name, String type, String accountNumber, boolean isDefault, boolean isActive) {
            this.id = id;
            this.name = name;
            this.type = type;
            this.accountNumber = accountNumber;
            this.isDefault = isDefault;
            this.isActive = isActive;
        }
    }

    public static final class OrderLine {
        public final int menuItemId;
        public final Integer optionId;
        public final String itemName;
        public final String optionName;
        public final String unitName;
        public int quantity;
        public final long unitPrice;
        public String note;

        public OrderLine(
                int menuItemId,
                Integer optionId,
                String itemName,
                String optionName,
                String unitName,
                int quantity,
                long unitPrice,
                String note) {
            this.menuItemId = menuItemId;
            this.optionId = optionId;
            this.itemName = itemName == null ? "" : itemName;
            this.optionName = cleanOrNull(optionName);
            this.unitName = (unitName == null || unitName.isEmpty()) ? "Phần" : unitName;
            this.quantity = Math.max(1, quantity);
            this.unitPrice = Math.max(0L, unitPrice);
            this.note = cleanOrNull(note);
        }

        public long lineTotal() {
            return OrderMath.lineTotal(unitPrice, 0L, quantity);
        }

        public String cartKey() {
            String optPart = optionId == null ? "0" : Integer.toString(optionId);
            String notePart = note == null ? "" : OrderMath.normalizeSearch(note);
            return menuItemId + "|" + optPart + "|" + notePart;
        }

        public JSONObject toJson() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("menu_item_id", menuItemId);
            obj.put("menu_item_option_id", optionId == null ? JSONObject.NULL : optionId);
            obj.put("item_name_snapshot", itemName);
            obj.put("option_name_snapshot", optionName == null ? JSONObject.NULL : optionName);
            obj.put("unit_name_snapshot", unitName);
            obj.put("quantity", quantity);
            obj.put("unit_price", unitPrice);
            obj.put("line_total", lineTotal());
            obj.put("note", note == null ? JSONObject.NULL : note);
            return obj;
        }

        public static OrderLine fromJson(JSONObject obj) {
            int menuItemId = obj.optInt("menu_item_id", 0);
            Integer optionId = optIntOrNull(obj, "menu_item_option_id");
            if (optionId == null) optionId = optIntOrNull(obj, "option_id");
            String itemName = optFirstString(obj, "item_name_snapshot", "item_name", "name");
            String optionName = optFirstStringOrNull(obj, "option_name_snapshot", "service_option_name", "option_name");
            String unitName = optFirstString(obj, "unit_name_snapshot", "unit_name", "unit");
            int qty = Math.max(1, obj.optInt("quantity", obj.optInt("qty", 1)));
            long unitPrice = obj.optLong("unit_price", obj.optLong("price", 0L));
            String note = optCleanString(obj, "note");
            return new OrderLine(menuItemId, optionId, itemName, optionName, unitName, qty, unitPrice, note);
        }
    }

    public static final class OrderSummary {
        public final Long id;
        public final String orderCode;
        public final String status;
        public final String orderType;
        public final Integer tableId;
        public final String tableName;
        public final String orderTime;
        public final String paidAt;
        public final String settlementStatus;
        public final Integer fundAccountId;
        public final long subtotalAmount;
        public final long discountAmount;
        public final long totalAmount;
        public final Long actualReceivedAmount;
        public final long receivedDifference;
        public final String note;
        public final int version;
        public final String clientSyncId;
        public final List<OrderLine> items;

        public OrderSummary(
                Long id,
                String orderCode,
                String status,
                String orderType,
                Integer tableId,
                String tableName,
                String orderTime,
                String paidAt,
                String settlementStatus,
                Integer fundAccountId,
                long subtotalAmount,
                long discountAmount,
                long totalAmount,
                Long actualReceivedAmount,
                long receivedDifference,
                String note,
                int version,
                String clientSyncId,
                List<OrderLine> items) {
            this.id = id;
            this.orderCode = orderCode == null ? "" : orderCode;
            this.status = status == null ? "OPEN" : status.toUpperCase(Locale.ROOT);
            this.orderType = orderType == null ? "DINE_IN" : orderType.toUpperCase(Locale.ROOT);
            this.tableId = tableId;
            this.tableName = cleanOrNull(tableName);
            this.orderTime = orderTime == null ? "" : orderTime;
            this.paidAt = cleanOrNull(paidAt);
            this.settlementStatus = settlementStatus == null ? "" : settlementStatus.toUpperCase(Locale.ROOT);
            this.fundAccountId = fundAccountId;
            this.subtotalAmount = Math.max(0L, subtotalAmount);
            this.discountAmount = Math.max(0L, discountAmount);
            this.totalAmount = Math.max(0L, totalAmount);
            this.actualReceivedAmount = actualReceivedAmount;
            this.receivedDifference = receivedDifference;
            this.note = cleanOrNull(note);
            this.version = Math.max(0, version);
            this.clientSyncId = cleanOrNull(clientSyncId);
            this.items = Collections.unmodifiableList(
                    items == null ? new ArrayList<OrderLine>() : new ArrayList<>(items));
        }

        public int totalQty() {
            int sum = 0;
            for (OrderLine line : items) sum += line.quantity;
            return sum;
        }

        public boolean isTakeaway() {
            return "TAKEAWAY".equals(orderType) || tableId == null;
        }

        public boolean isPaid() {
            return "PAID".equals(status);
        }

        public boolean isDebt() {
            return "DEBT".equals(settlementStatus);
        }

        public static OrderSummary fromJson(JSONObject obj, Map<Integer, String> tableNames) {
            Long id = optLongOrNull(obj, "id");
            String orderCode = optCleanString(obj, "order_code");
            String status = optCleanString(obj, "status");
            String orderType = optCleanString(obj, "order_type");
            Integer tableId = optIntOrNull(obj, "table_id");
            String tableName = optCleanString(obj, "table_name");
            if (tableName == null && tableId != null && tableNames != null) {
                tableName = tableNames.get(tableId);
            }
            if (orderType == null) {
                orderType = tableId == null ? "TAKEAWAY" : "DINE_IN";
            }
            String orderTime = optCleanString(obj, "order_time");
            String paidAt = optCleanString(obj, "paid_at");
            String settlementStatus = optCleanString(obj, "settlement_status");
            Integer fundAccountId = optIntOrNull(obj, "fund_account_id");
            long discount = obj.optLong("discount_amount", 0L);
            long total = obj.optLong("total_amount", 0L);
            Long actualReceived = optLongOrNull(obj, "actual_received_amount");
            long diff = obj.optLong("received_difference", 0L);
            String note = optCleanString(obj, "note");
            int version = obj.optInt("version", 0);
            String clientSyncId = optCleanString(obj, "client_sync_id");
            if (clientSyncId == null) clientSyncId = optCleanString(obj, "sync_uid");

            List<OrderLine> lines = new ArrayList<>();
            long lineSum = 0L;
            JSONArray rawItems = obj.optJSONArray("items");
            if (rawItems != null) {
                for (int i = 0; i < rawItems.length(); i++) {
                    JSONObject itemObj = rawItems.optJSONObject(i);
                    if (itemObj == null) continue;
                    OrderLine line = OrderLine.fromJson(itemObj);
                    lines.add(line);
                    lineSum += line.lineTotal();
                }
            }
            long subtotal = obj.has("subtotal_amount") && !obj.isNull("subtotal_amount")
                    ? obj.optLong("subtotal_amount", lineSum)
                    : (lineSum > 0L ? lineSum : total + discount);
            if (total == 0L && subtotal > 0L && discount < subtotal) {
                total = subtotal - discount;
            }
            return new OrderSummary(
                    id, orderCode, status, orderType, tableId, tableName,
                    orderTime, paidAt, settlementStatus, fundAccountId,
                    subtotal, discount, total, actualReceived, diff,
                    note, version, clientSyncId, lines);
        }
    }

    public static final class BootstrapData {
        public final String storeId;
        public final String businessDay;
        public final String serverTime;
        public final List<Area> areas;
        public final List<TableInfo> tables;
        public final List<MenuGroup> menuGroups;
        public final List<MenuItem> menuItems;
        public final List<FundAccount> fundAccounts;
        public final List<OrderSummary> openOrders;
        public final List<OrderSummary> paidOrders;

        private final Map<Integer, String> areaNameById;
        private final Map<Integer, String> tableNameById;
        private final Map<Integer, OrderSummary> openOrderByTableId;

        public BootstrapData(
                String storeId,
                String businessDay,
                String serverTime,
                List<Area> areas,
                List<TableInfo> tables,
                List<MenuGroup> menuGroups,
                List<MenuItem> menuItems,
                List<FundAccount> fundAccounts,
                List<OrderSummary> openOrders,
                List<OrderSummary> paidOrders) {
            this.storeId = storeId == null ? "" : storeId;
            this.businessDay = businessDay == null ? "" : businessDay;
            this.serverTime = serverTime == null ? "" : serverTime;
            this.areas = Collections.unmodifiableList(areas);
            this.tables = Collections.unmodifiableList(tables);
            this.menuGroups = Collections.unmodifiableList(menuGroups);
            this.menuItems = Collections.unmodifiableList(menuItems);
            this.fundAccounts = Collections.unmodifiableList(fundAccounts);
            this.openOrders = Collections.unmodifiableList(openOrders);
            this.paidOrders = Collections.unmodifiableList(paidOrders);

            Map<Integer, String> areaMap = new HashMap<>();
            for (Area a : areas) areaMap.put(a.id, a.name);
            this.areaNameById = areaMap;

            Map<Integer, String> tableMap = new HashMap<>();
            for (TableInfo t : tables) tableMap.put(t.id, t.name);
            this.tableNameById = tableMap;

            Map<Integer, OrderSummary> openMap = new HashMap<>();
            for (OrderSummary o : openOrders) {
                if (o.tableId != null && !openMap.containsKey(o.tableId)) {
                    openMap.put(o.tableId, o);
                }
            }
            this.openOrderByTableId = openMap;
        }

        public String findAreaName(int areaId) {
            String name = areaNameById.get(areaId);
            return name == null ? "" : name;
        }

        public String findTableName(Integer tableId) {
            if (tableId == null) return "Mang về";
            String name = tableNameById.get(tableId);
            return name == null ? ("Bàn " + tableId) : name;
        }

        public OrderSummary findOpenOrderForTable(int tableId) {
            return openOrderByTableId.get(tableId);
        }

        public FundAccount defaultFundAccount() {
            for (FundAccount f : fundAccounts) {
                if (f.isActive && f.isDefault) return f;
            }
            for (FundAccount f : fundAccounts) {
                if (f.isActive) return f;
            }
            return null;
        }

        public String findFundAccountName(Integer id) {
            if (id == null) return null;
            for (FundAccount f : fundAccounts) {
                if (f.id == id) return f.name;
            }
            return null;
        }

        public static BootstrapData parse(JSONObject root) {
            String storeId = optCleanString(root, "store_id");
            String businessDay = optCleanString(root, "business_day");
            String serverTime = optCleanString(root, "server_time");

            // Areas
            List<Area> areas = new ArrayList<>();
            JSONArray rawAreas = optFirstArray(root, "areas", "restaurant_areas");
            if (rawAreas != null) {
                for (int i = 0; i < rawAreas.length(); i++) {
                    JSONObject obj = rawAreas.optJSONObject(i);
                    if (obj == null) continue;
                    boolean active = optBool(obj, "is_active", true);
                    if (!active) continue;
                    areas.add(new Area(
                            obj.optInt("id", i + 1),
                            optFirstString(obj, "name"),
                            obj.optInt("display_order", i),
                            true));
                }
            }
            Collections.sort(areas, Comparator.<Area>comparingInt(a -> a.displayOrder)
                    .thenComparingInt(a -> a.id));

            // Tables
            List<TableInfo> tables = new ArrayList<>();
            Map<Integer, String> tableNames = new HashMap<>();
            JSONArray rawTables = optFirstArray(root, "tables", "restaurant_tables");
            if (rawTables != null) {
                for (int i = 0; i < rawTables.length(); i++) {
                    JSONObject obj = rawTables.optJSONObject(i);
                    if (obj == null) continue;
                    boolean active = optBool(obj, "is_active", true);
                    if (!active) continue;
                    int id = obj.optInt("id", 0);
                    String name = optFirstString(obj, "name");
                    tableNames.put(id, name);
                    tables.add(new TableInfo(
                            id,
                            obj.optInt("area_id", 0),
                            name,
                            obj.optInt("seats", 0),
                            obj.optInt("display_order", i),
                            true));
                }
            }
            Collections.sort(tables, Comparator.<TableInfo>comparingInt(t -> t.displayOrder)
                    .thenComparingInt(t -> t.id));

            // Menu groups
            List<MenuGroup> groups = new ArrayList<>();
            Map<Integer, String> groupNames = new HashMap<>();
            JSONArray rawGroups = optFirstArray(root, "menu_groups", "categories");
            if (rawGroups != null) {
                for (int i = 0; i < rawGroups.length(); i++) {
                    JSONObject obj = rawGroups.optJSONObject(i);
                    if (obj == null) continue;
                    if (!optBool(obj, "is_active", true)) continue;
                    int id = obj.optInt("id", 0);
                    String name = optFirstString(obj, "name");
                    groupNames.put(id, name);
                    groups.add(new MenuGroup(id, name, obj.optInt("display_order", i)));
                }
            }
            Collections.sort(groups, Comparator.<MenuGroup>comparingInt(g -> g.displayOrder)
                    .thenComparingInt(g -> g.id));

            // Standalone options array if API returns flat menu_item_options
            Map<Integer, List<MenuOption>> flatOptionsByItem = new HashMap<>();
            JSONArray rawFlatOptions = root.optJSONArray("menu_item_options");
            if (rawFlatOptions != null) {
                for (int i = 0; i < rawFlatOptions.length(); i++) {
                    JSONObject o = rawFlatOptions.optJSONObject(i);
                    if (o == null || !optBool(o, "is_active", true)) continue;
                    MenuOption opt = parseOption(o, 0L, 0, i);
                    List<MenuOption> list = flatOptionsByItem.get(opt.menuItemId);
                    if (list == null) {
                        list = new ArrayList<>();
                        flatOptionsByItem.put(opt.menuItemId, list);
                    }
                    list.add(opt);
                }
            }

            // Menu items
            List<MenuItem> menuItems = new ArrayList<>();
            JSONArray rawMenu = optFirstArray(root, "menu_items", "menu");
            if (rawMenu != null) {
                for (int i = 0; i < rawMenu.length(); i++) {
                    JSONObject obj = rawMenu.optJSONObject(i);
                    if (obj == null || !optBool(obj, "is_active", true)) continue;
                    int itemId = obj.optInt("id", 0);
                    String name = optFirstString(obj, "name");
                    int groupId = obj.optInt("menu_group_id", 0);
                    String groupName = optCleanString(obj, "menu_group_name");
                    if (groupName == null) groupName = groupNames.get(groupId);
                    if (groupName == null) groupName = "";
                    String unitName = optFirstString(obj, "unit_name", "unit");
                    if (unitName.isEmpty()) unitName = "Phần";
                    long basePrice = obj.optLong("base_price", obj.optLong("price", 0L));
                    int displayOrder = obj.optInt("display_order", i);

                    List<MenuOption> opts = new ArrayList<>();
                    JSONArray nestedOpts = obj.optJSONArray("options");
                    if (nestedOpts != null) {
                        for (int j = 0; j < nestedOpts.length(); j++) {
                            JSONObject o = nestedOpts.optJSONObject(j);
                            if (o == null || !optBool(o, "is_active", true)) continue;
                            opts.add(parseOption(o, basePrice, itemId, j));
                        }
                    } else if (flatOptionsByItem.containsKey(itemId)) {
                        for (MenuOption rawOpt : flatOptionsByItem.get(itemId)) {
                            long sale = OrderMath.unitPrice(basePrice, rawOpt.extraPrice);
                            opts.add(new MenuOption(
                                    rawOpt.id, itemId, rawOpt.name, rawOpt.extraPrice, sale, rawOpt.displayOrder));
                        }
                    }
                    menuItems.add(new MenuItem(
                            itemId, name, groupId, groupName, unitName, basePrice, displayOrder, opts));
                }
            }
            Collections.sort(menuItems, Comparator.<MenuItem>comparingInt(m -> m.displayOrder)
                    .thenComparing(m -> m.name.toLowerCase(Locale.ROOT)));

            // If menu_groups was omitted, synthesize from menu items
            if (groups.isEmpty() && !menuItems.isEmpty()) {
                Map<Integer, String> seen = new HashMap<>();
                for (MenuItem item : menuItems) {
                    if (item.menuGroupId > 0 && !item.menuGroupName.isEmpty() && !seen.containsKey(item.menuGroupId)) {
                        seen.put(item.menuGroupId, item.menuGroupName);
                        groups.add(new MenuGroup(item.menuGroupId, item.menuGroupName, groups.size()));
                    }
                }
            }

            // Fund accounts
            List<FundAccount> fundAccounts = new ArrayList<>();
            JSONArray rawFunds = root.optJSONArray("fund_accounts");
            if (rawFunds != null) {
                for (int i = 0; i < rawFunds.length(); i++) {
                    JSONObject obj = rawFunds.optJSONObject(i);
                    if (obj == null) continue;
                    boolean active = optBool(obj, "is_active", true);
                    if (!active) continue;
                    fundAccounts.add(new FundAccount(
                            obj.optInt("id", 0),
                            optFirstString(obj, "name"),
                            optFirstString(obj, "type"),
                            optCleanString(obj, "account_number"),
                            optBool(obj, "is_default", false),
                            true));
                }
            }
            Collections.sort(fundAccounts, (a, b) -> {
                if (a.isDefault != b.isDefault) return a.isDefault ? -1 : 1;
                return a.name.toLowerCase(Locale.ROOT).compareTo(b.name.toLowerCase(Locale.ROOT));
            });

            // Orders (open_orders + recent_paid_orders/paid_orders, or combined orders array)
            List<OrderSummary> openOrders = new ArrayList<>();
            List<OrderSummary> paidOrders = new ArrayList<>();
            JSONArray rawOpen = root.optJSONArray("open_orders");
            JSONArray rawPaid = optFirstArray(root, "recent_paid_orders", "paid_orders");
            if (rawOpen != null) {
                for (int i = 0; i < rawOpen.length(); i++) {
                    JSONObject o = rawOpen.optJSONObject(i);
                    if (o != null) openOrders.add(OrderSummary.fromJson(o, tableNames));
                }
            }
            if (rawPaid != null) {
                for (int i = 0; i < rawPaid.length(); i++) {
                    JSONObject o = rawPaid.optJSONObject(i);
                    if (o != null) paidOrders.add(OrderSummary.fromJson(o, tableNames));
                }
            }
            if (rawOpen == null && rawPaid == null) {
                JSONArray rawOrders = optFirstArray(root, "orders", "sales_orders");
                if (rawOrders != null) {
                    for (int i = 0; i < rawOrders.length(); i++) {
                        JSONObject o = rawOrders.optJSONObject(i);
                        if (o == null) continue;
                        OrderSummary summary = OrderSummary.fromJson(o, tableNames);
                        if ("OPEN".equals(summary.status)) {
                            openOrders.add(summary);
                        } else if ("PAID".equals(summary.status)) {
                            paidOrders.add(summary);
                        }
                    }
                }
            }

            return new BootstrapData(
                    storeId, businessDay, serverTime,
                    areas, tables, groups, menuItems, fundAccounts,
                    openOrders, paidOrders);
        }

        private static MenuOption parseOption(JSONObject o, long basePrice, int fallbackItemId, int index) {
            int id = o.optInt("id", 0);
            int itemId = o.optInt("menu_item_id", fallbackItemId);
            String name = optFirstString(o, "service_option_name", "option_name", "name");
            boolean hasExtra = o.has("extra_price") && !o.isNull("extra_price");
            boolean hasSale = o.has("sale_price") && !o.isNull("sale_price");
            long extra = hasExtra ? o.optLong("extra_price", 0L) : 0L;
            long sale = hasSale ? o.optLong("sale_price", 0L) : OrderMath.unitPrice(basePrice, extra);
            if (!hasExtra && hasSale && basePrice > 0L) {
                extra = Math.max(0L, sale - basePrice);
            }
            int displayOrder = o.optInt("display_order", index);
            return new MenuOption(id, itemId, name, extra, sale, displayOrder);
        }
    }

    private static JSONArray optFirstArray(JSONObject obj, String... keys) {
        for (String key : keys) {
            JSONArray arr = obj.optJSONArray(key);
            if (arr != null) return arr;
        }
        return null;
    }

    private static String optFirstString(JSONObject obj, String... keys) {
        for (String key : keys) {
            String value = optCleanString(obj, key);
            if (value != null) return value;
        }
        return "";
    }

    private static String optFirstStringOrNull(JSONObject obj, String... keys) {
        for (String key : keys) {
            String value = optCleanString(obj, key);
            if (value != null) return value;
        }
        return null;
    }

    private static String optCleanString(JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        return cleanOrNull(obj.optString(key, ""));
    }

    private static String cleanOrNull(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static Integer optIntOrNull(JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        try {
            return obj.getInt(key);
        } catch (JSONException e) {
            String s = obj.optString(key, "").trim();
            if (s.isEmpty()) return null;
            try {
                return Integer.parseInt(s);
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
    }

    private static Long optLongOrNull(JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        try {
            return obj.getLong(key);
        } catch (JSONException e) {
            String s = obj.optString(key, "").trim();
            if (s.isEmpty()) return null;
            try {
                return Long.parseLong(s);
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
    }

    private static boolean optBool(JSONObject obj, String key, boolean fallback) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return fallback;
        Object raw = obj.opt(key);
        if (raw instanceof Boolean) return (Boolean) raw;
        if (raw instanceof Number) return ((Number) raw).intValue() != 0;
        String text = String.valueOf(raw).trim().toLowerCase(Locale.ROOT);
        if ("true".equals(text) || "1".equals(text)) return true;
        if ("false".equals(text) || "0".equals(text)) return false;
        return fallback;
    }
}

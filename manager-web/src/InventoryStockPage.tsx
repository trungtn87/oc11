import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Card,
  Form,
  Grid,
  Input,
  message,
  Modal,
  Select,
  Space,
  Statistic,
  Switch,
  Table,
  Tag,
  Typography
} from "antd";
import type { TableProps } from "antd";
import { parseQuantity, quantityText } from "./quantity";
import { displayStockQuantity, displayStockUnit, stockInventoryValue } from "./stockDisplay";

import {
  createStocktakeBatch,
  getInventoryItemHistory,
  getInventoryStock,
  getItemGroups,
  setItemStockTracking
} from "./api";
import type {
  InventoryItemHistory,
  InventoryMovement,
  InventoryStock,
  ItemGroup,
  StocktakeBatchInput
} from "./types";

const { Title, Text } = Typography;

type HistoryFilter = "ALL" | "PURCHASE" | "SALE" | "ADJUSTMENT" | "OTHER";
type TrackingFilter = "TRACKED" | "UNTRACKED" | "ALL";

function newSyncId() {
  return `web-${Date.now()}-${Math.random().toString(36).slice(2, 14)}`;
}

type AdjustmentForm = {
  actual_quantity: string;
  reason?: string;
  note?: string;
};

const countHint = "Nhập số lượng không âm, ví dụ 0 hoặc 1,5.";
const countFormat = new Intl.NumberFormat("vi-VN", { maximumSignificantDigits: 17 });

function countDelta(value: number | null, unit: string) {
  if (value === null) return "—";
  // Hide subtraction noise (2.001 - 2), without displaying a nonzero count as zero.
  const rounded = Number(value.toFixed(12));
  return `${value > 0 ? "+" : ""}${countFormat.format(rounded || value)} ${unit}`;
}

function number(value: number) {
  return new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 3
  }).format(value);
}

function money(value: number) {
  return new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 0
  }).format(value);
}

function todayInput() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function monthStartInput() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}-01`;
}

function formatDateTime(value: string | null) {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "short",
    timeStyle: "short"
  }).format(parsed);
}

function signed(value: number) {
  if (value > 0) return `+${number(value)}`;
  return number(value);
}

export default function InventoryStockPage() {
  const [stocks, setStocks] = useState<InventoryStock[]>([]);
  const [groups, setGroups] = useState<ItemGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const stockRequestVersion = useRef(0);
  const [groupFilter, setGroupFilter] = useState<number | "all">("all");
  const [trackingFilter, setTrackingFilter] = useState<TrackingFilter>("TRACKED");
  const [trackingSavingId, setTrackingSavingId] = useState<number | null>(null);
  const [asOf, setAsOf] = useState("");

  const historyRequest = useRef(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItem, setHistoryItem] = useState<InventoryStock | null>(null);
  const [history, setHistory] = useState<InventoryItemHistory | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyFrom, setHistoryFrom] = useState(monthStartInput());
  const [historyTo, setHistoryTo] = useState(todayInput());
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>("ALL");

  const [adjustmentOpen, setAdjustmentOpen] = useState(false);
  const [adjustmentItem, setAdjustmentItem] = useState<InventoryStock | null>(null);
  const [adjustmentSaving, setAdjustmentSaving] = useState(false);
  const [singleSyncId, setSingleSyncId] = useState("");
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkDraft, setBulkDraft] = useState<Record<number, string>>({});
  const [bulkPending, setBulkPending] = useState<StocktakeBatchInput | null>(null);
  const [adjustmentForm] = Form.useForm<AdjustmentForm>();
  const actualQuantity = parseQuantity(Form.useWatch("actual_quantity", adjustmentForm));
  const { md } = Grid.useBreakpoint();

  const [messageApi, messageContext] = message.useMessage();

  const loadStock = async () => {
    const requestVersion = ++stockRequestVersion.current;
    try {
      setLoading(true);
      const data = await getInventoryStock({
        search: search || undefined,
        group_id: groupFilter === "all" ? undefined : groupFilter,
        as_of: asOf || undefined,
        tracking: trackingFilter
      });
      if (requestVersion === stockRequestVersion.current) {
        setStocks(data);
      }
    } catch (error) {
      if (requestVersion === stockRequestVersion.current) {
        messageApi.error(
          error instanceof Error ? error.message : "Không tải được tồn kho."
        );
      }
    } finally {
      if (requestVersion === stockRequestVersion.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void getItemGroups().then(setGroups).catch((error) => {
      messageApi.error(
        error instanceof Error ? error.message : "Không tải được nhóm hàng."
      );
    });
  }, []);

  // Search/filter automatically after a short pause; Enter still searches immediately.
  useEffect(() => {
    const timeout = window.setTimeout(() => void loadStock(), 300);
    return () => window.clearTimeout(timeout);
  }, [search, groupFilter, trackingFilter, asOf]);

  const loadHistory = async (
    itemId: number,
    from = historyFrom,
    to = historyTo,
    type = historyFilter
  ) => {
    const version = ++historyRequest.current;
    try {
      setHistoryLoading(true);
      const result = await getInventoryItemHistory(itemId, { from, to, type });
      if (version === historyRequest.current) setHistory(result);
    } catch (error) {
      if (version !== historyRequest.current) return;
      messageApi.error(
        error instanceof Error ? error.message : "Không tải được lịch sử tồn kho."
      );
    } finally {
      if (version === historyRequest.current) setHistoryLoading(false);
    }
  };

  const closeHistory = () => {
    historyRequest.current++;
    setHistoryOpen(false);
  };

  const openHistory = async (row: InventoryStock) => {
    setHistory(null);
    setHistoryItem(row);
    setHistoryFrom(monthStartInput());
    setHistoryTo(todayInput());
    setHistoryFilter("ALL");
    setHistoryOpen(true);
    await loadHistory(row.item_id, monthStartInput(), todayInput(), "ALL");
  };

  const openAdjustment = (row: InventoryStock) => {
    if (asOf || !row.is_stock_tracked) return;
    setSingleSyncId(newSyncId());
    setAdjustmentItem(row);
    setAdjustmentOpen(true);
  };

  useEffect(() => {
    if (!adjustmentItem) return;
    adjustmentForm.resetFields();
    adjustmentForm.setFieldsValue({
      actual_quantity: adjustmentItem.stock_quantity < 0 ? "" : quantityText.format(adjustmentItem.stock_quantity),
      reason: "Đối chiếu tồn"
    });
  }, [adjustmentItem, adjustmentForm]);

  const saveAdjustment = async () => {
    if (!adjustmentItem) return;

    try {
      const values = await adjustmentForm.validateFields();
      const count = parseQuantity(values.actual_quantity);
      if (count === null) return;
      setAdjustmentSaving(true);

      const payload: StocktakeBatchInput = {
        client_sync_id: singleSyncId,
        reason: values.reason?.trim() || "Đối chiếu tồn",
        note: values.note?.trim() || undefined,
        items: [{
          item_id: adjustmentItem.item_id,
          expected_quantity: adjustmentItem.stock_quantity,
          expected_revision: adjustmentItem.stock_revision,
          actual_quantity: count
        }]
      };

      const created = await createStocktakeBatch(payload);
      const line = created.items[0];
      messageApi.success(
        line.quantity_delta === 0
          ? "Đã ghi nhận mốc đối chiếu. Tồn thực tế khớp dữ liệu."
          : `Đã đối chiếu tồn, chênh lệch ${countDelta(line.quantity_delta, line.smallest_unit_name)}.`
      );

      setAdjustmentOpen(false);
      setAdjustmentItem(null);
      await loadStock();

      if (historyItem?.item_id === line.item_id && historyOpen) {
        await loadHistory(line.item_id);
      }
    } catch (error) {
      if (error instanceof Error) {
        messageApi.error(error.message);
      }
    } finally {
      setAdjustmentSaving(false);
    }
  };

  const toggleTracking = async (row: InventoryStock, enabled: boolean) => {
    try {
      setTrackingSavingId(row.item_id);
      await setItemStockTracking(row.item_id, enabled);
      messageApi.success(enabled ? "Đã bật theo dõi kho." : "Đã ngừng theo dõi kho.");
      await loadStock();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không cập nhật được theo dõi kho.");
    } finally {
      setTrackingSavingId(null);
    }
  };

  const openBulk = () => {
    if (asOf) return;
    setBulkDraft({});
    setBulkPending(null);
    setBulkOpen(true);
  };

  // Validate the entire draft, including counts on other pages. Blank rows
  // are uncounted, whereas an explicit zero records an empty stock.
  const bulkRows = !bulkOpen ? [] : stocks.filter((row) => row.is_stock_tracked).map((row) => {
    const text = bulkDraft[row.item_id] ?? "";
    const count = parseQuantity(text);
    return {
      ...row, text, count,
      invalid: text.trim() !== "" && count === null,
      difference: countDelta(count === null ? null : count - row.stock_quantity, row.smallest_unit_name)
    };
  });
  const invalidRow = bulkRows.find((row) => row.invalid);

  const saveBulk = async () => {
    if (!bulkPending && invalidRow) return;
    const items = bulkRows.flatMap((row) => row.count === null ? [] : [{
      item_id: row.item_id,
      expected_quantity: row.stock_quantity,
      expected_revision: row.stock_revision,
      actual_quantity: row.count
    }]);
    if (!bulkPending && items.length === 0) {
      messageApi.warning("Nhập số thực tế cho ít nhất một mặt hàng.");
      return;
    }
    const request: StocktakeBatchInput = bulkPending ?? {
      client_sync_id: newSyncId(),
      reason: "Kiểm kho trên web",
      items
    };
    // Reuse the exact same payload after a connection timeout.
    setBulkPending(request);
    try {
      setBulkSaving(true);
      const created = await createStocktakeBatch(request);
      messageApi.success(`Đã lưu kiểm kho ${created.items.length} mặt hàng (${created.adjustment_code}).`);
      setBulkOpen(false);
      setBulkPending(null);
      setBulkDraft({});
      await loadStock();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không lưu được kiểm kho. Có thể thử gửi lại.");
    } finally {
      setBulkSaving(false);
    }
  };

  const stockCount = stocks.length;
  const negativeCount = useMemo(
    () => stocks.filter((row) => row.stock_quantity < 0).length,
    [stocks]
  );
  const zeroCount = useMemo(
    () => stocks.filter((row) => Math.abs(row.stock_quantity) < 1e-9).length,
    [stocks]
  );
  const totalValue = stocks.reduce((sum, row) => sum + (stockInventoryValue(row) ?? 0), 0);
  const unpricedCount = stocks.filter(
    (row) => row.stock_quantity > 0 && stockInventoryValue(row) === null
  ).length;

  const columns: TableProps<InventoryStock>["columns"] = [
    {
      title: "Hàng hóa",
      dataIndex: "item_name",
      key: "item_name",
      minWidth: 190,
      render: (value: string, row) => (
        <Button
          type="link"
          className="stock-item-link"
          onClick={() => void openHistory(row)}
        >
          {value}
        </Button>
      )
    },
    {
      title: "Tồn theo dữ liệu",
      dataIndex: "stock_quantity",
      key: "stock_quantity",
      width: 145,
      align: "right",
      onCell: (row) => ({ className: row.stock_quantity === 0 ? "stock-zero-cell" : undefined }),
      sorter: (a, b) => a.stock_quantity - b.stock_quantity,
      defaultSortOrder: "ascend",
      render: (_, row) => (
        <Text
          strong
          className={row.stock_quantity < 0 ? "stock-quantity stock-negative" : "stock-quantity"}
        >
          {number(displayStockQuantity(row))}
        </Text>
      )
    },
    {
      title: "ĐVT",
      key: "display_unit",
      width: 90,
      render: (_, row) => displayStockUnit(row)
    },
    {
      title: "Giá nhập gần nhất",
      key: "last_purchase_price",
      width: 160,
      align: "right",
      render: (_, row) =>
        row.last_purchase_unit_price === null ? (
          <Text type="secondary">—</Text>
        ) : (
          <div className="stock-price-cell">
            <Text>{money(row.last_purchase_unit_price)} đ</Text>
            <Text type="secondary">/{row.last_purchase_unit_name}</Text>
          </div>
        )
    },
    {
      title: "Giá trị tồn",
      key: "stock_value",
      width: 150,
      align: "right",
      render: (_, row) => {
        const value = stockInventoryValue(row);
        return value === null ? <Text type="secondary">—</Text> : <Text>{money(value)} đ</Text>;
      }
    },
    {
      title: "Lần nhập cuối",
      key: "last_purchase_time",
      width: 145,
      render: (_, row) => (
        <div className="stock-date-cell">
          <Text>{formatDateTime(row.last_purchase_time)}</Text>
          {row.last_purchase_receipt_code && (
            <Text type="secondary">{row.last_purchase_receipt_code}</Text>
          )}
        </div>
      )
    },
    {
      title: "Đối chiếu gần nhất",
      key: "last_reconciled_at",
      width: 155,
      render: (_, row) =>
        row.last_reconciled_at ? (
          <div className="stock-date-cell">
            <Text>{formatDateTime(row.last_reconciled_at)}</Text>
            <Text type="secondary">
              {number(row.last_reconciled_quantity ?? 0)} {row.smallest_unit_name}
            </Text>
          </div>
        ) : (
          <Text type="secondary">Chưa đối chiếu</Text>
        )
    },
    {
      title: "Theo dõi",
      key: "is_stock_tracked",
      width: 120,
      render: (_, row) => (
        <Switch
          size="small"
          checked={row.is_stock_tracked}
          loading={trackingSavingId === row.item_id}
          disabled={trackingSavingId !== null}
          onChange={(checked) => void toggleTracking(row, checked)}
          checkedChildren="Bật"
          unCheckedChildren="Tắt"
        />
      )
    },
    {
      title: "Thao tác",
      key: "action",
      width: 150,
      fixed: "right",
      render: (_, row) => (
        <Space size={2}>
          <Button type="link" onClick={() => void openHistory(row)}>
            Lịch sử
          </Button>
          <Button
            type="link"
            disabled={Boolean(asOf) || !row.is_stock_tracked}
            onClick={() => openAdjustment(row)}
          >
            Đối chiếu
          </Button>
        </Space>
      )
    }
  ];

  const historyColumns: TableProps<InventoryMovement>["columns"] = [
    {
      title: "Thời gian",
      dataIndex: "movement_time",
      key: "movement_time",
      width: 145,
      render: (value: string) => formatDateTime(value)
    },
    {
      title: "Nghiệp vụ",
      dataIndex: "movement_label",
      key: "movement_label",
      width: 130,
      render: (value: string, row) => {
        const color =
          row.movement_kind === "PURCHASE"
            ? "green"
            : row.movement_kind === "SALE"
              ? "blue"
              : row.movement_kind === "ADJUSTMENT"
                ? "gold"
                : undefined;
        return <Tag color={color}>{value}</Tag>;
      }
    },
    {
      title: "Chứng từ",
      dataIndex: "reference_code",
      key: "reference_code",
      width: 130,
      render: (value: string | null) => value || <Text type="secondary">—</Text>
    },
    {
      title: "Biến động",
      dataIndex: "quantity_delta",
      key: "quantity_delta",
      width: 120,
      align: "right",
      render: (value: number) => (
        <Text strong type={value < 0 ? "danger" : value > 0 ? "success" : undefined}>
          {signed(value)}
        </Text>
      )
    },
    {
      title: "Tồn sau",
      dataIndex: "running_quantity",
      key: "running_quantity",
      width: 115,
      align: "right",
      render: (value: number) => <Text strong>{number(value)}</Text>
    },
    {
      title: "Ghi chú",
      dataIndex: "note",
      key: "note",
      render: (value: string | null) => value || <Text type="secondary">—</Text>
    }
  ];

  const adjustmentDifference =
    adjustmentItem && actualQuantity !== null
      ? actualQuantity - adjustmentItem.stock_quantity
      : null;

  return (
    <>
      {messageContext}

      <div className="page-heading stock-page-heading">
        <div>
          <Title level={2}>Tồn kho thực tế</Title>
          <Text type="secondary">
            Số tồn được tính theo dữ liệu nhập hàng, bán hàng và các lần đối chiếu thực tế.
          </Text>
        </div>
      </div>

      <div className="stock-summary-grid">
        <Card size="small">
          <Statistic title="Mặt hàng" value={stockCount} />
        </Card>
        <Card size="small">
          <Statistic title="Đang bằng 0" value={zeroCount} />
        </Card>
        <Card size="small">
          <Statistic
            title="Tồn âm cần kiểm tra"
            value={negativeCount}
            valueStyle={negativeCount > 0 ? { color: "#cf1322" } : undefined}
          />
        </Card>
        <Card size="small">
          <Statistic
            title="Tổng giá trị hàng hóa"
            value={totalValue}
            suffix="đ"
            formatter={(value) => money(Number(value))}
          />
          {unpricedCount > 0 && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              Chưa tính {unpricedCount} mặt hàng tồn dương chưa có giá nhập
            </Text>
          )}
        </Card>
      </div>

      <div className="toolbar stock-toolbar">
        <Button type="primary" onClick={openBulk} disabled={Boolean(asOf)}>
          + Kiểm kho nhiều mặt hàng
        </Button>
        <Input.Search
          allowClear
          placeholder="Tìm mặt hàng..."
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onSearch={() => void loadStock()}
          className="search-box"
        />

        <Select<number | "all">
          value={groupFilter}
          onChange={setGroupFilter}
          style={{ minWidth: 190 }}
          options={[
            { value: "all", label: "Tất cả nhóm" },
            ...groups.map((group) => ({
              value: group.id,
              label: group.name
            }))
          ]}
        />

        <Select<TrackingFilter>
          value={trackingFilter}
          onChange={setTrackingFilter}
          style={{ minWidth: 180 }}
          options={[
            { value: "TRACKED", label: "Đang theo dõi" },
            { value: "UNTRACKED", label: "Ngừng theo dõi" },
            { value: "ALL", label: "Tất cả hàng hóa" }
          ]}
        />

        <Input
          type="date"
          value={asOf}
          onChange={(event) => setAsOf(event.target.value)}
          style={{ width: 155 }}
          title="Để trống để xem tồn hiện tại"
        />

        <Button type="primary" onClick={() => void loadStock()}>
          Lấy dữ liệu
        </Button>

        {(search || groupFilter !== "all" || trackingFilter !== "TRACKED" || asOf) && (
          <Button
            onClick={() => {
              setSearch("");
              setGroupFilter("all");
              setTrackingFilter("TRACKED");
              setAsOf("");
              // Filter effect refreshes the list with the default values.
            }}
          >
            Bỏ lọc
          </Button>
        )}

        <Text type="secondary" className="stock-asof-hint">
          {asOf ? `Tồn đến hết ngày ${asOf}` : "Tồn hiện tại"}
        </Text>
      </div>

      <div className="table-card stock-table">
        <Table<InventoryStock>
          rowKey="item_id"
          loading={loading}
          columns={columns}
          dataSource={stocks}
          rowClassName={(row) => row.stock_quantity < 0 ? "stock-negative-row" : ""}
          pagination={{ pageSize: 40, showSizeChanger: false }}
          scroll={{ x: 1300 }}
          locale={{ emptyText: "Chưa có dữ liệu tồn kho." }}
        />
      </div>

      <Modal
        open={bulkOpen}
        title="Kiểm kho nhiều mặt hàng"
        width="min(950px, 96vw)"
        okText={bulkPending ? "Thử đồng bộ lại" : "Lưu kiểm kho"}
        okButtonProps={{ disabled: !bulkPending && Boolean(invalidRow) }}
        cancelText="Đóng"
        confirmLoading={bulkSaving}
        onOk={() => void saveBulk()}
        onCancel={() => {
          setBulkOpen(false);
          setBulkDraft({});
          setBulkPending(null);
        }}
      >
        <Text type="secondary">
          Nhập số lượng đếm được vào các ô cần kiểm. Để trống những mặt hàng chưa kiểm.
          Chỉ những dòng đã nhập mới được ghi vào phiếu kiểm kho. Đơn vị là đơn vị nhỏ nhất.
        </Text>
        {invalidRow && (
          <div role="alert" style={{ marginTop: 8 }}>
            <Text type="danger">Kiểm tra số đếm của {invalidRow.item_name}. {countHint}</Text>
          </div>
        )}
        {bulkPending && (
          <div style={{ marginTop: 12 }}>
            <Text type="warning">
              Đã thử gửi phiếu này. Giữ nguyên dữ liệu để gửi lại an toàn nếu mất kết nối.
              Muốn sửa số đếm, đóng phiếu và tải tồn kho mới trước khi kiểm lại.
            </Text>
          </div>
        )}
        <div style={{ marginTop: 16 }}>
          <Table<typeof bulkRows[number]>
            rowKey="item_id"
            size="small"
            pagination={{ pageSize: 30 }}
            scroll={{ y: 440 }}
            dataSource={bulkRows}
            columns={[
              {
                title: "Hàng hóa", key: "item_name",
                render: (_, row) => md ? row.item_name : (
                  <>
                    <strong>{row.item_name}</strong>
                    <div>Tồn {countFormat.format(row.stock_quantity)} {row.smallest_unit_name}</div>
                    <div>Chênh lệch {row.difference}</div>
                  </>
                )
              },
              {
                title: "Tồn hệ thống",
                key: "system",
                responsive: ["md"],
                width: 150,
                align: "right",
                render: (_, row) => `${countFormat.format(row.stock_quantity)} ${row.smallest_unit_name}`
              },
              {
                title: "Thực tế đếm được",
                key: "actual",
                width: 155,
                render: (_, row) => (
                  <Input
                    aria-label={`Số đếm ${row.item_name} (${row.smallest_unit_name})`}
                    inputMode="decimal"
                    placeholder="Chưa kiểm"
                    status={row.invalid ? "error" : undefined}
                    disabled={bulkPending !== null || bulkSaving}
                    value={row.text}
                    onChange={(event) => {
                      const text = event.target.value;
                      setBulkDraft((previous) => ({ ...previous, [row.item_id]: text }));
                    }}
                  />
                )
              },
              {
                title: "Chênh lệch",
                key: "difference",
                responsive: ["md"],
                width: 135,
                align: "right",
                dataIndex: "difference"
              }
            ]}
          />
        </div>
      </Modal>

      <Modal
        open={historyOpen}
        width="min(1120px, 96vw)"
        title={
          historyItem
            ? `Lịch sử tồn kho - ${historyItem.item_name}`
            : "Lịch sử tồn kho"
        }
        footer={<Button onClick={closeHistory}>Đóng</Button>}
        onCancel={closeHistory}
        className="stock-history-modal"
      >
        <div className="stock-history-toolbar">
          <div>
            <Text type="secondary">Từ ngày</Text>
            <Input
              type="date"
              value={historyFrom}
              onChange={(event) => setHistoryFrom(event.target.value)}
            />
          </div>
          <div>
            <Text type="secondary">Đến ngày</Text>
            <Input
              type="date"
              value={historyTo}
              onChange={(event) => setHistoryTo(event.target.value)}
            />
          </div>
          <div>
            <Text type="secondary">Nghiệp vụ</Text>
            <Select<HistoryFilter>
              value={historyFilter}
              onChange={setHistoryFilter}
              options={[
                { value: "ALL", label: "Tất cả" },
                { value: "PURCHASE", label: "Nhập hàng" },
                { value: "SALE", label: "Bán hàng" },
                { value: "ADJUSTMENT", label: "Đối chiếu tồn" },
                { value: "OTHER", label: "Khác" }
              ]}
            />
          </div>
          <Button
            type="primary"
            loading={historyLoading}
            disabled={!historyItem}
            onClick={() => {
              if (historyItem) {
                void loadHistory(historyItem.item_id);
              }
            }}
          >
            Lấy dữ liệu
          </Button>
        </div>

        {history && (
          <>
            <div className="stock-history-summary">
              <div>
                <Text type="secondary">Tồn đầu kỳ</Text>
                <strong>{number(history.summary.opening_quantity)}</strong>
              </div>
              <div>
                <Text type="secondary">Nhập trong kỳ</Text>
                <strong>{signed(history.summary.purchase_delta)}</strong>
              </div>
              <div>
                <Text type="secondary">Xuất bán</Text>
                <strong>{signed(history.summary.sales_delta)}</strong>
              </div>
              <div>
                <Text type="secondary">Đối chiếu</Text>
                <strong>{signed(history.summary.adjustment_delta)}</strong>
              </div>
              <div className="stock-history-closing">
                <Text type="secondary">Tồn cuối kỳ</Text>
                <strong>
                  {number(history.summary.closing_quantity)} {history.smallest_unit_name}
                </strong>
              </div>
            </div>

            <div className="table-card">
              <Table<InventoryMovement>
                rowKey="id"
                size="small"
                loading={historyLoading}
                columns={historyColumns}
                dataSource={history.items}
                pagination={false}
                scroll={{ x: 850, y: 420 }}
                locale={{ emptyText: "Không có biến động trong khoảng thời gian này." }}
              />
            </div>
          </>
        )}
      </Modal>

      <Modal
        open={adjustmentOpen}
        title={
          adjustmentItem
            ? `Đối chiếu tồn - ${adjustmentItem.item_name}`
            : "Đối chiếu tồn"
        }
        width={520}
        okText="Xác nhận"
        okButtonProps={{ disabled: actualQuantity === null }}
        cancelText="Hủy"
        confirmLoading={adjustmentSaving}
        onCancel={() => {
          setAdjustmentOpen(false);
          setAdjustmentItem(null);
        }}
        onOk={() => void saveAdjustment()}
      >
        {adjustmentItem && (
          <>
            <div className="stock-adjustment-current">
              <div>
                <Text type="secondary">Tồn theo dữ liệu</Text>
                <strong>
                  {countFormat.format(adjustmentItem.stock_quantity)} {adjustmentItem.smallest_unit_name}
                </strong>
              </div>
              <div>
                <Text type="secondary">Chênh lệch</Text>
                <strong className={adjustmentDifference !== null && adjustmentDifference < 0 ? "stock-negative" : ""}>
                  {countDelta(adjustmentDifference, adjustmentItem.smallest_unit_name)}
                </strong>
              </div>
            </div>

            <Form<AdjustmentForm>
              form={adjustmentForm}
              layout="vertical"
              className="stock-adjustment-form"
            >
              <Form.Item
                label={`Tồn thực tế (${adjustmentItem.smallest_unit_name})`}
                required
              >
                <Space.Compact style={{ width: "100%" }}>
                  <Form.Item
                    name="actual_quantity"
                    noStyle
                    rules={[{ required: true, type: "number", transform: parseQuantity, message: countHint }]}
                  >
                    <Input
                      aria-label={`Tồn thực tế (${adjustmentItem.smallest_unit_name})`}
                      inputMode="decimal"
                      style={{ width: "100%" }}
                      autoFocus
                    />
                  </Form.Item>
                  <Button
                    onClick={() => adjustmentForm.setFieldValue("actual_quantity", "0")}
                  >
                    Hết hàng
                  </Button>
                </Space.Compact>
              </Form.Item>

              <Form.Item label="Lý do" name="reason">
                <Input placeholder="Đối chiếu tồn" />
              </Form.Item>

              <Form.Item label="Ghi chú" name="note">
                <Input.TextArea
                  rows={3}
                  placeholder="Không bắt buộc..."
                  maxLength={500}
                />
              </Form.Item>
            </Form>
          </>
        )}
      </Modal>
    </>
  );
}

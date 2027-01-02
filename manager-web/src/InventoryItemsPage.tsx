import { buildItemPayload, ensureDefaultRow, ensureSmallestRow, stockLevelBinding, type InventoryItemForm, type ConversionDraft } from "./itemConversions";
import { useEffect, useMemo, useState } from "react";
import { Button, Card, Form, Input, message, Modal, Select, Switch, Table, Tag, Typography } from "antd";
import type { TableProps } from "antd";
import { PlusOutlined } from "@ant-design/icons";
import { createInventoryItem, createItemGroup, createUnit, getInventoryItems, getItemGroups, getUnits, setItemStockTracking, updateInventoryItem } from "./api";
import type { InventoryItem, ItemGroup, Unit } from "./types";
import { parseQuantity, quantityText } from "./quantity";

type StatusFilter = "all" | "active" | "inactive";

type GroupForm = {
  name: string;
  note?: string;
  is_active: boolean;
};

type UnitForm = {
  name: string;
  is_active: boolean;
};

// Saved numbers are already in the smallest unit. Keep an edit with the pack
// size at the time of entry so changing the pack never rescales that quantity.
type StockLevel = number | null | { text: string; factor: number | null };
type ItemEditor = Omit<InventoryItemForm, "min_stock_quantity" | "target_stock_quantity"> & {
  min_stock_quantity?: StockLevel;
  target_stock_quantity?: StockLevel;
};

// null clears the level. undefined represents invalid input and must not be sent.
function readLevel(level?: StockLevel) {
  if (level == null || typeof level === "number") return level ?? null;
  const amount = parseQuantity(level.text);
  if (amount === null || !level.factor) return undefined;
  const quantity = stockLevelBinding(level.factor).normalize(amount);
  if (quantity === null || quantity > Number.MAX_SAFE_INTEGER || (quantity === 0 && amount > 0)) return undefined;
  return quantity;
}

function levelField(factor: number | null) {
  return {
    normalize: (text: string): StockLevel => text === "" ? null : { text, factor },
    getValueProps: (level?: StockLevel) => {
      const quantity = readLevel(level);
      if (level != null && typeof level === "object" && (level.factor === factor || quantity === undefined)) {
        return { value: level.text };
      }
      const { value } = stockLevelBinding(factor).getValueProps(quantity);
      return { value: value === null ? "" : quantityText.format(value) };
    },
    rules: [{
      validator: async (_: unknown, level?: StockLevel) => {
        if (readLevel(level) === undefined) throw new Error("Nhập số không âm, ví dụ 1,5 hoặc 1.5.");
      }
    }]
  };
}

const { Title, Text } = Typography;
const { TextArea } = Input;

export default function InventoryItemsPage() {
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [trackingSavingId, setTrackingSavingId] = useState<number | null>(null);
  const [groups, setGroups] = useState<ItemGroup[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [groupFilter, setGroupFilter] = useState<number | "all">("all");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [conversions, setConversions] = useState<ConversionDraft[]>([]);
  const [quickGroupOpen, setQuickGroupOpen] = useState(false);
  const [quickUnitOpen, setQuickUnitOpen] = useState(false);
  const [quickSaving, setQuickSaving] = useState(false);
  const [form] = Form.useForm<ItemEditor>();
  const [quickGroupForm] = Form.useForm<GroupForm>();
  const [quickUnitForm] = Form.useForm<UnitForm>();
  const [messageApi, messageContext] = message.useMessage();

  const loadData = async () => {
    try {
      setLoading(true);
      const [nextItems, nextGroups, nextUnits] = await Promise.all([
        getInventoryItems(),
        getItemGroups(),
        getUnits()
      ]);
      setItems(nextItems);
      setGroups(nextGroups);
      setUnits(nextUnits);
    } catch (error) {
      messageApi.error(
        error instanceof Error ? error.message : "Không tải được hàng hóa."
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const filteredItems = useMemo(() => {
    const keyword = search.trim().toLocaleLowerCase("vi");

    return items.filter((item) => {
      const matchesSearch =
        !keyword ||
        item.name.toLocaleLowerCase("vi").includes(keyword) ||
        (item.note ?? "").toLocaleLowerCase("vi").includes(keyword);

      const matchesStatus =
        statusFilter === "all" ||
        (statusFilter === "active" && item.is_active) ||
        (statusFilter === "inactive" && !item.is_active);

      const matchesGroup =
        groupFilter === "all" || item.item_group_id === groupFilter;

      return matchesSearch && matchesStatus && matchesGroup;
    });
  }, [items, search, statusFilter, groupFilter]);

  const activeGroups = groups.filter((group) => group.is_active);
  const activeUnits = units.filter((unit) => unit.is_active);

  const unitLabel = (unitId: number) =>
    units.find((unit) => unit.id === unitId)?.name ?? "đơn vị";

  const openQuickGroup = () => {
    quickGroupForm.resetFields();
    quickGroupForm.setFieldsValue({ is_active: true });
    setQuickGroupOpen(true);
  };

  const saveQuickGroup = async () => {
    try {
      const values = await quickGroupForm.validateFields();
      setQuickSaving(true);
      const created = await createItemGroup({
        name: values.name.trim(),
        note: values.note?.trim() || null,
        is_active: true
      });
      const nextGroups = await getItemGroups();
      setGroups(nextGroups);
      form.setFieldValue("item_group_id", created.id);
      setQuickGroupOpen(false);
      quickGroupForm.resetFields();
      messageApi.success("Đã thêm nhóm hàng hóa.");
    } catch (error) {
      if (error instanceof Error) {
        messageApi.error(error.message);
      }
    } finally {
      setQuickSaving(false);
    }
  };

  const openQuickUnit = () => {
    quickUnitForm.resetFields();
    quickUnitForm.setFieldsValue({ is_active: true });
    setQuickUnitOpen(true);
  };

  const saveQuickUnit = async () => {
    try {
      const values = await quickUnitForm.validateFields();
      setQuickSaving(true);
      const created = await createUnit({
        name: values.name.trim(),
        is_active: true
      });
      const nextUnits = await getUnits();
      setUnits(nextUnits);

      form.setFieldValue("default_unit_id", created.id);
      const currentSmallest = form.getFieldValue("smallest_unit_id") as number | undefined;
      if (!currentSmallest) {
        form.setFieldValue("smallest_unit_id", created.id);
        setConversions([
          {
            unit_id: created.id,
            quantity_in_smallest_unit: 1,
            is_active: true
          }
        ]);
      } else {
        setConversions((rows) =>
          ensureDefaultRow(rows, created.id, currentSmallest)
        );
      }

      setQuickUnitOpen(false);
      quickUnitForm.resetFields();
      messageApi.success("Đã thêm đơn vị tính.");
    } catch (error) {
      if (error instanceof Error) {
        messageApi.error(error.message);
      }
    } finally {
      setQuickSaving(false);
    }
  };

  const toggleStockTracking = async (item: InventoryItem, enabled: boolean) => {
    try {
      setTrackingSavingId(item.id);
      const updated = await setItemStockTracking(item.id, enabled);
      setItems((rows) => rows.map((row) => row.id === item.id ? updated : row));
      messageApi.success(enabled ? "Đã bật theo dõi kho." : "Đã ngừng theo dõi kho.");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không đổi được trạng thái theo dõi.");
    } finally {
      setTrackingSavingId(null);
    }
  };

  const openCreate = () => {
    const firstGroup = activeGroups[0]?.id;
    const firstUnit = activeUnits[0]?.id;

    setEditingItem(null);
    form.resetFields();
    form.setFieldsValue({
      item_group_id: firstGroup,
      default_unit_id: firstUnit,
      smallest_unit_id: firstUnit,
      is_active: true,
      is_stock_tracked: true
    });
    setConversions(
      firstUnit
        ? [{
            unit_id: firstUnit,
            quantity_in_smallest_unit: 1,
            is_active: true
          }]
        : []
    );
    setModalOpen(true);
  };

  const openEdit = (item: InventoryItem) => {
    setEditingItem(item);
    form.setFieldsValue({
      name: item.name,
      item_group_id: item.item_group_id,
      default_unit_id: item.default_unit_id,
      smallest_unit_id: item.smallest_unit_id,
      min_stock_quantity: item.min_stock_quantity,
      target_stock_quantity: item.target_stock_quantity,
      note: item.note ?? "",
      is_active: item.is_active,
      is_stock_tracked: item.is_stock_tracked
    });
    setConversions(
      item.conversions.map((conversion) => ({
        unit_id: conversion.unit_id,
        quantity_in_smallest_unit: conversion.quantity_in_smallest_unit,
        is_active: conversion.is_active
      }))
    );
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setEditingItem(null);
    setConversions([]);
    form.resetFields();
  };

  const handleSmallestUnitChange = (smallestUnitId: number) => {
    const defaultUnitId = form.getFieldValue("default_unit_id") as number | undefined;
    let next: ConversionDraft[] = [
      {
        unit_id: smallestUnitId,
        quantity_in_smallest_unit: 1,
        is_active: true
      }
    ];

    if (defaultUnitId) {
      next = ensureDefaultRow(next, defaultUnitId, smallestUnitId);
    }

    setConversions(next);
  };

  const handleDefaultUnitChange = (defaultUnitId: number) => {
    const smallestUnitId = form.getFieldValue("smallest_unit_id") as number | undefined;
    if (!smallestUnitId) {
      return;
    }

    setConversions((rows) =>
      ensureDefaultRow(rows, defaultUnitId, smallestUnitId)
    );
  };

  const addConversion = () => {
    const used = new Set(conversions.map((row) => row.unit_id));
    const available = activeUnits.find((unit) => !used.has(unit.id));

    if (!available) {
      messageApi.info("Không còn đơn vị nào để thêm quy đổi.");
      return;
    }

    setConversions((rows) => [
      ...rows,
      {
        unit_id: available.id,
        quantity_in_smallest_unit: null,
        is_active: true
      }
    ]);
  };

  const updateConversion = (
    index: number,
    patch: Partial<ConversionDraft>
  ) => {
    setConversions((rows) =>
      rows.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row
      )
    );
  };

  const removeConversion = (index: number) => {
    const defaultUnitId = form.getFieldValue("default_unit_id") as number | undefined;
    const smallestUnitId = form.getFieldValue("smallest_unit_id") as number | undefined;
    const row = conversions[index];

    if (
      row.unit_id === defaultUnitId ||
      row.unit_id === smallestUnitId
    ) {
      messageApi.warning("Không thể xóa đơn vị mặc định hoặc đơn vị nhỏ nhất.");
      return;
    }

    setConversions((rows) => rows.filter((_, rowIndex) => rowIndex !== index));
  };

  const saveItem = async () => {
    try {
      const values = await form.validateFields();
      const minimum = readLevel(values.min_stock_quantity);
      const target = readLevel(values.target_stock_quantity);
      if (minimum === undefined || target === undefined) return;
      const payload = buildItemPayload({
        ...values, min_stock_quantity: minimum, target_stock_quantity: target
      }, conversions, unitLabel);
      setSaving(true);

      if (editingItem) {
        await updateInventoryItem(editingItem.id, payload);
        messageApi.success("Đã cập nhật hàng hóa.");
      } else {
        await createInventoryItem(payload);
        messageApi.success("Đã thêm hàng hóa.");
      }

      closeModal();
      await loadData();
    } catch (error) {
      if (error instanceof Error) {
        messageApi.error(error.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const columns: TableProps<InventoryItem>["columns"] = [
    {
      title: "Tên hàng hóa",
      dataIndex: "name",
      key: "name",
      render: (name: string) => <Text strong>{name}</Text>
    },
    {
      title: "Nhóm hàng hóa",
      dataIndex: "item_group_name",
      key: "item_group_name",
      width: 180
    },
    {
      title: "Đơn vị mặc định",
      dataIndex: "default_unit_name",
      key: "default_unit_name",
      width: 160
    },
    {
      title: "Đơn vị nhỏ nhất",
      dataIndex: "smallest_unit_name",
      key: "smallest_unit_name",
      width: 160
    },
    {
      title: "Trạng thái",
      dataIndex: "is_active",
      key: "is_active",
      width: 160,
      render: (isActive: boolean) =>
        isActive ? (
          <Tag color="success">Đang sử dụng</Tag>
        ) : (
          <Tag>Ngừng sử dụng</Tag>
        )
    },
    {
      title: "Theo dõi kho",
      dataIndex: "is_stock_tracked",
      key: "is_stock_tracked",
      width: 145,
      render: (_: boolean, item) => (
        <Switch
          size="small"
          checked={item.is_stock_tracked}
          loading={trackingSavingId === item.id}
          disabled={trackingSavingId !== null}
          onChange={(checked) => void toggleStockTracking(item, checked)}
          checkedChildren="Theo dõi"
          unCheckedChildren="Ngừng"
        />
      )
    },
    {
      title: "Thao tác",
      key: "action",
      width: 100,
      render: (_, item) => (
        <Button type="link" onClick={() => openEdit(item)}>
          Sửa
        </Button>
      )
    }
  ];

  const missingMasterData = activeGroups.length === 0 || activeUnits.length === 0;
  const selectedSmallestUnitId = form.getFieldValue("smallest_unit_id") as number | undefined;
  const selectedDefaultUnitId = Form.useWatch("default_unit_id", form);
  const factor = conversions.find(row => row.unit_id === selectedDefaultUnitId)?.quantity_in_smallest_unit ?? null;
  const invalidConversion = conversions.find(row => row.quantity_in_smallest_unit === null);
  const levelBinding = levelField(factor);
  const minimum = readLevel(Form.useWatch("min_stock_quantity", form));
  const target = readLevel(Form.useWatch("target_stock_quantity", form));
  const unit = selectedDefaultUnitId ? unitLabel(selectedDefaultUnitId) : "";

  return (
    <>
      {messageContext}
      <div className="page-heading">
        <div>
          <Title level={2}>Hàng hóa</Title>
          <Text type="secondary">
            Dữ liệu cơ bản của hàng hóa, nhóm và quy đổi đơn vị. Giá nhập, giá bán,
            cost và tồn kho được quản lý ở nghiệp vụ riêng.
          </Text>
        </div>

        <Button
          type="primary"
          size="large"
          onClick={openCreate}
          disabled={missingMasterData}
        >
          + Thêm hàng hóa
        </Button>
      </div>

      {missingMasterData && (
        <Card className="item-master-warning" size="small">
          <Text type="warning">
            Cần có ít nhất một Nhóm hàng hóa và một Đơn vị tính đang sử dụng
            trước khi thêm hàng hóa.
          </Text>
        </Card>
      )}

      <div className="toolbar item-toolbar">
        <Input.Search
          allowClear
          placeholder="Tìm hàng hóa..."
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="search-box"
        />

        <Select<number | "all">
          value={groupFilter}
          onChange={setGroupFilter}
          className="status-filter"
          options={[
            { value: "all", label: "Tất cả nhóm" },
            ...groups.map((group) => ({
              value: group.id,
              label: group.is_active ? group.name : `${group.name} (ngừng)`
            }))
          ]}
        />

        <Select<StatusFilter>
          value={statusFilter}
          onChange={setStatusFilter}
          className="status-filter"
          options={[
            { value: "all", label: "Tất cả trạng thái" },
            { value: "active", label: "Đang sử dụng" },
            { value: "inactive", label: "Ngừng sử dụng" }
          ]}
        />
      </div>

      <div className="table-card">
        <Table<InventoryItem>
          rowKey="id"
          loading={loading}
          columns={columns}
          dataSource={filteredItems}
          pagination={false}
          scroll={{ x: 900 }}
          locale={{ emptyText: "Chưa có hàng hóa." }}
        />
      </div>

      <Modal
        forceRender
        open={modalOpen}
        width={665}
        title={editingItem ? "Sửa hàng hóa" : "Thêm hàng hóa"}
        okText="Lưu"
        okButtonProps={{ disabled: Boolean(invalidConversion) || minimum === undefined || target === undefined }}
        cancelText="Hủy"
        confirmLoading={saving}
        onCancel={closeModal}
        onOk={() => void saveItem()}
      >
        <Form<ItemEditor>
          form={form}
          layout="vertical"
          className="item-form"
        >
          <Form.Item
            label="Tên hàng hóa"
            name="name"
            rules={[
              { required: true, whitespace: true, message: "Nhập tên hàng hóa." },
              { max: 150, message: "Tên hàng hóa tối đa 150 ký tự." }
            ]}
          >
            <Input placeholder="Ví dụ: Ốc hương, Bia Tiger..." autoFocus />
          </Form.Item>

          <div className="item-form-grid">
            <Form.Item label="Nhóm hàng hóa" required>
              <div className="inline-master-field">
                <Form.Item
                  name="item_group_id"
                  noStyle
                  rules={[{ required: true, message: "Chọn nhóm hàng hóa." }]}
                >
                  <Select
                    showSearch
                    optionFilterProp="label"
                    options={groups.map((group) => ({
                      value: group.id,
                      label: group.is_active ? group.name : `${group.name} (ngừng sử dụng)`,
                      disabled: !group.is_active && editingItem?.item_group_id !== group.id
                    }))}
                  />
                </Form.Item>
                <Button
                  className="quick-add-button"
                  icon={<PlusOutlined />}
                  onClick={openQuickGroup}
                  title="Thêm nhanh nhóm hàng hóa"
                />
              </div>
            </Form.Item>

            <Form.Item label="Trạng thái" name="is_active" valuePropName="checked">
              <Switch checkedChildren="Đang sử dụng" unCheckedChildren="Ngừng" />
            </Form.Item>
            <Form.Item
              label="Theo dõi tồn kho"
              name="is_stock_tracked"
              valuePropName="checked"
              tooltip="Ngừng theo dõi không xóa tồn hoặc lịch sử nhập xuất kho."
            >
              <Switch checkedChildren="Theo dõi" unCheckedChildren="Ngừng" />
            </Form.Item>

            <Form.Item
              label="Đơn vị mặc định"
              tooltip="Phiếu nhập và các chức năng sẽ mặc định chọn đơn vị này, nhưng người dùng có thể đổi đơn vị."
              required
            >
              <div className="inline-master-field">
                <Form.Item
                  name="default_unit_id"
                  noStyle
                  rules={[{ required: true, message: "Chọn đơn vị mặc định." }]}
                >
                  <Select
                    showSearch
                    optionFilterProp="label"
                    onChange={handleDefaultUnitChange}
                    options={units.map((unit) => ({
                      value: unit.id,
                      label: unit.is_active ? unit.name : `${unit.name} (ngừng sử dụng)`,
                      disabled: !unit.is_active && editingItem?.default_unit_id !== unit.id
                    }))}
                  />
                </Form.Item>
                <Button
                  className="quick-add-button"
                  icon={<PlusOutlined />}
                  onClick={openQuickUnit}
                  title="Thêm nhanh đơn vị tính"
                />
              </div>
            </Form.Item>

            <Form.Item
              label="Đơn vị nhỏ nhất"
              name="smallest_unit_id"
              tooltip="Tồn kho, định lượng và cost sẽ quy đổi về đơn vị này; số lượng sẽ hiển thị theo đơn vị nhỏ nhất."
              rules={[{ required: true, message: "Chọn đơn vị nhỏ nhất." }]}
            >
              <Select
                showSearch
                optionFilterProp="label"
                onChange={handleSmallestUnitChange}
                options={units.map((unit) => ({
                  value: unit.id,
                  label: unit.is_active ? unit.name : `${unit.name} (ngừng sử dụng)`,
                  disabled: !unit.is_active && editingItem?.smallest_unit_id !== unit.id
                }))}
              />
            </Form.Item>
          </div>

          <div className="item-form-grid">
            <Form.Item label={`Tồn tối thiểu (${unit})`} name="min_stock_quantity" {...levelBinding}>
              <Input inputMode="decimal" disabled={!factor} placeholder="Không cảnh báo" />
            </Form.Item>
            <Form.Item label={`Tồn mục tiêu (${unit})`} name="target_stock_quantity" {...levelBinding}>
              <Input inputMode="decimal" disabled={!factor} placeholder="Dùng mức tối thiểu" />
            </Form.Item>
          </div>
          <Typography.Paragraph type="secondary">
            {factor ? "Khi tồn kho bằng hoặc dưới mức tối thiểu, hàng đang theo dõi sẽ hiện trong Cần đặt hàng."
              : "Nhập hệ số quy đổi cho đơn vị mặc định bên dưới để đặt mức tồn."}
          </Typography.Paragraph>

          <Form.Item
            label="Ghi chú"
            name="note"
            rules={[{ max: 500, message: "Ghi chú tối đa 500 ký tự." }]}
          >
            <TextArea rows={3} maxLength={500} showCount placeholder="Không bắt buộc..." />
          </Form.Item>
        </Form>

        <div className="conversion-section">
          <div className="conversion-heading">
            <div>
              <Text strong>Quy đổi đơn vị</Text>
              <div>
                <Text type="secondary">
                  Mỗi đơn vị được quy đổi về đơn vị nhỏ nhất. Đơn vị nhỏ nhất luôn = 1.
                </Text>
              </div>
            </div>
            <Button onClick={addConversion}>+ Thêm quy đổi</Button>
          </div>

          <div className="conversion-list">
            {conversions.map((row, index) => {
              const isSmallest = row.unit_id === selectedSmallestUnitId;
              const isDefault = row.unit_id === selectedDefaultUnitId;
              const usedByOtherRows = new Set(
                conversions
                  .filter((_, rowIndex) => rowIndex !== index)
                  .map((candidate) => candidate.unit_id)
              );

              return (
                <div className="conversion-row" key={`${row.unit_id}-${index}`}>
                  <Select
                    value={row.unit_id}
                    disabled={isSmallest || isDefault}
                    showSearch
                    optionFilterProp="label"
                    onChange={(unitId) =>
                      updateConversion(index, { unit_id: unitId })
                    }
                    options={units.map((unit) => ({
                      value: unit.id,
                      label: unit.name,
                      disabled:
                        usedByOtherRows.has(unit.id) ||
                        (!unit.is_active && unit.id !== row.unit_id)
                    }))}
                  />

                  <div className="conversion-factor">
                    <Text type="secondary">1 {unitLabel(row.unit_id)} =</Text>
                    <Input
                      aria-label={`Hệ số quy đổi ${unitLabel(row.unit_id)}`}
                      inputMode="decimal"
                      placeholder="Ví dụ 1,5"
                      status={row.quantity_in_smallest_unit === null ? "error" : undefined}
                      value={row.factorText ?? (row.quantity_in_smallest_unit === null
                        ? "" : quantityText.format(row.quantity_in_smallest_unit))}
                      disabled={isSmallest}
                      onChange={(event) => {
                        const factorText = event.target.value;
                        updateConversion(index, {
                          factorText,
                          quantity_in_smallest_unit: parseQuantity(factorText, 0.000001)
                        });
                      }}
                    />
                    <Text>{selectedSmallestUnitId ? unitLabel(selectedSmallestUnitId) : ""}</Text>
                  </div>

                  <Switch
                    checked={row.is_active}
                    disabled={isSmallest || isDefault}
                    onChange={(checked) =>
                      updateConversion(index, { is_active: checked })
                    }
                  />

                  <Button
                    danger
                    disabled={isSmallest || isDefault}
                    onClick={() => removeConversion(index)}
                  >
                    Xóa
                  </Button>
                </div>
              );
            })}
          </div>

          {invalidConversion && (
            <Text type="danger" role="alert">
              Nhập hệ số quy đổi cho {unitLabel(invalidConversion.unit_id)} từ 0,000001 trở lên, ví dụ 1,5.
            </Text>
          )}
          {selectedDefaultUnitId &&
            selectedSmallestUnitId &&
            selectedDefaultUnitId !== selectedSmallestUnitId && (
              <div className="conversion-example">
                <Text type="secondary">
                  Ví dụ: nếu đơn vị mặc định là thùng và đơn vị nhỏ nhất là lon,
                  khai báo 1 thùng = 24 lon.
                </Text>
              </div>
            )}
        </div>

        <div className="item-cost-note">
          <Text type="secondary">
            Giá nhập, giá bán, giá vốn và số lượng tồn không lưu tại đây.
          </Text>
        </div>

        {editingItem && (
          <div className="item-delete-note">
            <Text type="secondary">
              Hàng hóa không xóa; khi không còn dùng hãy chuyển sang trạng thái Ngừng sử dụng.
            </Text>
          </div>
        )}
      </Modal>

      <Modal
        forceRender
        open={quickGroupOpen}
        width={420}
        title="Thêm nhóm hàng hóa nhanh"
        okText="Thêm"
        cancelText="Hủy"
        confirmLoading={quickSaving}
        onCancel={() => setQuickGroupOpen(false)}
        onOk={() => void saveQuickGroup()}
      >
        <Form<GroupForm>
          form={quickGroupForm}
          layout="vertical"
          initialValues={{ is_active: true }}
          className="quick-master-form"
        >
          <Form.Item
            label="Tên nhóm hàng hóa"
            name="name"
            rules={[
              { required: true, whitespace: true, message: "Nhập tên nhóm hàng hóa." },
              { max: 150, message: "Tên nhóm tối đa 150 ký tự." }
            ]}
          >
            <Input autoFocus placeholder="Ví dụ: Gia vị, Đồ uống..." />
          </Form.Item>
          <Form.Item
            label="Ghi chú"
            name="note"
            rules={[{ max: 500, message: "Ghi chú tối đa 500 ký tự." }]}
          >
            <TextArea rows={2} placeholder="Không bắt buộc..." />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        forceRender
        open={quickUnitOpen}
        width={390}
        title="Thêm đơn vị nhanh"
        okText="Thêm"
        cancelText="Hủy"
        confirmLoading={quickSaving}
        onCancel={() => setQuickUnitOpen(false)}
        onOk={() => void saveQuickUnit()}
      >
        <Form<UnitForm>
          form={quickUnitForm}
          layout="vertical"
          initialValues={{ is_active: true }}
          className="quick-master-form"
        >
          <Form.Item
            label="Tên đơn vị"
            name="name"
            rules={[
              { required: true, whitespace: true, message: "Nhập tên đơn vị tính." },
              { max: 100, message: "Tên đơn vị tối đa 100 ký tự." }
            ]}
          >
            <Input autoFocus placeholder="Ví dụ: kg, g, chai, lon..." />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}

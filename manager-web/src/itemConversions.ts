import type { InventoryItemInput } from "./types";

export type InventoryItemForm = {
  name: string;
  item_group_id: number;
  default_unit_id: number;
  smallest_unit_id: number;
  note?: string;
  is_active: boolean;
  is_stock_tracked: boolean;
  min_stock_quantity?: number | null;
  target_stock_quantity?: number | null;
};

export type ConversionDraft = {
  unit_id: number;
  factorText?: string;
  quantity_in_smallest_unit: number | null;
  is_active: boolean;
};

export const ensureSmallestRow = (
  rows: ConversionDraft[],
  smallestUnitId: number
): ConversionDraft[] => {
  const withoutSmallest = rows.filter((row) => row.unit_id !== smallestUnitId);
  return [
    ...withoutSmallest,
    {
      unit_id: smallestUnitId,
      quantity_in_smallest_unit: 1,
      is_active: true
    }
  ];
};

export const ensureDefaultRow = (
  rows: ConversionDraft[],
  defaultUnitId: number,
  smallestUnitId: number
): ConversionDraft[] => {
  if (defaultUnitId === smallestUnitId) {
    return ensureSmallestRow(rows, smallestUnitId);
  }

  if (rows.some((row) => row.unit_id === defaultUnitId)) {
    return rows.map((row) =>
      row.unit_id === defaultUnitId ? { ...row, is_active: true } : row
    );
  }

  return [
    ...rows,
    {
      unit_id: defaultUnitId,
      quantity_in_smallest_unit: null,
      is_active: true
    }
  ];
};

// The form stores smallest units. Changing the default pack only changes
// the display, so opening or editing a conversion cannot rescale saved levels.
export function stockLevelBinding(factor: number | null) {
  return {
    getValueProps: (quantity?: number | null) => ({
      value: quantity == null || !factor ? null : Number((quantity / factor).toPrecision(15))
    }),
    normalize: (value: number | null) =>
      value == null || !factor ? null : Number((value * factor).toPrecision(15))
  };
}

export function buildItemPayload(values: InventoryItemForm, conversions: ConversionDraft[], unitLabel: (id: number) => string): InventoryItemInput {
  const normalized = ensureDefaultRow(
    ensureSmallestRow(conversions, values.smallest_unit_id),
    values.default_unit_id,
    values.smallest_unit_id
  );

  const invalid = normalized.find(
    (row) =>
      !Number.isFinite(row.quantity_in_smallest_unit) ||
      row.quantity_in_smallest_unit === null ||
      row.quantity_in_smallest_unit <= 0
  );

  if (invalid) {
    throw new Error(
      `Nhập hệ số quy đổi cho ${unitLabel(invalid.unit_id)}.`
    );
  }

  const duplicate = normalized.find(
    (row, index) =>
      normalized.findIndex((candidate) => candidate.unit_id === row.unit_id) !== index
  );

  if (duplicate) {
    throw new Error("Một đơn vị chỉ được khai báo một lần.");
  }

  const minimum = values.min_stock_quantity ?? null;
  const target = values.target_stock_quantity ?? null;
  if ([minimum, target].some(value => value != null && (!Number.isFinite(value) || value < 0))) {
    throw new Error("Mức tồn phải là số không âm.");
  }
  if (minimum !== null && target !== null && target < minimum) {
    throw new Error("Tồn mục tiêu phải lớn hơn hoặc bằng tồn tối thiểu.");
  }
  return {
    name: values.name.trim(),
    min_stock_quantity: minimum,
    target_stock_quantity: target,
    item_group_id: values.item_group_id,
    default_unit_id: values.default_unit_id,
    smallest_unit_id: values.smallest_unit_id,
    note: values.note?.trim() || null,
    is_active: values.is_active,
    is_stock_tracked: values.is_stock_tracked,
    conversions: normalized.map((row) => ({
      unit_id: row.unit_id,
      quantity_in_smallest_unit: row.quantity_in_smallest_unit as number,
      is_active:
        row.unit_id === values.default_unit_id ||
        row.unit_id === values.smallest_unit_id
          ? true
          : row.is_active
    }))
  };
}

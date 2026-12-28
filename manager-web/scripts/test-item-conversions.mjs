import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/itemConversions.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
});
const { buildItemPayload, stockLevelBinding } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
const form = { name: "  Ốc  ", item_group_id: 3, smallest_unit_id: 1, default_unit_id: 2,
  is_active: true, is_stock_tracked: false, note: " " };
const row = (id, factor) => ({ unit_id: id, quantity_in_smallest_unit: factor, is_active: false });

test("normalizes units and preserves tracking in the saved payload", () => {
  const payload = buildItemPayload(form, [row(1, 9), row(2, 1000), row(3, 5)], String);
  assert.deepEqual(payload, {
    ...form, name: "Ốc", note: null, min_stock_quantity: null, target_stock_quantity: null,
    conversions: [{ ...row(2, 1000), is_active: true }, row(3, 5), { ...row(1, 1), is_active: true }]
  });
});

test("rejects missing, invalid and duplicate conversions", () => {
  for (const rows of [[], [row(2, 0)], [row(2, -1)], [row(2, 1), row(2, 2)]]) {
    assert.throws(() => buildItemPayload(form, rows, String), /hệ số|một lần/);
  }
});

test("default-unit levels round-trip through smallest units without rescaling or losing zero", () => {
  const box = stockLevelBinding(24);
  const levels = { min_stock_quantity: box.normalize(0), target_stock_quantity: box.normalize(1.5) };
  const payload = buildItemPayload({ ...form, ...levels }, [row(2, 24)], String);
  assert.equal(payload.min_stock_quantity, 0);
  assert.equal(payload.target_stock_quantity, 36);
  assert.equal(box.getValueProps(36).value, 1.5);
  assert.equal(stockLevelBinding(12).getValueProps(36).value, 3);
  assert.equal(stockLevelBinding(0.1).normalize(3), 0.3);
  assert.equal(box.normalize(null), null);
  assert.equal(box.getValueProps(null).value, null);
  for (const [min, target] of [[-1, null], [1, 0], [0, Infinity], [NaN, 2]]) {
    assert.throws(() => buildItemPayload({ ...form, min_stock_quantity: min, target_stock_quantity: target },
      [row(2, 24)], String), /tồn/i);
  }
});

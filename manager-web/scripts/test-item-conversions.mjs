import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/itemConversions.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
});
const { buildItemPayload } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
const form = { name: "  Ốc  ", item_group_id: 3, smallest_unit_id: 1, default_unit_id: 2,
  is_active: true, is_stock_tracked: false, note: " " };
const row = (id, factor) => ({ unit_id: id, quantity_in_smallest_unit: factor, is_active: false });

test("normalizes units and preserves tracking in the saved payload", () => {
  const payload = buildItemPayload(form, [row(1, 9), row(2, 1000), row(3, 5)], String);
  assert.deepEqual(payload, {
    ...form, name: "Ốc", note: null,
    conversions: [{ ...row(2, 1000), is_active: true }, row(3, 5), { ...row(1, 1), is_active: true }]
  });
});

test("rejects missing, invalid and duplicate conversions", () => {
  for (const rows of [[], [row(2, 0)], [row(2, -1)], [row(2, 1), row(2, 2)]]) {
    assert.throws(() => buildItemPayload(form, rows, String), /hệ số|một lần/);
  }
});

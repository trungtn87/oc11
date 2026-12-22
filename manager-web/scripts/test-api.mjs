import assert from "node:assert/strict";
import { test } from "node:test";
import { printSaleOrderReceipt, request, selectBackupFolder } from "../src/api.ts";

function mockPendingRequest(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return t.mock.method(globalThis, "fetch", (_, { signal }) => new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
}

test("request enforces the default deadline and custom deadlines", async (t) => {
  const fetch = mockPendingRequest(t);
  const slow = request("/slow");
  const short = request("/short", { timeoutMs: 50 });
  t.mock.timers.tick(50);
  await assert.rejects(short, /quá thời gian/);
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, false);
  t.mock.timers.tick(29_950);
  await assert.rejects(slow, /quá thời gian/);
});

test("caller cancellation works before and during requests, even with no timeout", async (t) => {
  mockPendingRequest(t);
  const controller = new AbortController();
  const pending = request("/slow", { signal: controller.signal, timeoutMs: null });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(request("/cancelled", { signal: controller.signal }), { name: "AbortError" });
});

test("native folder and printer waits outlive the normal deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (_, { signal }) => {
    t.mock.timers.tick(60_000);
    signal.throwIfAborted();
    return Response.json({});
  });
  await selectBackupFolder();
  await printSaleOrderReceipt(1);
});

test("validation, stock conflicts and unrelated errors are distinguishable", async (t) => {
  const failed = (detail) => Response.json({ detail }, { status: 422 });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    failed([{ loc: ["body", "items", 0, "quantity"], msg: "Phải lớn hơn 0" }]));
  await assert.rejects(request("/invalid"), /items\.0\.quantity: Phải lớn hơn 0/);
  fetch.mock.mockImplementation(async () => failed({ code: "STOCK_CHANGED", items: [{ item_name: "Cua" }] }));
  await assert.rejects(request("/stock"), /Dữ liệu kho đã thay đổi.*Cua/);
  fetch.mock.mockImplementation(async () => failed({ code: "OTHER" }));
  await assert.rejects(request("/other"), /Có lỗi xảy ra/);
});

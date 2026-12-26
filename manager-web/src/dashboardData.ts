import { useEffect, useState, useSyncExternalStore } from "react";
import { getDashboardSummary, request } from "./api";
import type { DashboardSummary } from "./types";

const shopDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" });

export function localDay(date: Date) {
  return shopDate.format(date);
}

export type BusinessClock = {
  business_day: string;
  calendar_day: string;
  business_day_cutoff: string;
  now: string;
};

const clockUrl = "/api/settings/business-day";
const listeners = new Set<() => void>();
let clock: BusinessClock | undefined;
let timer: number;
let pending: AbortController | undefined;

function schedule(delay = 60_000) {
  window.clearTimeout(timer);
  if (listeners.size) timer = window.setTimeout(refreshClock, delay);
}

function updateClock(value: BusinessClock) {
  if (!value?.business_day || !value.calendar_day || !value.business_day_cutoff) {
    schedule();
    return;
  }
  const changed = clock?.business_day !== value.business_day ||
    clock?.calendar_day !== value.calendar_day || clock?.business_day_cutoff !== value.business_day_cutoff;
  clock = value;
  if (changed) listeners.forEach((notify) => notify());

  // Use the server clock even if the browser is in another time zone.
  const now = Date.parse(value.now);
  const midnight = Date.parse(value.calendar_day + "T00:00:00+07:00") + 86_400_000;
  const cutoff = Date.parse(value.business_day + "T" + value.business_day_cutoff + ":00+07:00") + 86_400_000;
  const delay = Math.min(midnight, cutoff) - now + 50;
  schedule(delay > 0 ? Math.min(60_000, delay) : 60_000);
}

async function refreshClock() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  try {
    const value = await request<BusinessClock>(clockUrl, { signal: controller.signal });
    if (!controller.signal.aborted) updateClock(value);
  } catch {
    // Keep the last server day through a temporary disconnection.
    if (!controller.signal.aborted) schedule(10_000);
  }
}

function subscribeClock(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    void refreshClock();
    document.addEventListener("visibilitychange", refreshClock);
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      pending?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshClock);
    }
  };
}

export async function saveCutoff(business_day_cutoff: string) {
  const value = await request<BusinessClock>(clockUrl, {
    method: "PUT", body: JSON.stringify({ business_day_cutoff }),
  });
  pending?.abort();
  updateClock(value);
}

export function useBusinessClock() {
  return useSyncExternalStore(subscribeClock, () => clock);
}

export function useToday() {
  return useBusinessClock()?.business_day ?? localDay(new Date());
}

export function useDashboard(from: string, to: string, includeAllAccounts = false) {
  const [snapshot, setSnapshot] = useState<DashboardSummary>();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState({ key: "", error: "" });
  const key = JSON.stringify([from, to, revision, includeAllAccounts]);
  const valid = Boolean(from && to && from <= to);
  useEffect(() => {
    if (!valid) return;
    setResult({ key: "", error: "" });
    const controller = new AbortController();
    getDashboardSummary(from, to, controller.signal, includeAllAccounts).then(
      (value) => {
        if (controller.signal.aborted) return;
        setSnapshot(value);
        setResult({ key, error: "" });
      },
      (reason) => {
        if (!controller.signal.aborted) setResult({
          key, error: reason instanceof Error ? reason.message : "Không lấy được số liệu."
        });
      }
    );
    return () => controller.abort();
  }, [from, to, key, valid, includeAllAccounts]);
  const data = valid && snapshot?.from_date === from && snapshot.to_date === to ? snapshot : undefined;
  const loading = valid && result.key !== key;
  const error = !valid ? "Chọn đủ khoảng ngày, từ ngày phải trước hoặc bằng đến ngày."
    : result.key === key ? result.error : "";
  const updated = data && new Date(data.as_of).toLocaleString("vi-VN");
  const status = [
    error, loading && "Đang tải số liệu…",
    updated && ((error || loading ? "Đang hiển thị dữ liệu cũ lúc " : "Cập nhật lúc ") + updated)
  ].filter(Boolean).join(" · ");
  return { data, loading, status, valid, refresh: () => setRevision((n) => n + 1) };
}

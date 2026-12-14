import { useEffect, useState } from "react";
import { getDashboardSummary } from "./api";
import type { DashboardSummary } from "./types";

export function localDay(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

export function useToday() {
  const [today, setToday] = useState(() => localDay(new Date()));
  useEffect(() => {
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const now = new Date();
      setToday(localDay(now));
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(check, midnight.getTime() - now.getTime() + 20);
    }
    check();
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  return today;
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

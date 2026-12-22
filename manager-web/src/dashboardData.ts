import { useEffect, useState } from "react";
import { getDashboardSummary } from "./api";
import type { DashboardSummary } from "./types";

const shopDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" });

export function localDay(date: Date) {
  return shopDate.format(date);
}

export function useToday() {
  const [today, setToday] = useState(() => localDay(new Date()));
  useEffect(() => {
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const now = new Date();
      const day = localDay(now);
      setToday(day);
      const nextMidnight = Date.parse(day + "T00:00:00+07:00") + 86_400_000;
      timer = window.setTimeout(check, nextMidnight - now.getTime() + 20);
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

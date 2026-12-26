import { useEffect, useState } from "react";
import { Input, Radio, Select } from "antd";
import { getPosCustomers } from "./api";
import type { PosCustomer, PosCustomerInput } from "./types";

export const emptyBuyer: PosCustomerInput = {
  customer_type: "PERSON", name: "", phone: null, address: null,
  email: null, contact_name: null, tax_code: null
};

export function buyerError(value: PosCustomerInput) {
  if (!value.name.trim()) return "Nhập tên người nhận hóa đơn.";
  if (value.customer_type === "ORGANIZATION" && !value.tax_code?.trim()) return "Nhập mã số thuế doanh nghiệp.";
  if (value.tax_code?.trim() && !value.address?.trim()) return "Có mã số thuế cần nhập địa chỉ.";
  if (value.email?.trim() && !/^[^\s@]+@[^\s@]+$/.test(value.email.trim())) return "Email không hợp lệ.";
  return null;
}

export function InvoiceBuyer({ value, onChange, disabled = false }: {
  value: PosCustomerInput; onChange: (value: PosCustomerInput) => void; disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [customers, setCustomers] = useState<PosCustomer[]>([]);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      getPosCustomers(query).then(rows => { if (active) setCustomers(rows); })
        .catch(() => { if (active) setCustomers([]); });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);
  return <div className="invoice-buyer">
    <strong>Thông tin xuất hóa đơn</strong>
    <Select showSearch filterOption={false} value={null} onSearch={setQuery} disabled={disabled}
      placeholder="Tìm tên, số điện thoại hoặc MST" notFoundContent="Nhập thông tin bên dưới"
      options={customers.map(row => ({ value: row.id, label: [row.name, row.tax_code, row.phone].filter(Boolean).join(" · ") }))}
      onChange={id => {
        const row = customers.find(c => c.id === id);
        if (!row) return;
        const { name, phone, customer_type, address, email, contact_name, tax_code } = row;
        onChange({ name, phone, customer_type, address, email, contact_name, tax_code });
        setQuery("");
      }} />
    <Radio.Group value={value.customer_type} disabled={disabled}
      onChange={event => onChange({ ...value, customer_type: event.target.value })}>
      <Radio value="PERSON">Cá nhân</Radio><Radio value="ORGANIZATION">Doanh nghiệp</Radio>
    </Radio.Group>
    {([
      ["name", value.customer_type === "PERSON" ? "Tên người mua" : "Tên đơn vị", 200],
      ["tax_code", "Mã số thuế", 40], ["address", "Địa chỉ xuất hóa đơn", 500],
      ["contact_name", "Người liên hệ", 200], ["email", "Email nhận hóa đơn", 200], ["phone", "Số điện thoại", 40]
    ] as const).map(([key, label, length]) => <label key={key}>{label}
      <Input value={value[key] ?? ""} maxLength={length} disabled={disabled}
        onChange={event => onChange({ ...value, [key]: event.target.value })} />
    </label>)}
  </div>;
}

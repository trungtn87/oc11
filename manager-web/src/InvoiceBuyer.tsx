import { useEffect, useId, useState } from "react";
import { Button, Input, Radio, Select, Space } from "antd";
import { getPosCustomers, request } from "./api";
import type { PosCustomer, PosCustomerInput } from "./types";

export const DEFAULT_WALKIN_LABEL = "Bán cho người tiêu dùng";

export const emptyBuyer: PosCustomerInput = {
  customer_type: "PERSON", name: "", phone: null, address: null,
  email: null, contact_name: null, tax_code: null
};

export const defaultWalkinBuyer: PosCustomerInput = {
  customer_type: "PERSON",
  name: DEFAULT_WALKIN_LABEL,
  phone: null,
  address: DEFAULT_WALKIN_LABEL,
  email: null,
  contact_name: DEFAULT_WALKIN_LABEL,
  tax_code: null,
};

type TaxLookupResult = {
  tax_code: string;
  name: string;
  address: string;
  status: string | null;
  source: string;
  cached: boolean;
};

type LookupNote = {
  type: "success" | "warning" | "error";
  text: string;
};

const TAX_CODE_RE = /^[0-9]{10}(?:-[0-9]{3})?$/;

export function buyerError(value: PosCustomerInput) {
  if (!value.name.trim()) return "Nhập tên người nhận hóa đơn.";
  if (value.customer_type === "ORGANIZATION" && !value.tax_code?.trim()) return "Nhập mã số thuế doanh nghiệp.";
  if (value.tax_code?.trim() && !value.address?.trim()) return "Có mã số thuế cần nhập địa chỉ.";
  if (value.email?.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email.trim())) return "Email không hợp lệ.";
  return null;
}

export function InvoiceBuyer({ value, onChange, disabled = false }: {
  value: PosCustomerInput; onChange: (value: PosCustomerInput) => void; disabled?: boolean;
}) {
  const taxInputId = useId();
  const [query, setQuery] = useState("");
  const [customers, setCustomers] = useState<PosCustomer[]>([]);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupNote, setLookupNote] = useState<LookupNote | null>(null);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      getPosCustomers(query).then(rows => { if (active) setCustomers(rows); })
        .catch(() => { if (active) setCustomers([]); });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);

  async function lookupTax() {
    const code = (value.tax_code ?? "").trim();
    if (!TAX_CODE_RE.test(code)) {
      setLookupNote({
        type: "warning",
        text: "Nhập MST gồm 10 chữ số (hoặc 10 chữ số kèm -3 số chi nhánh).",
      });
      return;
    }
    setLookupLoading(true);
    setLookupNote(null);
    try {
      const data = await request<TaxLookupResult>(
        `/api/einvoice/tax-lookup/${encodeURIComponent(code)}`
      );
      onChange({
        ...value,
        customer_type: "ORGANIZATION",
        tax_code: data.tax_code || code,
        name: data.name || value.name,
        address: data.address || value.address,
        contact_name: value.contact_name === DEFAULT_WALKIN_LABEL ? null : value.contact_name,
      });
      setLookupNote({
        type: "success",
        text: [
          "Đã điền thông tin từ MST",
          data.status,
          data.cached ? "(bộ nhớ đệm)" : null,
        ].filter(Boolean).join(" · "),
      });
    } catch (err) {
      setLookupNote({
        type: "error",
        text: err instanceof Error ? err.message : "Không tra cứu được mã số thuế.",
      });
    } finally {
      setLookupLoading(false);
    }
  }

  return (
    <div className="invoice-buyer">
      <div className="invoice-buyer-head">
        <strong>Thông tin xuất hóa đơn</strong>
        <Button
          size="small"
          type="link"
          disabled={disabled || lookupLoading}
          onClick={() => { setLookupNote(null); onChange(defaultWalkinBuyer); }}
        >
          {DEFAULT_WALKIN_LABEL}
        </Button>
      </div>
      <Select
        showSearch
        filterOption={false}
        value={null}
        onSearch={setQuery}
        disabled={disabled || lookupLoading}
        placeholder="Tìm tên, số điện thoại hoặc MST đã lưu"
        notFoundContent="Nhập thông tin hoặc tra cứu MST bên dưới"
        options={customers.map(row => ({
          value: row.id,
          label: [row.name, row.tax_code, row.phone].filter(Boolean).join(" · "),
        }))}
        onChange={id => {
          const row = customers.find(c => c.id === id);
          if (!row) return;
          const { name, phone, customer_type, address, email, contact_name, tax_code } = row;
          setLookupNote(null);
          onChange({ name, phone, customer_type, address, email, contact_name, tax_code });
          setQuery("");
        }}
      />
      <Radio.Group
        value={value.customer_type}
        disabled={disabled || lookupLoading}
        onChange={event => onChange({ ...value, customer_type: event.target.value })}
      >
        <Radio value="PERSON">Cá nhân</Radio>
        <Radio value="ORGANIZATION">Doanh nghiệp</Radio>
      </Radio.Group>
      <div className="invoice-buyer-grid">
        <div className="invoice-buyer-field">
          <label htmlFor={taxInputId}>Mã số thuế</label>
          <Space.Compact style={{ width: "100%" }}>
            <Input
              id={taxInputId}
              value={value.tax_code ?? ""}
              maxLength={40}
              placeholder="VD: 4800105746"
              disabled={disabled || lookupLoading}
              onChange={event => {
                setLookupNote(null);
                onChange({ ...value, tax_code: event.target.value });
              }}
              onPressEnter={event => {
                event.preventDefault();
                if (!disabled && !lookupLoading) void lookupTax();
              }}
            />
            <Button
              aria-label="Tra cứu MST"
              loading={lookupLoading}
              disabled={disabled}
              onClick={() => void lookupTax()}
            >
              Tra cứu MST
            </Button>
          </Space.Compact>
          {lookupNote && (
            <div className={`invoice-tax-note is-${lookupNote.type}`}>{lookupNote.text}</div>
          )}
        </div>
        <label className="invoice-buyer-field">
          {value.customer_type === "PERSON" ? "Tên người mua" : "Tên đơn vị"}
          <Input
            value={value.name ?? ""}
            maxLength={200}
            disabled={disabled || lookupLoading}
            onChange={event => onChange({ ...value, name: event.target.value })}
          />
        </label>
        <label className="invoice-buyer-field invoice-buyer-full">
          Địa chỉ xuất hóa đơn
          <Input
            value={value.address ?? ""}
            maxLength={500}
            disabled={disabled || lookupLoading}
            onChange={event => onChange({ ...value, address: event.target.value })}
          />
        </label>
        <label className="invoice-buyer-field">
          Người liên hệ
          <Input
            value={value.contact_name ?? ""}
            maxLength={200}
            disabled={disabled || lookupLoading}
            onChange={event => onChange({ ...value, contact_name: event.target.value })}
          />
        </label>
        <label className="invoice-buyer-field">
          Email nhận hóa đơn
          <Input
            value={value.email ?? ""}
            maxLength={200}
            disabled={disabled || lookupLoading}
            onChange={event => onChange({ ...value, email: event.target.value })}
          />
        </label>
        <label className="invoice-buyer-field">
          Số điện thoại
          <Input
            value={value.phone ?? ""}
            maxLength={40}
            disabled={disabled || lookupLoading}
            onChange={event => onChange({ ...value, phone: event.target.value })}
          />
        </label>
      </div>
    </div>
  );
}

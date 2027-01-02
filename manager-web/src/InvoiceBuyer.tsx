import { useCallback, useEffect, useId, useRef, useState } from "react";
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

type BuyerField = keyof PosCustomerInput;

type ActiveLookup = {
  id: number;
  code: string;
  controller: AbortController;
  editedFields: Set<BuyerField>;
};

const TAX_CODE_RE = /^(?:[0-9]{10}(?:-[0-9]{3})?|[0-9]{12})$/;
const HOUSEHOLD_TAX_CODE_RE = /^[0-9]{12}$/;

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
  const rootRef = useRef<HTMLDivElement>(null);
  const valueRef = useRef(value);
  const prevValueRef = useRef(value);
  const pendingEmitsRef = useRef<PosCustomerInput[]>([]);
  const lookupSeqRef = useRef(0);
  const activeLookupRef = useRef<ActiveLookup | null>(null);
  const [query, setQuery] = useState("");
  const [customers, setCustomers] = useState<PosCustomer[]>([]);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupNote, setLookupNote] = useState<LookupNote | null>(null);

  const isFormVisible = useCallback(() => {
    const el = rootRef.current;
    if (!el || !el.isConnected) return false;
    const modalWrap = el.closest<HTMLElement>(".ant-modal-wrap");
    if (modalWrap && getComputedStyle(modalWrap).display === "none") return false;
    return el.getClientRects().length > 0;
  }, []);

  const cancelLookup = useCallback(() => {
    lookupSeqRef.current += 1;
    const active = activeLookupRef.current;
    activeLookupRef.current = null;
    if (active) {
      active.controller.abort();
      setLookupLoading(false);
    }
  }, []);

  const emitChange = useCallback((next: PosCustomerInput) => {
    pendingEmitsRef.current.push(next);
    valueRef.current = next;
    onChange(next);
  }, [onChange]);

  const updateField = <K extends BuyerField>(field: K, fieldValue: PosCustomerInput[K]) => {
    if (field === "tax_code") {
      cancelLookup();
      setLookupNote(null);
    } else {
      activeLookupRef.current?.editedFields.add(field);
    }
    emitChange({ ...valueRef.current, [field]: fieldValue });
  };

  useEffect(() => {
    valueRef.current = value;
    if (value === prevValueRef.current) return;
    prevValueRef.current = value;
    const matchIndex = pendingEmitsRef.current.indexOf(value);
    if (matchIndex !== -1) {
      pendingEmitsRef.current.splice(0, matchIndex + 1);
      return;
    }
    pendingEmitsRef.current = [];
    cancelLookup();
    setLookupNote(null);
  }, [value, cancelLookup]);

  useEffect(() => {
    if (disabled) cancelLookup();
  }, [disabled, cancelLookup]);

  useEffect(() => {
    if (!lookupLoading) return;
    const modalWrap = rootRef.current?.closest<HTMLElement>(".ant-modal-wrap");
    if (!modalWrap) return;
    const observer = new MutationObserver(() => {
      if (!isFormVisible()) {
        cancelLookup();
        setLookupNote(null);
      }
    });
    observer.observe(modalWrap, { attributes: true, attributeFilter: ["style", "class"] });
    return () => observer.disconnect();
  }, [lookupLoading, isFormVisible, cancelLookup]);

  useEffect(() => () => {
    lookupSeqRef.current += 1;
    activeLookupRef.current?.controller.abort();
    activeLookupRef.current = null;
  }, []);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      getPosCustomers(query).then(rows => { if (active) setCustomers(rows); })
        .catch(() => { if (active) setCustomers([]); });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);

  async function lookupTax() {
    const code = (valueRef.current.tax_code ?? "").trim();
    if (!TAX_CODE_RE.test(code)) {
      cancelLookup();
      setLookupNote({
        type: "warning",
        text: "Nhập MST gồm 10 chữ số (có thể kèm -3 số chi nhánh) hoặc 12 chữ số.",
      });
      return;
    }
    cancelLookup();
    const id = ++lookupSeqRef.current;
    const controller = new AbortController();
    const editedFields = new Set<BuyerField>();
    activeLookupRef.current = { id, code, controller, editedFields };
    setLookupLoading(true);
    setLookupNote(null);

    const isStillCurrent = () =>
      activeLookupRef.current?.id === id &&
      !controller.signal.aborted &&
      isFormVisible() &&
      (valueRef.current.tax_code ?? "").trim() === code;

    try {
      const data = await request<TaxLookupResult>(
        `/api/einvoice/tax-lookup/${encodeURIComponent(code)}`,
        { signal: controller.signal }
      );
      if (!isStillCurrent()) return;
      const current = valueRef.current;
      const next: PosCustomerInput = { ...current };
      const isHouseholdCode = HOUSEHOLD_TAX_CODE_RE.test(code);
      let preservedUserEdits = false;
      if (!editedFields.has("customer_type") && !isHouseholdCode) {
        next.customer_type = "ORGANIZATION";
      }
      if (!editedFields.has("tax_code")) {
        next.tax_code = data.tax_code || code;
      }
      if (data.name) {
        if (editedFields.has("name")) preservedUserEdits = true;
        else next.name = data.name;
      }
      if (data.address) {
        if (editedFields.has("address")) preservedUserEdits = true;
        else next.address = data.address;
      }
      if (!editedFields.has("contact_name") && current.contact_name === DEFAULT_WALKIN_LABEL) {
        next.contact_name = null;
      }
      emitChange(next);
      setLookupNote({
        type: "success",
        text: [
          preservedUserEdits
            ? "Đã điền thông tin từ MST (giữ nguyên các ô bạn đã sửa)"
            : "Đã điền thông tin từ MST",
          data.status,
          data.cached ? "(bộ nhớ đệm)" : null,
        ].filter(Boolean).join(" · "),
      });
    } catch (err) {
      if (!isStillCurrent()) return;
      setLookupNote({
        type: "error",
        text: err instanceof Error ? err.message : "Không tra cứu được mã số thuế.",
      });
    } finally {
      if (activeLookupRef.current?.id === id) {
        activeLookupRef.current = null;
        setLookupLoading(false);
      }
    }
  }

  return (
    <div className="invoice-buyer" ref={rootRef}>
      <div className="invoice-buyer-head">
        <strong>Thông tin xuất hóa đơn</strong>
        <Button
          size="small"
          type="link"
          disabled={disabled}
          onClick={() => { cancelLookup(); setLookupNote(null); emitChange(defaultWalkinBuyer); }}
        >
          {DEFAULT_WALKIN_LABEL}
        </Button>
      </div>
      <Select
        showSearch
        filterOption={false}
        value={null}
        onSearch={setQuery}
        disabled={disabled}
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
          cancelLookup();
          setLookupNote(null);
          emitChange({ name, phone, customer_type, address, email, contact_name, tax_code });
          setQuery("");
        }}
      />
      <Radio.Group
        value={value.customer_type}
        disabled={disabled}
        onChange={event => updateField("customer_type", event.target.value)}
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
              placeholder="VD: 4800105746 hoặc mã 12 số"
              disabled={disabled}
              onChange={event => updateField("tax_code", event.target.value)}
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
            disabled={disabled}
            onChange={event => updateField("name", event.target.value)}
          />
        </label>
        <label className="invoice-buyer-field invoice-buyer-full">
          Địa chỉ xuất hóa đơn
          <Input
            value={value.address ?? ""}
            maxLength={500}
            disabled={disabled}
            onChange={event => updateField("address", event.target.value)}
          />
        </label>
        <label className="invoice-buyer-field">
          Người liên hệ
          <Input
            value={value.contact_name ?? ""}
            maxLength={200}
            disabled={disabled}
            onChange={event => updateField("contact_name", event.target.value)}
          />
        </label>
        <label className="invoice-buyer-field">
          Email nhận hóa đơn
          <Input
            value={value.email ?? ""}
            maxLength={200}
            disabled={disabled}
            onChange={event => updateField("email", event.target.value)}
          />
        </label>
        <label className="invoice-buyer-field">
          Số điện thoại
          <Input
            value={value.phone ?? ""}
            maxLength={40}
            disabled={disabled}
            onChange={event => updateField("phone", event.target.value)}
          />
        </label>
      </div>
    </div>
  );
}

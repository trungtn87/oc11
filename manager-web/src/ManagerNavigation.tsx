import { Fragment, useEffect, useRef, useState } from "react";
import {
  AuditOutlined, BarChartOutlined, BookOutlined, CloseOutlined, DownOutlined, HomeOutlined,
  ImportOutlined, InboxOutlined, SearchOutlined, SettingOutlined, ShoppingCartOutlined,
  TeamOutlined, WalletOutlined
} from "@ant-design/icons";
import { oc11LogoDataUri } from "./oc11LogoData";
import { pageTitles, type PageKey } from "./navigation";

type Section = {
  name: string;
  icon: typeof HomeOutlined;
  pages: PageKey[];
};

const sections: Section[] = [
  { name: "Bán hàng", icon: ShoppingCartOutlined,
    pages: ["sales-pos", "sales-orders", "sales-einvoice", "sales-surcharges"] },
  { name: "Nhập hàng", icon: ImportOutlined, pages: ["purchase-orders", "suppliers"] },
  { name: "Hàng hóa & kho", icon: InboxOutlined,
    pages: ["stock", "reorder", "stock-sales", "item-list", "item-groups", "units"] },
  { name: "Thực đơn", icon: BookOutlined,
    pages: ["menu-items", "menu-groups", "menu-cost", "menu-kitchen-print"] },
  { name: "Thu chi", icon: WalletOutlined,
    pages: ["money-ledgers", "fund-vouchers", "fund-accounts", "cash-categories"] },
  { name: "Nhân viên", icon: TeamOutlined,
    pages: ["employee-list", "employee-attendance", "employee-payroll"] },
  { name: "Báo cáo", icon: BarChartOutlined,
    pages: ["report-closing", "report-revenue", "report-profit", "report-cash", "report-purchases",
      "report-stock", "report-kitchen", "report-tax-ledger"] }
];

const shortNames: Partial<Record<PageKey, string>> = {
  "sales-pos": "Tạo đơn bán",
  "menu-cost": "Chế biến & giá vốn",
  "money-ledgers": "Sổ quỹ",
  "fund-accounts": "Quỹ & tài khoản",
  "report-revenue": "Doanh thu",
  "report-profit": "Lợi nhuận",
  "report-kitchen": "Giảm/hủy món",
  "report-tax-ledger": "Sổ S1a-HKD"
};

export function navigationTitle(key: PageKey) {
  return shortNames[key] ?? pageTitles[key];
}

export function sectionFor(key: PageKey) {
  return sections.find(section => section.pages.includes(key))?.name;
}

function expandedSection(page: PageKey) {
  return window.matchMedia("(max-width: 700px)").matches ? undefined : sectionFor(page);
}

function fold(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

const entries = (Object.keys(pageTitles) as PageKey[]).map(key => ({
  key, section: sectionFor(key),
  search: fold([navigationTitle(key), pageTitles[key], sectionFor(key)].join(" "))
}));

type Props = { page: PageKey; onNavigate: (key: PageKey) => void };

export default function ManagerNavigation({ page, onNavigate }: Props) {
  const active = sectionFor(page);
  const [expanded, setExpanded] = useState<string>();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const terms = fold(query).split(" ");
  const results = entries.filter(entry => terms.every(term => term && entry.search.includes(term)));

  // A link from a dashboard or a document can also change the current page.
  useEffect(() => {
    setQuery("");
    setExpanded(expandedSection(page));
  }, [page]);

  function navigate(key: PageKey) {
    setQuery("");
    if (key === page) setExpanded(expandedSection(key));
    onNavigate(key);
  }

  function link(key: PageKey, Icon?: typeof HomeOutlined) {
    return (
      <button key={key} type="button" data-page={key}
        aria-current={page === key ? "page" : undefined} onClick={() => navigate(key)}>
        {Icon && <Icon aria-hidden />}
        <span>{navigationTitle(key)}</span>
      </button>
    );
  }

  return (
    <nav className="main-menu" aria-label="Điều hướng quản lý">
      <div className="brand">
        <img src={oc11LogoDataUri} alt="Ốc 11" className="brand-home-logo" />
        <span>Quản lý</span>
      </div>
      <div className="manager-find">
        <SearchOutlined aria-hidden />
        <input ref={search} type="text" aria-label="Tìm chức năng" placeholder="Tìm chức năng"
          value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") setQuery("");
            if (event.key === "Enter" && results.length === 1) {
              search.current?.blur();
              navigate(results[0].key);
            }
          }} />
        {query && <button type="button" aria-label="Xóa tìm kiếm" onClick={() => {
          setQuery("");
          search.current?.focus();
        }}><CloseOutlined aria-hidden /></button>}
      </div>
      {query.trim() ? (
        <div className="manager-results">
          {!results.length && <p role="status">Không tìm thấy chức năng.</p>}
          {results.map(({ key, section }) => (
            <button key={key} type="button" onClick={() => navigate(key)} data-page={key}
              aria-current={page === key ? "page" : undefined}>
              <span>{navigationTitle(key)}</span>
              {section && <small>{section}</small>}
            </button>
          ))}
        </div>
      ) : (
        <div className="manager-links">
          {link("dashboard", HomeOutlined)}
          {sections.map(({ name, icon: Icon, pages }) => (
            <Fragment key={name}>
              <button type="button" aria-expanded={expanded === name}
                className={active === name ? "active-section" : undefined}
                onClick={() => setExpanded(expanded === name ? undefined : name)}>
                <Icon aria-hidden /><span>{name}</span><DownOutlined aria-hidden />
              </button>
              {expanded === name && (
                <div className="manager-subnav" role="group" aria-label={name}>
                  {pages.map(key => link(key))}
                </div>
              )}
            </Fragment>
          ))}
        </div>
      )}
      {!query.trim() && (
        <div className="manager-tools">
          {link("audit-log", AuditOutlined)}
          {link("settings", SettingOutlined)}
        </div>
      )}
    </nav>
  );
}

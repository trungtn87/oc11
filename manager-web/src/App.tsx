import { lazy, useEffect, useState } from "react";
import { Alert, Card, ConfigProvider, Layout, Menu, Tabs, Typography } from "antd";
import type { MenuProps } from "antd";
import { AppstoreOutlined, AuditOutlined, BarChartOutlined, BookOutlined, BarsOutlined, CalendarOutlined, ContainerOutlined, DatabaseOutlined, FileTextOutlined, HomeOutlined, ImportOutlined, InboxOutlined, SettingOutlined, ShoppingCartOutlined, TagsOutlined, TeamOutlined, UserOutlined, WalletOutlined } from "@ant-design/icons";
import { BankAccountsPage, CashFundsPage } from "./FundAccountsPage";
import { BankLedgerPage, CashLedgerPage } from "./MoneyLedgerPage";
import FundVouchersPage from "./FundVouchersPage";
import { SalesOrdersPage, SalesPosPage } from "./SalesPage";
import { EinvoiceRequestsPage } from "./EinvoicePage";
import { EinvoiceConnections, EinvoiceSettingsPanel } from "./EinvoiceSettings";
import { RestaurantTablesSettings } from "./RestaurantSettingsPage";
import { oc11LogoDataUri } from "./oc11LogoData";
import type { SaleOrder, VoucherPrefill } from "./types";
import FundTransactionCategoriesPage from "./FundTransactionCategoriesPage";
import InventoryStockPage from "./InventoryStockPage";
import ConsumptionPage from "./ConsumptionPage";
import MenuGroupsPage from "./MenuGroupsPage";
import MenuKitchenPrintSettings from "./MenuKitchenPrintSettings";
import ReductionSetting from "./ReductionSetting";
import SurchargesPage from "./SurchargesPage";

import { request } from "./api";
import { isPageKey, pageTitles, type PageKey } from "./navigation";
import { useBackupWarning } from "./useBackupWarning";
import Dashboard from "./Dashboard";
import ItemGroupsPage from "./ItemGroupsPage";
import UnitsPage from "./UnitsPage";
import SuppliersPage from "./SuppliersPage";

import ModuleBoundary from "./ModuleBoundary";
import { localDay, useBusinessClock } from "./dashboardData";
import BusinessDaySettings from "./BusinessDaySettings";
import PaymentSettings from "./PaymentSettings";
import RecipeSettings from "./RecipeSettings";
import "./Manager.css";

const ReorderPage = lazy(() => import("./ReorderPage"));
const AuditLogPage = lazy(() => import("./AuditLogPage"));
const ReportsPage = lazy(() => import("./reports/ReportsPage"));
const TaxLedgerPage = lazy(() => import("./reports/TaxLedgerPage"));
const InventoryItemsPage = lazy(() => import("./InventoryItemsPage"));
const CostRecipesPage = lazy(() => import("./CostRecipesPage"));
const PurchaseOrdersPage = lazy(() => import("./PurchaseOrdersPage"));
const MenuItemsPage = lazy(() => import("./MenuItemsPage"));
const EmployeesPage = lazy(() => import("./EmployeesPage"));
const AttendancePage = lazy(() => import("./AttendancePage"));
const PayrollPage = lazy(() => import("./PayrollPage"));
const AndroidSettings = lazy(() => import("./AndroidSettings"));
const BackupSettingsPage = lazy(() => import("./BackupSettingsPage"));

const { Header, Content, Sider } = Layout;
const { Title, Text } = Typography;

function RuntimeVersion() {
  const [label, setLabel] = useState("Đang đọc phiên bản OC11…");
  useEffect(() => {
    const controller = new AbortController();
    request<{ version: string; commit: string }>("/api/runtime", { signal: controller.signal })
      .then(({ version, commit }) => {
        if (!version) throw new Error();
        const revision = commit && commit !== "unknown" ? ` · Commit ${commit}` : "";
        setLabel(`OC11 v${version}${revision}`);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLabel("Không đọc được phiên bản OC11.");
      });
    return () => controller.abort();
  }, []);
  return <Text type="secondary">{label}</Text>;
}

function pageItem(key: PageKey, icon: React.ReactNode, label: string = pageTitles[key]) {
  return { key, icon, label };
}

const menuItems: NonNullable<MenuProps["items"]> = [
  pageItem("dashboard", <HomeOutlined />),
  {
    key: "sales",
    icon: <ShoppingCartOutlined />,
    label: "Bán hàng",
    children: [
      pageItem("sales-pos", <ShoppingCartOutlined />),
      pageItem("sales-orders", <FileTextOutlined />),
      pageItem("sales-einvoice", <FileTextOutlined />),
      pageItem("sales-surcharges", <TagsOutlined />)
    ]
  },
  {
    key: "items",
    icon: <AppstoreOutlined />,
    label: "Hàng hóa",
    children: [
      pageItem("item-list", <BarsOutlined />),
      pageItem("item-groups", <TagsOutlined />),
      pageItem("units", <ContainerOutlined />)
    ]
  },
  {
    key: "menu",
    icon: <BookOutlined />,
    label: "Thực đơn",
    children: [
      pageItem("menu-items", <BarsOutlined />),
      pageItem("menu-kitchen-print", <FileTextOutlined />),
      pageItem("menu-groups", <TagsOutlined />),
      pageItem("menu-cost", <AuditOutlined />)
    ]
  },
  {
    key: "purchases",
    icon: <ImportOutlined />,
    label: "Nhập hàng",
    children: [
      pageItem("purchase-orders", <FileTextOutlined />),
      pageItem("suppliers", <TeamOutlined />)
    ]
  },
  {
    key: "inventory",
    icon: <DatabaseOutlined />,
    label: "Kho",
    children: [
      pageItem("stock", <InboxOutlined />),
      pageItem("reorder", <ShoppingCartOutlined />),
      pageItem("stock-sales", <AuditOutlined />)
    ]
  },
  {
    key: "cash",
    icon: <WalletOutlined />,
    label: "Thu chi",
    children: [
      pageItem("fund-accounts", <WalletOutlined />),
      pageItem("money-ledgers", <FileTextOutlined />),
      pageItem("fund-vouchers", <AuditOutlined />),
      pageItem("cash-categories", <TagsOutlined />)
    ]
  },
  {
    key: "reports",
    icon: <BarChartOutlined />,
    label: "Báo cáo",
    children: [
      pageItem("report-closing", <AuditOutlined />, "Chốt ngày"),
      pageItem("report-revenue", <FileTextOutlined />, "Doanh thu"),
      pageItem("report-kitchen", <FileTextOutlined />, "Giảm/hủy món"),
      pageItem("report-stock", <FileTextOutlined />, "Tồn kho"),
      pageItem("report-purchases", <FileTextOutlined />, "Nhập hàng"),
      pageItem("report-cash", <FileTextOutlined />, "Thu chi"),
      pageItem("report-profit", <FileTextOutlined />, "Lợi nhuận"),
      pageItem("report-tax-ledger", <BookOutlined />, "Sổ S1a-HKD")
    ]
  },
  {
    key: "employees",
    icon: <TeamOutlined />,
    label: "Nhân viên",
    children: [
      pageItem("employee-list", <TeamOutlined />),
      pageItem("employee-attendance", <CalendarOutlined />),
      pageItem("employee-payroll", <WalletOutlined />)
    ]
  },
  pageItem("audit-log", <AuditOutlined />),
  pageItem("settings", <SettingOutlined />)
];

const managerTheme = { token: { colorPrimary: "#1955a5" } };

function BrandLogo() {
  return (
    <div className="brand">
      <img
        src={oc11LogoDataUri}
        alt="Ốc 11"
        className="brand-home-logo"
      />
      <span>Quản lý</span>
    </div>
  );
}

function PlaceholderPage({ title }: { title: string }) {
  return (
    <Card className="placeholder-page">
      <Title level={2}>{title}</Title>
      <Text type="secondary">
        Chức năng này chưa được triển khai. Ốc 11 sẽ xây theo quy trình
        IDEA → DATABASE → UI → IMPLEMENT → TEST → LOCK.
      </Text>
    </Card>
  );
}

function App() {
  const backup = useBackupWarning();
  const [ledgerTab, setLedgerTab] = useState("cash");
  const [reportRange, setReportRange] = useState<{ start: string; end: string }>();
  const [page, setPage] = useState<PageKey>("dashboard");
  const [voucherPrefill, setVoucherPrefill] = useState<VoucherPrefill | null>(null);
  const [linkedPurchaseReceiptId, setLinkedPurchaseReceiptId] = useState<number | null>(null);
  const [linkedMenuItemId, setLinkedMenuItemId] = useState<number | null>(null);
  const [linkedSaleOrderId, setLinkedSaleOrderId] = useState<number | null>(null);
  const [editingSaleOrder, setEditingSaleOrder] = useState<SaleOrder | null>(null);
  const clock = useBusinessClock();
  const calendarDay = clock?.calendar_day ?? localDay(new Date());
  const todayKey = clock?.business_day ?? calendarDay;
  const today = new Intl.DateTimeFormat("vi-VN").format(new Date(todayKey + "T00:00:00"));
  const menuSection = menuItems.find((item) => item && "children" in item &&
    item.children?.some((child) => child?.key === page));
  const sectionTitle = page === "settings" ? pageTitles.settings :
    menuSection && "label" in menuSection ? menuSection.label : null;

  const renderPage = () => {
    if (page === "audit-log") return <AuditLogPage />;
    if (page === "report-tax-ledger") {
      return <TaxLedgerPage key={calendarDay} today={calendarDay} cutoff={clock?.business_day_cutoff} />;
    }

    if (page === "report-revenue" || page === "report-purchases" ||
        page === "report-stock" || page === "report-cash" ||
        page === "report-profit" || page === "report-kitchen" || page === "report-closing") {
      const reportDay = page === "report-stock" ? calendarDay : todayKey;
      return <ReportsPage key={reportDay} page={page} today={reportDay} initialRange={reportRange} />;
    }

    if (page === "dashboard") {
      return <Dashboard onNavigate={(key, range) => {
        setReportRange(range);
        setPage(key);
      }} />;
    }

    if (page === "sales-orders") {
      return (
        <SalesOrdersPage
          initialOrderId={linkedSaleOrderId}
          onInitialOrderConsumed={() => setLinkedSaleOrderId(null)}
          onEditOrder={(order) => {
            setEditingSaleOrder(order);
            setPage("sales-pos");
          }}
        />
      );
    }

    if (page === "sales-surcharges") {
      return <SurchargesPage />;
    }

    if (page === "item-list") {
      return <InventoryItemsPage />;
    }

    if (page === "item-groups") {
      return <ItemGroupsPage />;
    }

    if (page === "units") {
      return <UnitsPage />;
    }

    if (page === "suppliers") {
      return <SuppliersPage />;
    }

    if (page === "sales-einvoice") {
      return <EinvoiceRequestsPage onOpenOrder={(id) => {
        setLinkedSaleOrderId(id);
        setPage("sales-orders");
      }} />;
    }

    if (page === "menu-items") {
      return <MenuItemsPage initialEditId={linkedMenuItemId} onEditConsumed={() => setLinkedMenuItemId(null)} />;
    }

    if (page === "menu-kitchen-print") {
      return <><ReductionSetting /><MenuKitchenPrintSettings /></>;
    }

    if (page === "menu-groups") {
      return <MenuGroupsPage />;
    }

    if (page === "menu-cost") {
      return <CostRecipesPage />;
    }

    if (page === "purchase-orders") {
      return (
        <PurchaseOrdersPage
          onPayDebt={(prefill) => {
            setVoucherPrefill(prefill);
            setPage("money-ledgers");
          }}
          initialReceiptId={linkedPurchaseReceiptId}
          onInitialReceiptConsumed={() => setLinkedPurchaseReceiptId(null)}
        />
      );
    }

    if (page === "stock") {
      return <InventoryStockPage />;
    }

    if (page === "reorder") return <ReorderPage onItems={() => setPage("item-list")} />;

    if (page === "stock-sales") {
      return <ConsumptionPage />;
    }

    if (page === "fund-accounts") {
      return (
        <Tabs
          defaultActiveKey="cash"
          items={[
            {
              key: "cash",
              label: "Quỹ tiền mặt",
              children: <CashFundsPage />
            },
            {
              key: "bank",
              label: "Tài khoản ngân hàng",
              children: <BankAccountsPage />
            }
          ]}
        />
      );
    }

    if (page === "money-ledgers") {
      const openSourceDocument = (sourceType: string, sourceId: string) => {
        const documentId = Number(sourceId);
        if (!Number.isSafeInteger(documentId) || documentId <= 0 || String(documentId) !== sourceId) {
          return;
        }

        if (sourceType === "PURCHASE_RECEIPT") {
          setLinkedPurchaseReceiptId(documentId);
          setPage("purchase-orders");
        } else if (sourceType === "SALE") {
          setLinkedSaleOrderId(documentId);
          setPage("sales-orders");
        }
      };

      return (
        <Tabs
          activeKey={ledgerTab}
          onChange={setLedgerTab}
          items={[
            {
              key: "cash",
              label: "Sổ tiền mặt",
              children: (
                <CashLedgerPage
                  active={ledgerTab === "cash"}
                  initialVoucher={voucherPrefill}
                  onInitialVoucherConsumed={() => setVoucherPrefill(null)}
                  onOpenSourceDocument={openSourceDocument}
                />
              )
            },
            {
              key: "bank",
              label: "Sổ tiền gửi",
              children: (
                <BankLedgerPage
                  active={ledgerTab === "bank"}
                  initialVoucher={voucherPrefill}
                  onInitialVoucherConsumed={() => setVoucherPrefill(null)}
                  onOpenSourceDocument={openSourceDocument}
                />
              )
            }
          ]}
        />
      );
    }

    if (page === "fund-vouchers") {
      return (
        <FundVouchersPage
          onOpenSourceDocument={(sourceType, sourceId) => {
            const documentId = Number(sourceId);
            if (!Number.isInteger(documentId) || documentId <= 0) return;
            if (sourceType === "PURCHASE_RECEIPT") {
              setLinkedPurchaseReceiptId(documentId);
              setPage("purchase-orders");
            } else if (sourceType === "SALE") {
              setLinkedSaleOrderId(documentId);
              setPage("sales-orders");
            }
          }}
        />
      );
    }

    if (page === "cash-categories") {
      return <FundTransactionCategoriesPage />;
    }

    if (page === "employee-list") return <EmployeesPage />;
    if (page === "employee-attendance") return <AttendancePage />;
    if (page === "employee-payroll") return <PayrollPage />;

    if (page === "settings") {
      return (
        <Tabs
          className="manager-settings-tabs"
          defaultActiveKey="tables"
          items={[
            {
              key: "tables",
              label: "Khu vực & bàn",
              children: <RestaurantTablesSettings />
            },
            {
              key: "android",
              label: "Kết nối Android",
              children: <AndroidSettings />
            },
            {
              key: "backup",
              label: "Sao lưu dữ liệu",
              children: <BackupSettingsPage onStatus={backup.onStatus} />
            },
            {
              key: "business-day",
              label: "Ngày kinh doanh",
              children: <BusinessDaySettings />
            },
            {
              key: "payments",
              label: "Thanh toán",
              children: <PaymentSettings />
            },
            {
              key: "einvoice",
              destroyOnHidden: true,
              label: "Hóa đơn điện tử",
              children: <EinvoiceSettingsPanel />
            },
            {
              key: "einvoice-connections",
              destroyOnHidden: true,
              label: "Kết nối HĐĐT",
              children: <EinvoiceConnections />
            },
            {
              key: "recipes",
              label: "Định lượng",
              destroyOnHidden: true,
              children: <RecipeSettings onEdit={(id) => {
                setLinkedMenuItemId(id);
                setPage("menu-items");
              }} />
            }
          ]}
        />
      );
    }

    return <PlaceholderPage title={pageTitles[page]} />;
  };

  const shell = (
    <Layout className="app-shell">
      <Sider
        width={224}
        className="sidebar"
      >
        <BrandLogo />

        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[page]}
          items={menuItems}
          onClick={({ key }) => {
            if (!isPageKey(key) || key === page) return;
            setReportRange(undefined);
            setLinkedPurchaseReceiptId(null);
            setLinkedSaleOrderId(null);
            setVoucherPrefill(null);
            setPage(key);
          }}
          className="main-menu"
        />
      </Sider>

      <Layout>
        <Header className="topbar">
          <div className="topbar-left">
            <Text strong className="topbar-title">Web quản lý</Text>
            {sectionTitle && <>
              <span aria-hidden="true">/</span>
              <Text className="topbar-section">{sectionTitle}</Text>
            </>}
          </div>

          <div className="topbar-right">
            <div className="today-chip">
              <CalendarOutlined />
              <span>Hôm nay: {today}</span>
            </div>
            <div className="manager-chip">
              <span className="manager-avatar"><UserOutlined /></span>
              <Text strong>Quản lý</Text>
            </div>
          </div>
        </Header>

        <Content className="content">
          {page === "settings" && <RuntimeVersion />}
          {backup.message && <Alert type="warning" banner showIcon message={backup.message} />}
          {(page === "sales-pos" || editingSaleOrder !== null) && (
            <div hidden={page !== "sales-pos"}>
              <SalesPosPage
                key={editingSaleOrder?.id ?? "new"}
                editingOrder={editingSaleOrder}
                onEditDone={() => {
                  setEditingSaleOrder(null);
                  setPage("sales-orders");
                }}
                onOpenOrders={() => {
                  setEditingSaleOrder(null);
                  setPage("sales-orders");
                }}
              />
            </div>
          )}
          {page !== "sales-pos" && <ModuleBoundary key={page}>{renderPage()}</ModuleBoundary>}
        </Content>
      </Layout>
    </Layout>
  );
  return <ConfigProvider theme={managerTheme}>{shell}</ConfigProvider>;
}

export default App;

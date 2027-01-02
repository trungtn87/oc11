import { lazy, useEffect, useState } from "react";
import { Alert, Card, ConfigProvider, Layout, Tabs, Typography } from "antd";
import { CalendarOutlined, LogoutOutlined, UserOutlined } from "@ant-design/icons";
import ManagerNavigation, { navigationTitle, sectionFor } from "./ManagerNavigation";
import { BankAccountsPage, CashFundsPage } from "./FundAccountsPage";
import { BankLedgerPage, CashLedgerPage } from "./MoneyLedgerPage";
import FundVouchersPage from "./FundVouchersPage";
import { SalesOrdersPage, SalesPosPage } from "./SalesPage";
import { EinvoiceRequestsPage } from "./EinvoicePage";
import { EinvoiceConnections, EinvoiceSettingsPanel } from "./EinvoiceSettings";
import { RestaurantTablesSettings } from "./RestaurantSettingsPage";
import type { SaleOrder, VoucherPrefill } from "./types";
import FundTransactionCategoriesPage from "./FundTransactionCategoriesPage";
import InventoryStockPage from "./InventoryStockPage";
import ConsumptionPage from "./ConsumptionPage";
import MenuGroupsPage from "./MenuGroupsPage";
import MenuKitchenPrintSettings from "./MenuKitchenPrintSettings";
import ReductionSetting from "./ReductionSetting";
import SurchargesPage from "./SurchargesPage";

import { useAccess } from "./SessionGate";
import { request } from "./api";
import { pageTitles, type PageKey } from "./navigation";
import { useBackupWarning } from "./useBackupWarning";
import CloudSyncBadge from "./CloudSyncBadge";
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
const PayrollPage = lazy(() => import("./PayrollPage"));
const AccountsPage = lazy(() => import("./AccountsPage"));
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

const managerTheme = { token: { colorPrimary: "#1955a5" } };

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
  const { user, local, logout } = useAccess();
  const backup = useBackupWarning();
  const [ledgerTab, setLedgerTab] = useState("cash");
  const [settingsTab, setSettingsTab] = useState("tables");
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
  const sectionTitle = sectionFor(page);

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
      return (
        <EinvoiceRequestsPage
          onOpenOrder={(id) => {
            setLinkedSaleOrderId(id);
            setPage("sales-orders");
          }}
          onOpenEinvoiceSettings={() => {
            setSettingsTab("einvoice-connections");
            setPage("settings");
          }}
        />
      );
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
    if (page === "employee-payroll") return <PayrollPage />;

    if (page === "settings") {
      return (
        <Tabs
          className="manager-settings-tabs"
          activeKey={settingsTab}
          onChange={setSettingsTab}
          items={[
            {
              key: "tables",
              label: "Khu vực & bàn",
              children: <RestaurantTablesSettings />
            },
            {
              key: "accounts",
              label: "Tài khoản & PIN",
              destroyOnHidden: true,
              children: local ? <AccountsPage /> : <Alert type="info" showIcon
                message="Mở Web quản lý trên máy thu ngân để quản lý tài khoản và mã PIN." />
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
        <ManagerNavigation
          page={page}
          onNavigate={(key) => {
            if (key === page) return;
            setReportRange(undefined);
            setLinkedPurchaseReceiptId(null);
            setLinkedSaleOrderId(null);
            setVoucherPrefill(null);
            if (key === "settings") setSettingsTab("tables");
            setPage(key);
          }}
        />
      </Sider>

      <Layout>
        <Header className="topbar">
          <div className="topbar-left">
            {sectionTitle && (
              <span className="topbar-section">{sectionTitle} <span aria-hidden="true">/</span></span>
            )}
            <Text strong className="topbar-title">{navigationTitle(page)}</Text>
          </div>

          <div className="topbar-right">
            <CloudSyncBadge />
            <div className="today-chip">
              <CalendarOutlined />
              <span>Hôm nay: {today}</span>
            </div>
            <div className="manager-chip">
              <span className="manager-avatar"><UserOutlined /></span>
              <Text strong ellipsis title={user.name}>{user.name}</Text>
            </div>
            <button className="manager-logout" type="button" onClick={logout} aria-label="Đăng xuất"
              title={"Đăng xuất · " + user.name}>
              <LogoutOutlined aria-hidden /><span>Đăng xuất</span>
            </button>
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

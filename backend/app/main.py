import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import APIRouter, Depends, FastAPI, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from . import auth, cloud_sync, sync_service
from .audit import router as audit_router
from .audited_settings import recover_pending_settings
from .api_access import api_request_allowed
from .backup import backup_before_upgrade, backup_database, worker as backup_worker
from .backup_restore import initialize_database
from .backup_routes import router as backup_router
from .business_day_settings import router as business_day_router
from .payment_settings import router as payment_settings_router
from .recipe_settings import router as recipe_settings_router
from .database import SCHEMA_VERSION, init_db
from .logging_setup import server_log
from .request_logging import install_request_logging
from .dashboard import router as dashboard_router
from .reports import router as reports_router
from .tax_ledger import router as tax_ledger_router
from .cost_recipes import router as cost_router
from .consumption import router as consumption_router
from .fund_accounts import router as fund_accounts_router
from .fund_transaction_categories import router as fund_transaction_categories_router
from .fund_transactions import router as fund_transactions_router
from .item_groups import router as item_groups_router
from .items import router as items_router
from .menu import router as menu_router
from .inventory import router as inventory_router
from .stocktake import router as stocktake_router
from .purchase_defaults import router as purchase_defaults_router
from .purchase_receipts import router as purchase_receipts_router
from .pos import router as pos_router
from .sales import router as sales_router
from .table_moves import router as table_moves_router
from .table_splits import router as table_splits_router
from .einvoice import router as einvoice_router
from .employees import router as employees_router
from .suppliers import router as suppliers_router
from .surcharge_presets import router as surcharge_presets_router
from .units import router as units_router
from .version import COMMIT, VERSION


def _upgrade_and_initialize() -> None:
    backup_before_upgrade()
    init_db()
    auth.clear_sessions()
    server_log.info("Schema ready", extra={"event": "schema_ready", "schema_to": SCHEMA_VERSION})


@asynccontextmanager
async def lifespan(_: FastAPI):
    try:
        recover_pending_settings()
        initialize_database(_upgrade_and_initialize)
    except Exception:
        server_log.exception("Database initialization failed", extra={"event": "schema_failed"})
        raise
    backup_database(reason="startup")
    backup_worker.start()
    try:
        sync_service.start()
        cloud_sync.worker.start()
        try:
            yield
        finally:
            cloud_sync.worker.stop()
            sync_service.stop()
    finally:
        backup_worker.stop()


portable = getattr(sys, "frozen", False) or bool(os.getenv("OC11_PORTABLE_ROOT"))
enable_docs = os.getenv("OC11_ENABLE_DOCS", "0" if portable else "1") == "1"

app = FastAPI(
    title="OC11 API",
    version=VERSION,
    description=f"OC11 commit {COMMIT}",
    lifespan=lifespan,
    dependencies=[Depends(auth.authorize)],
    openapi_url="/openapi.json" if enable_docs else None,
    docs_url="/docs" if enable_docs else None,
    redoc_url="/redoc" if enable_docs else None,
)


@app.middleware("http")
async def apply_request_policy(request: Request, call_next):
    if request.scope["path"].startswith("/api/"):
        if not api_request_allowed(request):
            return JSONResponse({"detail": "Nguồn gọi API không hợp lệ."}, status_code=403)
        response = await call_next(request)
        response.headers.setdefault("Cache-Control", "private, no-store")
        return response

    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    # FastAPI's default validation error echoes raw input, including malformed PINs.
    if request.url.path.startswith("/api/auth/"):
        return JSONResponse({"detail": "Kiểm tra thông tin tài khoản và mã PIN gồm đúng 6 chữ số."},
                            status_code=422)
    return await request_validation_exception_handler(request, exc)


install_request_logging(app)
app.include_router(auth.router)
app.include_router(sync_service.admin)
app.include_router(audit_router, dependencies=[Depends(sync_service.local_only)])
app.include_router(dashboard_router)
app.include_router(reports_router)
app.include_router(tax_ledger_router, dependencies=[Depends(sync_service.local_only)])
app.include_router(item_groups_router)
app.include_router(cost_router)
app.include_router(consumption_router)
app.include_router(fund_accounts_router)
app.include_router(fund_transaction_categories_router)
app.include_router(fund_transactions_router)
app.include_router(items_router)
app.include_router(menu_router)
app.include_router(inventory_router)
app.include_router(stocktake_router)
app.include_router(purchase_defaults_router)
app.include_router(purchase_receipts_router)
app.include_router(pos_router)
app.include_router(sales_router)
app.include_router(table_moves_router)
app.include_router(table_splits_router)
app.include_router(einvoice_router)
# The employee router also contains attendance routes with separate access rules.
staff = APIRouter()
attendance = APIRouter()
for route in employees_router.routes:
    if route.path.startswith(("/api/employees", "/api/payroll")):
        staff.routes.append(route)
    else:
        attendance.routes.append(route)
app.include_router(staff, dependencies=[Depends(sync_service.local_only)])
app.include_router(attendance)
app.include_router(suppliers_router)
app.include_router(surcharge_presets_router)
app.include_router(units_router)
app.include_router(backup_router)
app.include_router(business_day_router)
app.include_router(payment_settings_router)
app.include_router(recipe_settings_router)
app.include_router(cloud_sync.router)


@app.get("/api/backup-health")
def backup_health() -> dict:
    # Managers on the LAN may see a warning, never paths or raw Drive errors.
    state = backup_worker.status()
    return {"has_error": bool(state["last_error"]), "last_success_at": state["last_success_at"]}


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/runtime")
def runtime_info() -> dict[str, str | int]:
    return {
        "app": "OC11",
        "version": VERSION,
        "commit": COMMIT,
        "pid": os.getpid(),
        "executable": os.getenv("OC11_EXECUTABLE", ""),
        "build_version": os.getenv("OC11_BUILD_VERSION", ""),
    }


static_dir = os.getenv("OC11_STATIC_DIR")
if static_dir:
    static_path = Path(static_dir)
    if static_path.exists():
        app.mount(
            "/",
            StaticFiles(directory=static_path, html=True),
            name="manager-web",
        )

import json
import logging
import os
import subprocess
import tempfile
from contextlib import closing
from datetime import datetime
from pathlib import Path
from threading import Lock
from typing import Literal
from weakref import WeakValueDictionary

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field

from .backup import request_backup
from .bank_catalog import bank_name_for_bin
from .business_time import business_day, vietnam_now
from .cloud_sync import enqueue_catalog_row, notify_cloud_sync
from .database import connect
from .payment_qr import build_vietqr_payload, payment_qr_print_lines
from .pos_printing import item_identity, reduced_items, reduction_slip, thermal_text, unsent_items
from .pos_templates import (
    PrintTemplate, TemplateKind, TemplatePreviewInput, default_template,
    get_templates, put_template, render_kitchen_template, render_money_template,
    sample_print, with_print_style,
)
from .sales import (
    check_order_version, check_receipt_access, select_item_surcharges, select_order,
    select_order_items, select_order_surcharges,
)
from .settings import load_settings
from .audited_settings import update_settings
from .sync_service import local_only


router = APIRouter(prefix="/api/pos", tags=["pos"])


@router.get("/payment-accounts")
def payment_accounts() -> list[dict]:
    # Cashiers need payment destinations, never balances or private notes.
    with closing(connect()) as db:
        return [dict(row, is_active=True, is_default=bool(row["is_default"])) for row in db.execute("""
            SELECT id, name, type, account_number, is_default FROM fund_accounts
            WHERE is_active=1 ORDER BY is_default DESC, name COLLATE NOCASE, id
        """)]


@router.get("/menu")
def sale_menu() -> list[dict]:
    # Keep recipes, ingredient prices and cost data out of the POS response.
    with closing(connect()) as db:
        db.execute("BEGIN")
        menu = {row["id"]: dict(row, is_active=True, options=[]) for row in db.execute("""
            SELECT m.id, m.name, m.menu_group_id, g.name AS menu_group_name, m.base_price
            FROM menu_items m JOIN menu_groups g ON g.id=m.menu_group_id
            WHERE m.is_active=1 ORDER BY g.display_order, m.display_order, m.name
        """)}
        for option in db.execute("""
            SELECT o.id, o.menu_item_id, s.name AS service_option_name,
                   m.base_price + o.extra_price AS sale_price
            FROM menu_item_options o JOIN service_options s ON s.id=o.service_option_id
            JOIN menu_items m ON m.id=o.menu_item_id
            WHERE m.is_active=1 AND o.is_active=1 ORDER BY o.display_order, s.display_order, s.name
        """):
            menu[option["menu_item_id"]]["options"].append(dict(option, is_active=True))
        return list(menu.values())


class PosCustomerInput(BaseModel):
    customer_type: Literal["PERSON", "ORGANIZATION"] = "PERSON"
    name: str = Field(min_length=1, max_length=200)
    phone: str | None = Field(default=None, max_length=40)
    tax_code: str | None = Field(default=None, max_length=40)
    address: str | None = Field(default=None, max_length=500)
    email: str | None = Field(default=None, max_length=200)
    contact_name: str | None = Field(default=None, max_length=200)


@router.get("/customers")
def search_pos_customers(q: str = Query(default="", max_length=120)) -> list[dict]:
    with connect() as connection:
        like = "%" + q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        rows = connection.execute(
            """
            SELECT id, customer_code, customer_type, name, phone, tax_code,
                   address, email, contact_name
            FROM customers
            WHERE is_active = 1
              AND (name LIKE ? ESCAPE '\\'
                OR COALESCE(phone, '') LIKE ? ESCAPE '\\'
                OR COALESCE(tax_code, '') LIKE ? ESCAPE '\\')
            ORDER BY name, id LIMIT 50
            """,
            (like, like, like),
        ).fetchall()
        return [dict(row) for row in rows]


@router.post("/customers", status_code=status.HTTP_201_CREATED)
def create_pos_customer(payload: PosCustomerInput) -> dict:
    name = payload.name.strip()
    tax_code = (payload.tax_code or "").strip() or None
    address = (payload.address or "").strip() or None
    if not name:
        raise HTTPException(status_code=422, detail="Nhập tên khách hàng.")
    if tax_code and not address:
        raise HTTPException(status_code=422, detail="Có mã số thuế cần nhập địa chỉ.")
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        if tax_code and connection.execute(
            "SELECT id FROM customers WHERE tax_code = ?", (tax_code,)
        ).fetchone():
            raise HTTPException(status_code=409, detail="Mã số thuế đã có trong danh sách.")
        next_id = connection.execute(
            "SELECT COALESCE(MAX(id), 0) + 1 FROM customers"
        ).fetchone()[0]
        code = f"KH{next_id:06d}"
        connection.execute(
            """
            INSERT INTO customers (
                customer_code, customer_type, name, phone, tax_code,
                address, email, contact_name
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                code, payload.customer_type, name,
                (payload.phone or "").strip() or None, tax_code, address,
                (payload.email or "").strip() or None,
                (payload.contact_name or "").strip() or None,
            ),
        )
        row = connection.execute(
            """SELECT id, customer_code, customer_type, name, phone, tax_code,
                      address, email, contact_name FROM customers
               WHERE customer_code = ?""", (code,)
        ).fetchone()
        enqueue_catalog_row(connection, "customers", int(row["id"]))
        connection.commit()
        result = dict(row)
    notify_cloud_sync()
    request_backup(reason="pos-customer-created")
    return result


class AreaInput(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    display_order: int = 0
    is_active: bool = True


class AreaOutput(AreaInput):
    id: int


class RestaurantTableInput(BaseModel):
    area_id: int
    name: str = Field(min_length=1, max_length=80)
    seats: int = Field(default=0, ge=0, le=100)
    display_order: int = 0
    pos_x: float = 0
    pos_y: float = 0
    is_active: bool = True


class BulkTableCreateInput(BaseModel):
    area_id: int
    quantity: int = Field(ge=1, le=30)


class RestaurantTableOutput(RestaurantTableInput):
    id: int
    area_name: str
    open_order_id: int | None = None
    open_order_code: str | None = None
    open_order_total: int | None = None
    open_order_time: str | None = None
    guest_count: int = 0


PrinterTarget = Literal["KITCHEN", "CASHIER", "BOTH"]


class PosSettingsInput(BaseModel):
    kitchen_printer_name: str | None = Field(default="", max_length=300)
    cashier_printer_name: str | None = Field(default="", max_length=300)
    send_kitchen_targets: PrinterTarget = "BOTH"
    # Older clients may omit this field; keep the existing saved selection.
    print_receipt_targets: PrinterTarget | None = None
    print_reduce_ticket: bool | None = None


class PosSettingsOutput(BaseModel):
    kitchen_printer_name: str
    cashier_printer_name: str
    send_kitchen_targets: PrinterTarget
    print_receipt_targets: PrinterTarget
    print_reduce_ticket: bool = True


class PrintDestinationResult(BaseModel):
    role: Literal["KITCHEN", "CASHIER"]
    printer_name: str | None
    ok: bool
    error: str | None = None


class KitchenSendInput(BaseModel):
    expected_version: int | None = Field(default=None, ge=0)
    # Print-only: never write to orders, kitchen ticket JSON, logs or settings.
    temporary_note: str = Field(default="", max_length=500)


class PrintDispatchOutput(BaseModel):
    order_id: int
    order_code: str
    print_status: Literal["PRINTED", "FAILED"]
    error_message: str | None
    printer_results: list[PrintDestinationResult]


class PaymentQrInput(BaseModel):
    # The amount is always read from the saved order. Refuse an amount override.
    model_config = ConfigDict(extra="forbid")
    fund_account_id: int = Field(gt=0, strict=True)
    expected_total_amount: int = Field(ge=0, strict=True)


class PaymentQrPrintInput(PaymentQrInput):
    # Bind printing to the exact recipient and amount that the cashier reviewed.
    expected_qr_payload: str = Field(min_length=1, max_length=512)


class PaymentQrOutput(BaseModel):
    order_id: int
    order_code: str
    fund_account_id: int
    bank_bin: str
    bank_name: str
    account_number: str
    account_name: str
    amount: int
    transfer_content: str
    qr_payload: str


class KitchenSendOutput(PrintDispatchOutput):
    print_status: Literal["PRINTED", "FAILED", "NO_NEW_ITEMS"]
    ticket_id: int | None
    sent_at: str | None
    printer_name: str | None


def clean_name(value: str) -> str:
    value = value.strip()
    if not value:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Tên không được để trống.",
        )
    return value


def area_row_to_output(row) -> AreaOutput:
    return AreaOutput(
        id=int(row["id"]),
        name=row["name"],
        display_order=int(row["display_order"]),
        is_active=bool(row["is_active"]),
    )


def table_row_to_output(row) -> RestaurantTableOutput:
    return RestaurantTableOutput(
        id=int(row["id"]),
        area_id=int(row["area_id"]),
        area_name=row["area_name"],
        name=row["name"],
        seats=int(row["seats"]),
        display_order=int(row["display_order"]),
        pos_x=float(row["pos_x"]),
        pos_y=float(row["pos_y"]),
        is_active=bool(row["is_active"]),
        open_order_id=(
            int(row["open_order_id"])
            if row["open_order_id"] is not None
            else None
        ),
        open_order_code=row["open_order_code"],
        open_order_total=(
            int(row["open_order_total"])
            if row["open_order_total"] is not None
            else None
        ),
        open_order_time=row["open_order_time"],
        guest_count=int(row["guest_count"] or 0),
    )


def select_table(connection, table_id: int):
    return connection.execute(
        """
        SELECT
            rt.id,
            rt.area_id,
            ra.name AS area_name,
            rt.name,
            rt.seats,
            rt.display_order,
            rt.pos_x,
            rt.pos_y,
            rt.is_active,
            so.id AS open_order_id,
            so.order_code AS open_order_code,
            so.total_amount AS open_order_total,
            so.order_time AS open_order_time,
            so.guest_count AS guest_count
        FROM restaurant_tables AS rt
        JOIN restaurant_areas AS ra ON ra.id = rt.area_id
        LEFT JOIN sales_orders AS so
          ON so.table_id = rt.id
         AND so.status = 'OPEN'
        WHERE rt.id = ?
        """,
        (table_id,),
    ).fetchone()


@router.get("/areas", response_model=list[AreaOutput])
def list_areas(active_only: bool = Query(default=False)) -> list[AreaOutput]:
    with connect() as connection:
        where = "WHERE is_active = 1" if active_only else ""
        rows = connection.execute(
            f"""
            SELECT id, name, display_order, is_active
            FROM restaurant_areas
            {where}
            ORDER BY display_order ASC, id ASC
            """
        ).fetchall()
        return [area_row_to_output(row) for row in rows]


@router.post("/areas", response_model=AreaOutput, status_code=status.HTTP_201_CREATED)
def create_area(payload: AreaInput) -> AreaOutput:
    name = clean_name(payload.name)
    with connect() as connection:
        try:
            cursor = connection.execute(
                """
                INSERT INTO restaurant_areas (
                    name, display_order, is_active, created_at, updated_at
                )
                VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                """,
                (name, payload.display_order, int(payload.is_active)),
            )
            connection.commit()
        except Exception as exc:
            if "UNIQUE" in str(exc).upper():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Tên khu vực đã tồn tại.",
                ) from exc
            raise
        row = connection.execute(
            "SELECT id, name, display_order, is_active FROM restaurant_areas WHERE id = ?",
            (int(cursor.lastrowid),),
        ).fetchone()
        assert row is not None
        result = area_row_to_output(row)
    request_backup(reason="pos-area-created")
    return result


@router.put("/areas/{area_id}", response_model=AreaOutput)
def update_area(area_id: int, payload: AreaInput) -> AreaOutput:
    name = clean_name(payload.name)
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = connection.execute(
            "SELECT id FROM restaurant_areas WHERE id = ?", (area_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy khu vực.")

        if not payload.is_active:
            occupied = connection.execute(
                """
                SELECT 1
                FROM sales_orders AS so
                JOIN restaurant_tables AS rt ON rt.id = so.table_id
                WHERE rt.area_id = ? AND so.status = 'OPEN'
                LIMIT 1
                """,
                (area_id,),
            ).fetchone()
            if occupied is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Khu vực đang có bàn phục vụ nên chưa thể ngừng sử dụng.",
                )

        try:
            connection.execute(
                """
                UPDATE restaurant_areas
                SET name = ?, display_order = ?, is_active = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (name, payload.display_order, int(payload.is_active), area_id),
            )
            connection.commit()
        except Exception as exc:
            if "UNIQUE" in str(exc).upper():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Tên khu vực đã tồn tại.",
                ) from exc
            raise
        row = connection.execute(
            "SELECT id, name, display_order, is_active FROM restaurant_areas WHERE id = ?",
            (area_id,),
        ).fetchone()
        assert row is not None
        result = area_row_to_output(row)
    request_backup(reason="pos-area-updated")
    return result


@router.get("/tables", response_model=list[RestaurantTableOutput])
def list_tables(
    area_id: int | None = Query(default=None),
    active_only: bool = Query(default=False),
) -> list[RestaurantTableOutput]:
    conditions: list[str] = []
    params: list[object] = []
    if area_id is not None:
        conditions.append("rt.area_id = ?")
        params.append(area_id)
    if active_only:
        conditions.append("rt.is_active = 1")
        conditions.append("ra.is_active = 1")
    where = f"WHERE {' AND '.join(conditions)}" if conditions else ""

    with connect() as connection:
        rows = connection.execute(
            f"""
            SELECT
                rt.id, rt.area_id, ra.name AS area_name, rt.name, rt.seats,
                rt.display_order, rt.pos_x, rt.pos_y, rt.is_active,
                so.id AS open_order_id, so.order_code AS open_order_code,
                so.total_amount AS open_order_total,
                so.order_time AS open_order_time,
                so.guest_count AS guest_count
            FROM restaurant_tables AS rt
            JOIN restaurant_areas AS ra ON ra.id = rt.area_id
            LEFT JOIN sales_orders AS so
              ON so.table_id = rt.id AND so.status = 'OPEN'
            {where}
            ORDER BY ra.display_order ASC, rt.display_order ASC, rt.id ASC
            """,
            tuple(params),
        ).fetchall()
        return [table_row_to_output(row) for row in rows]


@router.post("/tables", response_model=RestaurantTableOutput, status_code=status.HTTP_201_CREATED)
def create_table(payload: RestaurantTableInput) -> RestaurantTableOutput:
    name = clean_name(payload.name)
    with connect() as connection:
        area = connection.execute(
            "SELECT id FROM restaurant_areas WHERE id = ?", (payload.area_id,)
        ).fetchone()
        if area is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy khu vực.")
        try:
            cursor = connection.execute(
                """
                INSERT INTO restaurant_tables (
                    area_id, name, seats, display_order,
                    pos_x, pos_y, is_active, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                """,
                (
                    payload.area_id, name, payload.seats, payload.display_order,
                    payload.pos_x, payload.pos_y, int(payload.is_active),
                ),
            )
            connection.commit()
        except Exception as exc:
            if "UNIQUE" in str(exc).upper():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Tên bàn đã tồn tại trong khu vực này.",
                ) from exc
            raise
        row = select_table(connection, int(cursor.lastrowid))
        assert row is not None
        result = table_row_to_output(row)
    request_backup(reason="pos-table-created")
    return result


@router.post(
    "/tables/bulk",
    response_model=list[RestaurantTableOutput],
    status_code=status.HTTP_201_CREATED,
)
def create_tables_bulk(payload: BulkTableCreateInput) -> list[RestaurantTableOutput]:
    with connect() as connection:
        area = connection.execute(
            "SELECT id, is_active FROM restaurant_areas WHERE id = ?",
            (payload.area_id,),
        ).fetchone()
        if area is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy khu vực.")
        if not bool(area["is_active"]):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Khu vực đang ngừng sử dụng.",
            )

        existing_rows = connection.execute(
            """
            SELECT name, display_order
            FROM restaurant_tables
            WHERE area_id = ?
            ORDER BY display_order ASC, id ASC
            """,
            (payload.area_id,),
        ).fetchall()
        used_names = {str(row["name"]).strip().casefold() for row in existing_rows}
        next_order = (
            max((int(row["display_order"]) for row in existing_rows), default=-1) + 1
        )

        created_ids: list[int] = []
        name_number = 1
        for offset in range(payload.quantity):
            while f"Bàn {name_number}".casefold() in used_names:
                name_number += 1

            name = f"Bàn {name_number}"
            used_names.add(name.casefold())
            index = next_order + offset
            column = index % 5
            row = index // 5
            pos_x = min(82.0, 4.0 + column * 19.0)
            pos_y = min(84.0, 6.0 + row * 19.0)

            cursor = connection.execute(
                """
                INSERT INTO restaurant_tables (
                    area_id, name, seats, display_order,
                    pos_x, pos_y, is_active, created_at, updated_at
                )
                VALUES (?, ?, 0, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                """,
                (
                    payload.area_id,
                    name,
                    index,
                    pos_x,
                    pos_y,
                ),
            )
            created_ids.append(int(cursor.lastrowid))
            name_number += 1

        connection.commit()
        results: list[RestaurantTableOutput] = []
        for table_id in created_ids:
            row = select_table(connection, table_id)
            assert row is not None
            results.append(table_row_to_output(row))

    request_backup(reason="pos-tables-bulk-created")
    return results


@router.put("/tables/{table_id}", response_model=RestaurantTableOutput)
def update_table(table_id: int, payload: RestaurantTableInput) -> RestaurantTableOutput:
    name = clean_name(payload.name)
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = select_table(connection, table_id)
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bàn.")
        area = connection.execute(
            "SELECT id FROM restaurant_areas WHERE id = ?", (payload.area_id,)
        ).fetchone()
        if area is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy khu vực.")

        if existing["open_order_id"] is not None and (
            not payload.is_active or int(existing["area_id"]) != payload.area_id
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Bàn đang phục vụ; chưa thể đổi khu vực hoặc ngừng sử dụng.",
            )

        try:
            connection.execute(
                """
                UPDATE restaurant_tables
                SET area_id = ?, name = ?, seats = ?, display_order = ?,
                    pos_x = ?, pos_y = ?, is_active = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (
                    payload.area_id, name, payload.seats, payload.display_order,
                    payload.pos_x, payload.pos_y, int(payload.is_active), table_id,
                ),
            )
            connection.commit()
        except Exception as exc:
            if "UNIQUE" in str(exc).upper():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Tên bàn đã tồn tại trong khu vực này.",
                ) from exc
            raise
        row = select_table(connection, table_id)
        assert row is not None
        result = table_row_to_output(row)
    request_backup(reason="pos-table-updated")
    return result


def get_installed_printers() -> list[str]:
    if os.name != "nt":
        return []
    try:
        result = subprocess.run(
            [
                "powershell", "-NoProfile", "-NonInteractive", "-Command",
                "Get-Printer | Sort-Object Name | Select-Object -ExpandProperty Name",
            ],
            check=False, capture_output=True, text=True, timeout=10,
            creationflags=int(getattr(subprocess, "CREATE_NO_WINDOW", 0)),
        )
        if result.returncode != 0:
            return []
        return [line.strip() for line in result.stdout.splitlines() if line.strip()]
    except (OSError, subprocess.TimeoutExpired):
        return []


@router.get("/printers", response_model=list[str])
def list_printers() -> list[str]:
    return get_installed_printers()


def pos_settings_output(settings: dict) -> PosSettingsOutput:
    # Choose cashier only if no valid setting has ever been saved.
    saved_target = settings.get("print_receipt_targets")
    target: PrinterTarget = (
        saved_target
        if saved_target in ("KITCHEN", "CASHIER", "BOTH")
        else "CASHIER"
    )
    return PosSettingsOutput(
        kitchen_printer_name=str(settings.get("kitchen_printer_name") or ""),
        cashier_printer_name=str(settings.get("cashier_printer_name") or ""),
        send_kitchen_targets="BOTH",
        print_receipt_targets=target,
        print_reduce_ticket=settings.get("print_reduce_ticket", True),
    )


@router.get("/settings", response_model=PosSettingsOutput, dependencies=[Depends(local_only)])
def get_pos_settings() -> PosSettingsOutput:
    return pos_settings_output(load_settings())


@router.put("/settings", response_model=PosSettingsOutput, dependencies=[Depends(local_only)])
def update_pos_settings(payload: PosSettingsInput) -> PosSettingsOutput:
    def apply(settings: dict) -> None:
        for key in ("kitchen_printer_name", "cashier_printer_name"):
            if key in payload.model_fields_set:
                settings[key] = (getattr(payload, key) or "").strip()
        if payload.print_reduce_ticket is not None:
            settings["print_reduce_ticket"] = payload.print_reduce_ticket
        settings["send_kitchen_targets"] = "BOTH"
        if payload.print_receipt_targets is not None:
            settings["print_receipt_targets"] = payload.print_receipt_targets

    return pos_settings_output(update_settings("printing", apply))


@router.get("/print-templates", response_model=dict[str, PrintTemplate])
def list_print_templates() -> dict[str, PrintTemplate]:
    return get_templates(load_settings())


@router.put("/print-templates/{kind}", response_model=PrintTemplate)
def save_print_template(kind: TemplateKind, payload: PrintTemplate) -> PrintTemplate:
    update_settings("print_templates", lambda settings: put_template(settings, kind, payload))
    return payload


@router.delete("/print-templates/{kind}", response_model=PrintTemplate)
def reset_print_template(kind: TemplateKind) -> PrintTemplate:
    template = default_template(kind)
    update_settings("print_templates", lambda settings: put_template(settings, kind, template))
    return template


@router.post("/print-templates/preview")
def preview_print_template(payload: TemplatePreviewInput) -> dict:
    return {
        "text": sample_print(payload.kind, payload.template),
        "template": payload.template.model_dump(),
    }


@router.post("/print-templates/{kind}/test")
def test_print_template(kind: TemplateKind, payload: PrintTemplate) -> dict:
    """Use a sample only, without creating sales or kitchen tickets."""
    settings = pos_settings_output(load_settings())
    content = with_print_style(
        "BẢN IN THỬ - KHÔNG CÓ GIÁ TRỊ\r\n" + sample_print(kind, payload),
        payload,
    )
    status, error, results = dispatch_template_print(settings, kind, payload, content)
    names = [result.printer_name for result in results if result.printer_name]
    return {
        "ok": status == "PRINTED",
        "printer_name": ", ".join(names) or None,
        "error": error,
    }


def _print_failure(reason: str, *, exc_info: bool = False) -> None:
    logging.getLogger(__name__).error("Print failed", extra={"event": reason}, exc_info=exc_info)


def print_text(printer_name: str, content: str) -> tuple[bool, str | None]:
    """Print a Unicode receipt on a real 80 mm Windows paper size.

    Windows PrintDocument/GDI avoids Out-Printer's default A4 pagination
    and allows Vietnamese text via the installed Consolas font.
    """
    if not printer_name.strip():
        _print_failure("printer_missing")
        return False, "Chưa cấu hình máy in."
    if os.name != "nt":
        _print_failure("printer_unsupported")
        return False, "In trực tiếp chỉ hỗ trợ khi chạy trên Windows."

    # The in-band style header lets legacy print_text(name, content) mocks keep
    # their two-argument API, while each real Windows print uses its own sizes.
    title_pt, body_pt, total_pt, spacing, margin_mm = (11, 9, 14, 1.0, 2.0)
    if content.startswith("__OC11_FONT:"):
        header, separator, rest = content.partition("\r\n")
        try:
            values = header.removeprefix("__OC11_FONT:").removesuffix("__")
            parts = values.split(",")
            new_title, new_body, new_total = (int(part) for part in parts[:3])
            new_spacing = float(parts[3]) if len(parts) >= 4 else 1.0
            new_margin = float(parts[4]) if len(parts) >= 5 else 2.0
            if (12 <= new_title <= 24 and 10 <= new_body <= 18
                    and 14 <= new_total <= 26 and 1 <= new_spacing <= 1.8
                    and 1 <= new_margin <= 8):
                title_pt, body_pt, total_pt = new_title, new_body, new_total
                spacing, margin_mm = new_spacing, new_margin
                if separator:
                    content = rest
        except (ValueError, TypeError):
            pass

    text_path: Path | None = None
    script_path: Path | None = None
    try:
        # Templates already use CRLF. Windows text-mode translation would
        # add an extra CR to each line, including the QR matrix marker.
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8-sig", newline="", suffix=".txt", delete=False
        ) as handle:
            handle.write(content)
            text_path = Path(handle.name)

        # PaperSize uses hundredths of an inch: 315 = ~80 mm.
        # The PrintPage canvas uses millimetres, independent of printer DPI.
        script = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies 'System.Drawing' -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Printing;

public static class Oc11Thermal80 {
    private static float DrawPaymentQr(Graphics graphics, float left, float width,
                                       float top, string encoded) {
        // Python includes the four-module quiet zone in this binary matrix.
        // Render modules, never a remote image or the payment payload as text.
        string[] rows = encoded.Split('/');
        int count = rows.Length;
        if (count < 29 || count > 185 || (count - 29) % 4 != 0)
            throw new Exception("Ma trận QR không hợp lệ.");
        for (int row = 0; row < count; row++) {
            if (rows[row].Length != count)
                throw new Exception("Ma trận QR không vuông.");
            for (int col = 0; col < count; col++) {
                if (rows[row][col] != '0' && rows[row][col] != '1')
                    throw new Exception("Dữ liệu QR không hợp lệ.");
            }
        }
        // Integer printer dots per module keep edges sharp on thermal printers.
        float dots = Math.Max(1f, (float)Math.Floor(50f * graphics.DpiX / 25.4f / count));
        float unit = dots * 25.4f / graphics.DpiX;
        float size = unit * count;
        float x = left + (width - size) / 2f;
        System.Drawing.Drawing2D.GraphicsState state = graphics.Save();
        graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.None;
        graphics.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.None;
        graphics.FillRectangle(Brushes.White, x, top, size, size);
        for (int row = 0; row < count; row++) {
            for (int col = 0; col < count; col++) {
                if (rows[row][col] == '1')
                    graphics.FillRectangle(Brushes.Black, x + col * unit,
                                           top + row * unit, unit, unit);
            }
        }
        graphics.Restore(state);
        return top + size + 2f;
    }

    private static float DrawCashierTableRow(
        Graphics graphics, float left, float width, float top,
        string[] columns, Font font, bool heading) {
        // Fits 80mm paper: # / dish / qty / unit price / discount / total.
        float[] edge = { 0f, 0.05f, 0.44f, 0.52f, 0.70f, 0.79f, 1f };
        float rowHeight = heading ? 8.4f : 7.0f;
        if (!heading) {
            float nameWidth = width * (edge[2] - edge[1]) - 0.9f;
            SizeF nameSize = graphics.MeasureString(
                columns[1], font, new SizeF(nameWidth, 120f));
            rowHeight = Math.Max(rowHeight, nameSize.Height + 1.4f);
        }
        using (Pen solid = new Pen(Color.FromArgb(115, 115, 115), 0.13f))
        using (Pen dotted = new Pen(Color.FromArgb(130, 130, 130), 0.10f)) {
            dotted.DashStyle = System.Drawing.Drawing2D.DashStyle.Dash;
            graphics.DrawLine(solid, left, top, left + width, top);
            graphics.DrawLine(heading ? solid : dotted,
                              left, top + rowHeight, left + width, top + rowHeight);
            for (int n = 0; n < edge.Length; n++) {
                float x = left + width * edge[n];
                graphics.DrawLine(solid, x, top, x, top + rowHeight);
            }
        }
        for (int n = 0; n < 6; n++) {
            float x = left + width * edge[n] + 0.30f;
            float w = width * (edge[n + 1] - edge[n]) - 0.60f;
            string value = columns[n] ?? "";
            using (StringFormat format = new StringFormat()) {
                format.LineAlignment = StringAlignment.Center;
                format.Alignment = heading || n == 0 || n == 2 || n == 4
                    ? StringAlignment.Center
                    : n == 1 ? StringAlignment.Near : StringAlignment.Far;
                if (n != 1) {
                    format.FormatFlags = StringFormatFlags.NoWrap;
                    format.Trimming = StringTrimming.EllipsisCharacter;
                }
                using (Font small = new Font("Arial", Math.Max(6f, font.Size - 1.3f),
                                             heading ? FontStyle.Bold : FontStyle.Regular)) {
                    Font chosen = font;
                    if (n != 1 && graphics.MeasureString(value, font).Width > w) {
                        chosen = small;
                    }
                    graphics.DrawString(value, chosen, Brushes.Black,
                        new RectangleF(x, top + 0.2f, w, rowHeight - 0.4f), format);
                }
            }
        }
        return top + rowHeight;
    }

    public static void Print(string printer, string content, float titlePt, float bodyPt, float totalPt, float spacing, float margin) {
        string[] lines = content.Replace("\r\n", "\n").Split('\n');
        using (PrintDocument doc = new PrintDocument()) {
            doc.PrinterSettings.PrinterName = printer;
            if (!doc.PrinterSettings.IsValid)
                throw new Exception("Máy in không tồn tại trên Windows: " + printer);
            int qrCount = 0;
            foreach (string line in lines) {
                if (line.StartsWith("__OC11_QR__\t")) qrCount++;
            }
            int height = Math.Min(12000, Math.Max(250,
                (lines.Length + 8) * Math.Max(28, (int)(bodyPt * 3.2f)) + qrCount * 220));
            doc.DefaultPageSettings.PaperSize = new PaperSize("80mm", 315, height);
            doc.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
            doc.OriginAtMargins = false;
            doc.PrintController = new StandardPrintController();
            using (Font body = new Font("Consolas", bodyPt, FontStyle.Regular))
            using (Font heading = new Font("Consolas", titlePt, FontStyle.Bold))
            using (Font total = new Font("Consolas", totalPt, FontStyle.Bold))
            using (Font table = new Font("Arial", Math.Min(9.0f, Math.Max(7.0f, bodyPt * 0.7f)))) {
                doc.PrintPage += (sender, e) => {
                    e.Graphics.PageUnit = GraphicsUnit.Millimeter;
                    float y = 2.0f;
                    for (int i = 0; i < lines.Length; i++) {
                        string line = lines[i];
                        string trimmed = line.Trim();
                        if (line.StartsWith("__OC11_QR__\t")) {
                            y = DrawPaymentQr(e.Graphics, margin, 78.0f - margin, y,
                                              line.Substring("__OC11_QR__\t".Length));
                            continue;
                        }
                        if (trimmed == "__OC11_TABLE_START__") {
                            y = DrawCashierTableRow(e.Graphics, margin, 78.0f - margin, y,
                                new string[] { "#", "Tên món", "SL", "ĐG", "%KM", "TT" },
                                table, true);
                            continue;
                        }
                        if (line.StartsWith("__OC11_TABLE_ROW__\t")) {
                            string[] fields = line.Split('\t');
                            if (fields.Length == 7) {
                                y = DrawCashierTableRow(e.Graphics, margin, 78.0f - margin, y,
                                    new string[] { fields[1], fields[2], fields[3],
                                                   fields[4], fields[5], fields[6] },
                                    table, false);
                            }
                            continue;
                        }
                        if (trimmed == "__OC11_TABLE_END__") {
                            y += 2.0f;
                            continue;
                        }
                        bool isHeading = trimmed == "CHẾ BIẾN" ||
                                         trimmed == "KIỂM ĐỒ" ||
                                         trimmed == "PHIẾU TẠM TÍNH" ||
                                         trimmed == "PHIẾU THANH TOÁN" ||
                                         (i + 1 < lines.Length && lines[i + 1].StartsWith("===="));
                        bool isTotal = trimmed.StartsWith("TỔNG TIỀN:") || trimmed.StartsWith("TỔNG THANH TOÁN:");
                        Font chosen = isHeading ? heading : (isTotal ? total : body);
                        SizeF measured = e.Graphics.MeasureString(
                            line.Length == 0 ? " " : line, chosen, new SizeF(80.0f - margin - 2.0f, 1000.0f)
                        );
                        float lineHeight = Math.Max(4.0f, measured.Height + 0.5f);
                        e.Graphics.DrawString(
                            line, chosen, Brushes.Black,
                            new RectangleF(margin, y, 80.0f - margin - 2.0f, lineHeight + 2.0f)
                        );
                        y += lineHeight * spacing;
                    }
                    e.HasMorePages = false;
                };
                doc.Print();
            }
        }
    }
}
'@
$text = [System.IO.File]::ReadAllText($args[1], [System.Text.Encoding]::UTF8)
[Oc11Thermal80]::Print($args[0], $text, [float]$args[2], [float]$args[3], [float]$args[4], [float]::Parse($args[5], [System.Globalization.CultureInfo]::InvariantCulture), [float]$args[6])
"""
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8-sig", suffix=".ps1", delete=False
        ) as handle:
            handle.write(script)
            script_path = Path(handle.name)

        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive",
             "-ExecutionPolicy", "Bypass", "-File", str(script_path),
             printer_name, str(text_path), str(title_pt), str(body_pt), str(total_pt),
             str(spacing), str(margin_mm)],
            check=False, capture_output=True, text=True, timeout=25,
            creationflags=int(getattr(subprocess, "CREATE_NO_WINDOW", 0)),
        )
        if result.returncode == 0:
            return True, None
        _print_failure("print_failed")
        return False, (result.stderr or result.stdout or "Không in được phiếu.")[-600:].strip()
    except (OSError, subprocess.TimeoutExpired) as exc:
        _print_failure("print_failed", exc_info=True)
        return False, str(exc)
    finally:
        for path in (text_path, script_path):
            if path is not None:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass


def format_quantity(value: float) -> str:
    if float(value).is_integer():
        return str(int(value))
    return f"{value:g}"


def current_kitchen_items(connection, order_id: int) -> list[dict]:
    """Create snapshot independent of volatile sales_order_items ids."""
    items = []
    for line in select_order_items(connection, order_id):
        extras = select_item_surcharges(connection, int(line["id"]))
        items.append({
            "sales_order_item_id": int(line["id"]),
            "menu_item_id": line["menu_item_id"],
            "menu_item_option_id": line["menu_item_option_id"],
            "name": line["item_name_snapshot"],
            "option": line["option_name_snapshot"],
            "print_to_kitchen": bool(line["print_to_kitchen"]),
            "unit": line["unit_name_snapshot"],
            "quantity": float(line["quantity"]),
            "note": line["note"],
            "surcharges": [extra["name"] for extra in extras],
        })
    return items


def printed_kitchen_snapshots(
    connection, order_id: int, *, before_id: int | None = None,
) -> list[dict]:
    rows = connection.execute(
        """
        SELECT payload_json, ticket_type FROM kitchen_tickets
        WHERE sales_order_id = ?
          AND (? IS NULL OR id < ?)
          AND ((ticket_type='SEND' AND (kitchen_print_ok = 1
               OR (kitchen_print_ok IS NULL AND print_status = 'PRINTED')))
               OR (ticket_type='REDUCE' AND print_status='PRINTED'))
        ORDER BY id
        """, (order_id, before_id, before_id),
    ).fetchall()
    return [{**json.loads(row["payload_json"]), "ticket_type": row["ticket_type"]} for row in rows]


def kitchen_payload(order, items: list[dict]) -> dict:
    return {
        "order_id": int(order["id"]),
        "order_code": order["order_code"],
        "order_type": order["order_type"],
        "table_id": int(order["table_id"]) if order["table_id"] is not None else None,
        "table_name": order["table_name"],
        "area_name": order["area_name"],
        "guest_count": int(order["guest_count"] or 0),
        "items": items,
    }


# Hold a strong reference while waiting or printing, then release unused locks.
_order_locks = WeakValueDictionary()
_order_locks_guard = Lock()


def kitchen_lock_for(order_id: int):
    with _order_locks_guard:
        return _order_locks.setdefault(order_id, Lock())


def dispatch_print(settings: PosSettingsOutput, target: PrinterTarget, content: str):
    roles = ["KITCHEN", "CASHIER"] if target == "BOTH" else [target]
    results: list[PrintDestinationResult] = []
    attempted: dict[str, PrintDestinationResult] = {}
    for role in roles:
        name = (
            settings.kitchen_printer_name
            if role == "KITCHEN" else settings.cashier_printer_name
        ).strip()
        if name and name.casefold() in attempted:
            previous = attempted[name.casefold()]
            results.append(PrintDestinationResult(
                role=role, printer_name=name, ok=previous.ok, error=previous.error
            ))
            continue
        if not name:
            _print_failure("printer_missing")
            outcome = PrintDestinationResult(
                role=role, printer_name=None, ok=False,
                error=f"Chưa cấu hình máy in {'bếp' if role == 'KITCHEN' else 'thu ngân'}.",
            )
        else:
            ok, error = print_text(name, content)
            outcome = PrintDestinationResult(
                role=role, printer_name=name, ok=ok, error=error
            )
            attempted[name.casefold()] = outcome
        results.append(outcome)
    failures = [
        f"{'Bếp' if result.role == 'KITCHEN' else 'Thu ngân'}: {result.error or 'In lỗi'}"
        for result in results if not result.ok
    ]
    return (
        "FAILED" if failures else "PRINTED",
        "; ".join(failures) if failures else None,
        results,
    )


def resolve_template_printer(
    settings: PosSettingsOutput, kind: TemplateKind, template: PrintTemplate,
) -> str:
    """An explicit template printer wins; empty inherits the existing POS role."""
    configured = template.printer_name.strip()
    if configured:
        return configured
    return (
        settings.kitchen_printer_name.strip()
        if kind == "KITCHEN" else settings.cashier_printer_name.strip()
    )


def dispatch_template_print(
    settings: PosSettingsOutput, kind: TemplateKind,
    template: PrintTemplate, content: str,
):
    """Route each layout to its saved printer, retaining legacy defaults."""
    specific_name = template.printer_name.strip()
    if not specific_name:
        legacy_target: PrinterTarget = (
            settings.print_receipt_targets if kind == "RECEIPT"
            else "KITCHEN" if kind == "KITCHEN" else "CASHIER"
        )
        return dispatch_print(settings, legacy_target, content)

    role: Literal["KITCHEN", "CASHIER"] = (
        "KITCHEN"
        if specific_name.casefold() == settings.kitchen_printer_name.strip().casefold()
        else "CASHIER"
    )
    ok, error = print_text(specific_name, content)
    result = PrintDestinationResult(
        role=role, printer_name=specific_name, ok=ok, error=error
    )
    return (
        "PRINTED" if ok else "FAILED",
        None if ok else f"{specific_name}: {error or 'In lỗi'}",
        [result],
    )


def build_cashier_receipt(connection, order, *, provisional: bool = False,
                          payment_qr: PaymentQrOutput | None = None) -> str:
    kind: TemplateKind = "ESTIMATE" if provisional else "RECEIPT"
    template = get_templates(load_settings())[kind]
    rows = []
    for line in select_order_items(connection, int(order["id"])):
        rows.append({
            "menu_item_id": line["menu_item_id"],
            "option_id": line["menu_item_option_id"],
            "name": line["item_name_snapshot"],
            "option": line["option_name_snapshot"],
            "unit": line["unit_name_snapshot"],
            "quantity": float(line["quantity"]),
            "unit_price": int(line["unit_price"]),
            "line_total": int(line["line_total"]),
            "note": line["note"],
            "surcharges": [
                dict(extra) for extra in select_item_surcharges(connection, int(line["id"]))
            ],
        })
    surcharges = [
        dict(extra) for extra in select_order_surcharges(connection, int(order["id"]))
    ]
    return render_money_template(
        dict(order), rows, surcharges, kind, template,
        payment_qr_lines=payment_qr_print_lines(payment_qr.model_dump()) if payment_qr else None,
    )


def order_payment_qr(connection, order_id: int, payload: PaymentQrInput):
    """Read a pending order and the explicitly selected receiving bank account."""
    order = select_order(connection, order_id)
    if order is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
    if order["status"] != "OPEN":
        raise HTTPException(status_code=409, detail="Chỉ tạo QR cho Order đang phục vụ, chưa thanh toán.")
    amount = int(order["total_amount"])
    if amount != payload.expected_total_amount:
        raise HTTPException(
            status_code=409,
            detail="Tổng tiền Order đã thay đổi. Hãy tải lại QR để dùng đúng số tiền mới.",
        )
    account = connection.execute(
        "SELECT * FROM fund_accounts WHERE id = ?", (payload.fund_account_id,),
    ).fetchone()
    if account is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tài khoản nhận tiền.")
    if account["type"] != "BANK" or not account["is_active"]:
        raise HTTPException(status_code=422, detail="Chọn tài khoản ngân hàng đang sử dụng để nhận chuyển khoản.")
    bank_bin = str(account["bank_bin"] or "").strip()
    bank_name = bank_name_for_bin(bank_bin) or str(account["bank_name"] or "").strip()
    account_number = str(account["account_number"] or "").strip()
    account_name = str(account["account_name"] or "").strip()
    if not bank_name or not account_name:
        raise HTTPException(
            status_code=422,
            detail="Cấu hình ngân hàng và tên chủ tài khoản tại Thu chi → Tài khoản ngân hàng trước khi tạo QR.",
        )
    transfer_content = "OC11 " + str(order["order_code"])
    try:
        qr_payload = build_vietqr_payload(bank_bin, account_number, amount, transfer_content)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return order, PaymentQrOutput(
        order_id=order_id, order_code=order["order_code"],
        fund_account_id=payload.fund_account_id, bank_bin=bank_bin,
        bank_name=bank_name, account_number=account_number, account_name=account_name,
        amount=amount, transfer_content=transfer_content, qr_payload=qr_payload,
    )


@router.post("/orders/{order_id}/payment-qr", response_model=PaymentQrOutput)
def preview_sale_payment_qr(order_id: int, payload: PaymentQrInput) -> PaymentQrOutput:
    with connect() as connection:
        connection.execute("BEGIN")
        _, payment = order_payment_qr(connection, order_id, payload)
        return payment


@router.post("/orders/{order_id}/print-payment-qr", response_model=PrintDispatchOutput)
def print_sale_payment_qr(order_id: int, payload: PaymentQrPrintInput) -> PrintDispatchOutput:
    """Print an estimate including QR; no payment, stock or bank mutation."""
    settings = pos_settings_output(load_settings())
    template = get_templates(load_settings())["ESTIMATE"]
    with closing(connect()) as connection:
        # The amount and printed line items come from a consistent read snapshot.
        connection.execute("BEGIN")
        order, payment = order_payment_qr(connection, order_id, payload)
        if payment.qr_payload != payload.expected_qr_payload:
            raise HTTPException(
                status_code=409,
                detail="Thông tin tài khoản nhận tiền đã thay đổi. Hãy tải lại QR và kiểm tra trước khi in.",
            )
        content = build_cashier_receipt(connection, order, provisional=True, payment_qr=payment)
    # Release the read transaction before waiting for a physical printer.
    print_status, error, results = dispatch_template_print(
        settings, "ESTIMATE", template, with_print_style(content, template),
    )
    return PrintDispatchOutput(
        order_id=order_id, order_code=payment.order_code,
        print_status=print_status, error_message=error, printer_results=results,
    )


@router.post("/printer/test")
def test_kitchen_printer(
    role: Literal["KITCHEN", "CASHIER"] = Query(default="KITCHEN"),
) -> dict[str, str | bool | None]:
    settings = pos_settings_output(load_settings())
    printer_name = (
        settings.kitchen_printer_name
        if role == "KITCHEN" else settings.cashier_printer_name
    )
    label = "BẾP" if role == "KITCHEN" else "THU NGÂN"
    content = (
        f"ỐC 11 - TEST MÁY IN {label}\r\n"
        "============================\r\n"
        f"{datetime.now().strftime('%d/%m/%Y %H:%M:%S')}\r\n"
        "Nếu đọc được phiếu này, máy in đã sẵn sàng.\r\n\r\n"
    )
    if not printer_name:
        _print_failure("printer_missing")
        return {"ok": False, "printer_name": None, "error": f"Chưa cấu hình máy in {label}."}
    ok, error = print_text(printer_name, content)
    return {"ok": ok, "printer_name": printer_name or None, "error": error}


class KitchenSentQuantity(BaseModel):
    menu_item_id: int | None = None
    menu_item_option_id: int | None = None
    name: str
    option: str | None
    quantity: float


class KitchenStatusOutput(BaseModel):
    sent_items: list[KitchenSentQuantity]
    retry_pending: bool


def pending_kitchen_ticket(connection, order_id: int):
    return connection.execute(
        """
        SELECT * FROM kitchen_tickets
        WHERE sales_order_id = ? AND ticket_type = 'SEND' AND print_status = 'FAILED'
          AND kitchen_print_ok IS NOT NULL
          AND check_print_ok IS NOT NULL
          AND (kitchen_print_ok = 1 OR check_print_ok = 1)
        ORDER BY id LIMIT 1
        """, (order_id,),
    ).fetchone()


def pending_reduction(connection, order_id: int):
    # A partial dispatch must finish on the missing destination only. If
    # neither succeeded, recompute the delta against the latest order instead.
    return connection.execute(
        """SELECT * FROM kitchen_tickets
           WHERE sales_order_id=? AND ticket_type='REDUCE' AND print_status='FAILED'
             AND (kitchen_print_ok=1 OR check_print_ok=1)
           ORDER BY id LIMIT 1""", (order_id,),
    ).fetchone()


@router.get("/orders/{order_id}/kitchen-status", response_model=KitchenStatusOutput)
def get_order_kitchen_status(order_id: int) -> KitchenStatusOutput:
    """Read-only summary matching the same snapshots used by Gửi bếp."""
    with closing(connect()) as connection:
        connection.execute("BEGIN")
        order = select_order(connection, order_id)
        if order is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
        if order["status"] != "OPEN":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Order không còn đang phục vụ.",
            )

        sent: dict[str, KitchenSentQuantity] = {}
        prior = printed_kitchen_snapshots(connection, order_id)
        for snapshot in prior:
            for item in snapshot.get("items", []):
                key = item_identity(item)
                if key not in sent:
                    sent[key] = KitchenSentQuantity(
                        menu_item_id=item.get("menu_item_id"),
                        menu_item_option_id=item.get("menu_item_option_id"),
                        name=item.get("name") or "", option=item.get("option"),
                        quantity=0,
                    )
                sent[key].quantity += float(item["quantity"])

        retry = pending_kitchen_ticket(connection, order_id) is not None
        if prior and not retry and load_settings().get("print_reduce_ticket", True):
            retry = pending_reduction(connection, order_id) is not None or bool(
                reduced_items(current_kitchen_items(connection, order_id), prior)
            )
        return KitchenStatusOutput(
            sent_items=[item for item in sent.values() if round(item.quantity, 6) > 0],
            retry_pending=retry,
        )


@router.post("/orders/{order_id}/send-kitchen", response_model=KitchenSendOutput)
def send_order_to_kitchen(
    order_id: int, payload: KitchenSendInput | None = None,
) -> KitchenSendOutput:
    with kitchen_lock_for(order_id):
        result = process_kitchen_tickets(order_id, payload, reductions_only=False)
    if result.ticket_id is not None:
        request_backup(reason="kitchen-ticket")
    return result


def print_order_reductions(order_id: int) -> None:
    """Run after the sale commits. A printer failure must never fail the save."""
    try:
        with kitchen_lock_for(order_id):
            result = process_kitchen_tickets(order_id, None, reductions_only=True)
        if result and result.ticket_id is not None:
            request_backup(reason="kitchen-reduction")
    except Exception:
        _print_failure("reduction_print_failed", exc_info=True)


def is_new_order_after_table_move(connection, order) -> bool:
    """True when this order is the first new dine-in order on a table after
    another order moved away from it in the same business day."""
    if order["order_type"] != "DINE_IN" or order["table_id"] is None:
        return False
    order_id = int(order["id"])
    table_id = int(order["table_id"])
    order_time = str(order["order_time"])
    order_day = str(order["business_day"])

    # An order that itself moved onto its current table keeps its original
    # sequence and never carries "(mới)".
    moved_in = connection.execute(
        """
        SELECT 1 FROM sales_order_table_moves AS m
        WHERE m.order_id = ?
          AND m.to_table_id = ?
          AND m.undo_of IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM sales_order_table_moves AS u
              WHERE u.undo_of = m.id
          )
        LIMIT 1
        """,
        (order_id, table_id),
    ).fetchone()
    if moved_in is not None:
        return False

    latest = connection.execute(
        """
        SELECT m.id, m.moved_at
        FROM sales_order_table_moves AS m
        WHERE m.from_table_id = ?
          AND m.order_id <> ?
          AND m.undo_of IS NULL
          AND m.moved_at <= ?
          AND NOT EXISTS (
              SELECT 1 FROM sales_order_table_moves AS u
              WHERE u.undo_of = m.id
          )
        ORDER BY m.moved_at DESC, m.id DESC
        LIMIT 1
        """,
        (table_id, order_id, order_time),
    ).fetchone()
    if latest is None:
        return False
    if business_day(latest["moved_at"]).isoformat() != order_day:
        return False

    earlier = connection.execute(
        """
        SELECT 1 FROM sales_orders
        WHERE id <> ?
          AND order_type = 'DINE_IN'
          AND table_id = ?
          AND business_day = ?
          AND order_time >= ?
          AND (order_time < ? OR (order_time = ? AND id < ?))
          AND (status <> 'VOID' OR kitchen_sent_at IS NOT NULL)
        LIMIT 1
        """,
        (order_id, table_id, order_day, latest["moved_at"],
         order_time, order_time, order_id),
    ).fetchone()
    return earlier is None


def process_kitchen_tickets(order_id: int, payload: KitchenSendInput | None, *, reductions_only: bool):
    """Caller owns the order lock. Never keep a SQLite transaction across printer I/O."""
    settings = pos_settings_output(load_settings())
    if reductions_only and not settings.print_reduce_ticket:
        return None
    last = None
    checker_blocked = False
    while True:
        with closing(connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            order = select_order(connection, order_id)
            if reductions_only and (order is None or order["status"] != "OPEN"):
                return last
            if order is None:
                raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
            if order["status"] != "OPEN":
                raise HTTPException(409, "Chỉ gửi bếp với Order đang phục vụ.")
            check_order_version(order, payload.expected_version if payload else None)

            prior = printed_kitchen_snapshots(connection, order_id)
            current = current_kitchen_items(connection, order_id)
            reductions = reduced_items(current, prior) if settings.print_reduce_ticket else []
            retry = pending_reduction(connection, order_id) if settings.print_reduce_ticket else None
            # Finish an earlier SEND before its reduction. A broken checker
            # must not prevent the kitchen from receiving a stop instruction.
            pending_send = pending_kitchen_ticket(connection, order_id)
            if pending_send and not checker_blocked and (
                not reductions_only or (pending_send["kitchen_print_ok"] and reductions)
            ):
                retry = pending_send
            if retry is not None:
                ticket = retry
                prior = printed_kitchen_snapshots(connection, order_id, before_id=ticket["id"])
            else:
                if reductions:
                    ticket_type = "REDUCE"
                    ticket_items = [{**item, "quantity": -item["quantity"]} for item in reductions]
                elif reductions_only or checker_blocked:
                    return last
                else:
                    ticket_type = "SEND"
                    ticket_items = unsent_items(current, prior)
                if not ticket_items:
                    return last or KitchenSendOutput(
                        ticket_id=None, order_id=order_id,
                        order_code=order["order_code"], sent_at=None,
                        printer_name=None, print_status="NO_NEW_ITEMS",
                        error_message=None, printer_results=[],
                    )
                sent_at = vietnam_now()
                snapshot = kitchen_payload(order, ticket_items)
                cursor = connection.execute(
                    """
                    INSERT INTO kitchen_tickets (
                        sales_order_id, sent_at, printer_name,
                        print_status, error_message, payload_json,
                        kitchen_print_ok, check_print_ok, ticket_type
                    ) VALUES (?, ?, NULL, 'FAILED', NULL, ?, 0, 0, ?)
                    """,
                    (order_id, sent_at, json.dumps(snapshot, ensure_ascii=False), ticket_type),
                )
                ticket = connection.execute(
                    "SELECT * FROM kitchen_tickets WHERE id=?", (cursor.lastrowid,),
                ).fetchone()
            is_new_table = is_new_order_after_table_move(connection, order)

        result = dispatch_kitchen_ticket(
            settings, order, ticket, prior, payload.temporary_note if payload else "",
            checker_blocked=checker_blocked, is_new_table=is_new_table,
        )
        if result.print_status == "FAILED":
            if ticket["ticket_type"] == "SEND" and reductions and ticket["kitchen_print_ok"]:
                checker_blocked = True
            else:
                return result
        if ticket["ticket_type"] == "SEND" and not retry:
            return result
        # Re-read current quantities after each reduction or partial retry.
        last = result


def dispatch_kitchen_ticket(
    settings: PosSettingsOutput, order, ticket, prior: list[dict], temporary_note: str,
    *, checker_blocked: bool, is_new_table: bool = False,
) -> KitchenSendOutput:
    ticket_id = ticket["id"]
    order_id = order["id"]
    sent_at = ticket["sent_at"]
    ticket_items = json.loads(ticket["payload_json"])["items"]
    kitchen_ok = bool(ticket["kitchen_print_ok"])
    check_ok = bool(ticket["check_print_ok"])
    is_send = ticket["ticket_type"] == "SEND"
    results: list[PrintDestinationResult] = []
    templates = get_templates(load_settings())
    # The checker receives ALL changes. The kitchen receives only
    # those enabled at order-line creation. Store the full ticket once.
    kitchen_items = [
        item for item in ticket_items
        if item.get("print_to_kitchen", True)
    ]
    # Check-only tickets are acknowledged for quantity tracking, but
    # only successful slips containing kitchen items count as a batch.
    batch_number = None
    if is_send and kitchen_items:
        batch_number = 1 + sum(
            any(item.get("print_to_kitchen", True) for item in slip.get("items", []))
            for slip in prior if slip["ticket_type"] == "SEND"
        )
    for role, already_ok in (
        ("KITCHEN", kitchen_ok), ("CASHIER", check_ok)
    ):
        kind: TemplateKind = "KITCHEN" if role == "KITCHEN" else "CHECK"
        template = templates[kind]
        printer_name = resolve_template_printer(settings, kind, template)
        if already_ok:
            result = PrintDestinationResult(
                role=role, printer_name=(printer_name or None)
                if (role != "KITCHEN" or kitchen_items) else None,
                ok=True,
            )
        elif role == "KITCHEN" and not kitchen_items:
            # No kitchen job. Acknowledge this destination without
            # requiring a printer or emitting an empty slip.
            result = PrintDestinationResult(
                role=role, printer_name=None, ok=True,
            )
        elif role == "CASHIER" and checker_blocked:
            result = PrintDestinationResult(
                role=role, printer_name=printer_name or None, ok=False,
                error="Cần in phiếu kiểm đồ gốc trước khi in phiếu giảm.",
            )
        elif not printer_name:
            _print_failure("printer_missing")
            result = PrintDestinationResult(
                role=role, printer_name=None, ok=False,
                error="Chưa cấu hình máy in "
                      + ("bếp." if role == "KITCHEN" else "thu ngân."),
            )
        else:
            items = kitchen_items if role == "KITCHEN" else ticket_items
            if is_send:
                text = render_kitchen_template(
                    {**dict(order), "is_new_table_after_move": is_new_table},
                    items, kind, template, sent_at=sent_at,
                    batch_number=batch_number, temporary_note=temporary_note,
                )
                text = with_print_style(text, template)
            else:
                text = reduction_slip(
                    order, items, sent_at, check=role == "CASHIER",
                    is_new_table=is_new_table,
                )
            ok, error = print_text(printer_name, text)
            result = PrintDestinationResult(
                role=role, printer_name=printer_name, ok=ok, error=error,
            )
        results.append(result)
        if role == "KITCHEN" and not result.ok:
            # The checker must not claim a kitchen send that failed.
            batch_number = None
        # Persist each destination immediately, so retry never
        # knowingly reprints a successfully dispatched slip.
        # A skipped destination is not a partial reduction. If its only
        # real printer fails, the next save must recompute the quantities.
        if result.ok and not already_ok and (is_send or role != "KITCHEN" or kitchen_items):
            col = "kitchen_print_ok" if role == "KITCHEN" else "check_print_ok"
            with closing(connect()) as connection, connection:
                connection.execute(
                    f"UPDATE kitchen_tickets SET {col} = 1 WHERE id = ?",
                    (ticket_id,),
                )
                if is_send and role == "KITCHEN" and kitchen_items:
                    connection.execute(
                        """
                        UPDATE sales_orders
                        SET kitchen_sent_at = ?, updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                        """, (sent_at, order_id),
                    )

    failures = [
        ("Bếp" if r.role == "KITCHEN" else "Thu ngân")
        + ": " + (r.error or "In lỗi")
        for r in results if not r.ok
    ]
    print_status = "FAILED" if failures else "PRINTED"
    error_message = "; ".join(failures) if failures else None
    printer_names = list(dict.fromkeys(
        r.printer_name for r in results if r.printer_name
    ))
    with closing(connect()) as connection, connection:
        connection.execute(
            """
            UPDATE kitchen_tickets
            SET print_status = ?, error_message = ?, printer_name = ?,
                kitchen_print_ok = ?, check_print_ok = ?
            WHERE id = ?
            """,
            (print_status, error_message, ", ".join(printer_names) or None,
             int(results[0].ok and (is_send or bool(kitchen_items) or not failures)),
             int(results[1].ok), ticket_id),
        )
    return KitchenSendOutput(
        ticket_id=ticket_id, order_id=order_id,
        order_code=order["order_code"], sent_at=sent_at,
        printer_name=", ".join(printer_names) or None,
        print_status=print_status, error_message=error_message,
        printer_results=results,
    )


@router.post("/orders/{order_id}/print-receipt", response_model=PrintDispatchOutput)
def print_sale_receipt(order_id: int) -> PrintDispatchOutput:
    settings = pos_settings_output(load_settings())
    with closing(connect()) as connection:
        order = select_order(connection, order_id)
        if order is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
        if order["status"] != "PAID":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Chỉ in phiếu thanh toán cho đơn đã thanh toán.",
            )
        check_receipt_access(order["paid_at"])
        content = build_cashier_receipt(connection, order)
        template = get_templates(load_settings())["RECEIPT"]
    print_status, error, results = dispatch_template_print(
        settings, "RECEIPT", template, with_print_style(content, template)
    )
    return PrintDispatchOutput(
        order_id=order_id,
        order_code=order["order_code"],
        print_status=print_status,
        error_message=error,
        printer_results=results,
    )


@router.post("/orders/{order_id}/print-estimate", response_model=PrintDispatchOutput)
def print_sale_estimate(order_id: int) -> PrintDispatchOutput:
    """Print a provisional 80 mm bill to cashier without closing the order."""
    settings = pos_settings_output(load_settings())
    with closing(connect()) as connection:
        order = select_order(connection, order_id)
        if order is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
        if order["status"] != "OPEN":
            raise HTTPException(status_code=409, detail="Chỉ in tạm tính cho Order đang phục vụ.")
        content = build_cashier_receipt(connection, order, provisional=True)
        template = get_templates(load_settings())["ESTIMATE"]
    print_status, error, results = dispatch_template_print(
        settings, "ESTIMATE", template, with_print_style(content, template)
    )
    return PrintDispatchOutput(
        order_id=order_id, order_code=order["order_code"],
        print_status=print_status, error_message=error, printer_results=results,
    )


@router.post("/orders/{order_id}/print-cancel", response_model=PrintDispatchOutput)
def print_sale_cancel(order_id: int) -> PrintDispatchOutput:
    """Print an explicit cancellation; never resend old kitchen item tickets."""
    settings = pos_settings_output(load_settings())
    with closing(connect()) as connection:
        order = select_order(connection, order_id)
        if order is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
        if order["status"] != "VOID":
            raise HTTPException(status_code=409, detail="Chỉ in phiếu hủy cho Order đã hủy.")
        if order["kitchen_sent_at"] is None:
            raise HTTPException(status_code=409, detail="Order chưa gửi bếp.")
        table_name = order["table_name"] or ""
        if is_new_order_after_table_move(connection, order) and table_name:
            table_name = f"{table_name} (mới)"
        lines = [
            "ỐC 11 - HỦY TOÀN BỘ ORDER", "=" * 36,
            f"Mã đơn: {order['order_code']}",
            f"Bàn: {order['area_name'] or ''} / {table_name}",
            "-" * 36,
        ]
        for item in select_order_items(connection, order_id):
            lines.append(
                f"{format_quantity(float(item['quantity']))} x {item['item_name_snapshot']}"
            )
            if item["option_name_snapshot"]:
                lines.append(f"  {item['option_name_snapshot']}")
        lines.extend([
            "-" * 36,
            f"Lý do: {order['void_reason'] or 'Hủy order'}",
            "KHÔNG CHẾ BIẾN / NGỪNG CHẾ BIẾN",
            "", "", "",
        ])
    print_status, error, results = dispatch_print(
        settings, "KITCHEN", "\r\n".join(thermal_text(line) for line in lines)
    )
    return PrintDispatchOutput(
        order_id=order_id, order_code=order["order_code"],
        print_status=print_status, error_message=error, printer_results=results,
    )

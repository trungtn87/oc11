"""Two-way Local-First Cloudflare Sync (Plan B: Workers Free + D1 polling).

- POS writes always commit to local SQLite first, recording a transactional outbox row
  inside the same SQLite transaction when Cloud Sync is enabled.
- Two LAN printers (EOM-200 kitchen, XP-80C cashier) remain strictly local via settings.json
  and are never overridden by Cloud Sync.
- Background worker pushes pending outbox commands and pulls remote events (e.g. Android
  online purchases & stocktakes) every 15 seconds with exponential backoff when offline.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from contextlib import closing
from contextvars import ContextVar
from typing import Any, Callable, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .api_access import api_request_allowed
from .business_time import business_day, vietnam_now
from .database import connect


def _local_only(request: Request) -> None:
    if (
        not request.client
        or request.client.host not in ("127.0.0.1", "::1")
        or not api_request_allowed(request)
    ):
        raise HTTPException(status_code=403, detail="Chỉ mở trên máy thu ngân.")

logger = logging.getLogger(__name__)

# Prevents pulled remote events from echoing back into sync_outbox.
suppress_outbox: ContextVar[bool] = ContextVar("suppress_outbox", default=False)

SYNC_USER_AGENT = "OC11-POS/1.0"
POLL_INTERVAL_SECONDS = 15.0
POLL_CONSERVE_SECONDS = 45.0
POLL_IDLE_OR_PROTECT_SECONDS = 60.0
OPEN_ORDER_DEBOUNCE_NORMAL_SECONDS = 8.0
OPEN_ORDER_DEBOUNCE_CONSERVE_SECONDS = 30.0
IDLE_AFTER_SECONDS = 300.0
BACKOFF_MIN_SECONDS = 5.0
BACKOFF_MAX_SECONDS = 60.0
PUSH_BATCH_SIZE = 25
COALESCABLE_OP_TYPES = frozenset({"SALE_ORDER_SYNC", "CATALOG_SYNC"})

TransportFn = Callable[[str, str, dict[str, str], bytes | None, float], tuple[int, dict[str, str], bytes]]


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _meta_get(db: sqlite3.Connection, key: str, default: str = "") -> str:
    row = db.execute("SELECT value FROM app_meta WHERE key = ?", (key,)).fetchone()
    return str(row[0]) if row is not None and row[0] is not None else default


def _meta_set(db: sqlite3.Connection, key: str, value: str) -> None:
    db.execute(
        "INSERT INTO app_meta (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )


def _is_enabled(db: sqlite3.Connection) -> bool:
    if os.getenv("OC11_CLOUD_SYNC_URL") and os.getenv("OC11_CLOUD_SYNC_TOKEN"):
        flag = _meta_get(db, "cloud_sync_enabled", "1")
        return flag == "1"
    return (
        _meta_get(db, "cloud_sync_enabled", "0") == "1"
        and bool(_meta_get(db, "cloud_sync_url"))
        and bool(_meta_get(db, "cloud_sync_token"))
    )


def _config_from_db(db: sqlite3.Connection) -> tuple[bool, str, str, str]:
    url = (_meta_get(db, "cloud_sync_url") or os.getenv("OC11_CLOUD_SYNC_URL", "")).strip().rstrip("/")
    token = (_meta_get(db, "cloud_sync_token") or os.getenv("OC11_CLOUD_SYNC_TOKEN", "")).strip()
    device_id = _meta_get(db, "cloud_sync_device_id", "")
    enabled = _is_enabled(db) and bool(url) and bool(token)
    return enabled, url, token, device_id


def _ensure_sync_uid(db: sqlite3.Connection, table: str, row_id: int) -> str:
    row = db.execute(f'SELECT sync_uid FROM "{table}" WHERE id = ?', (row_id,)).fetchone()
    if row is not None and row["sync_uid"]:
        return str(row["sync_uid"])
    uid = f"{table}-{uuid4().hex}"
    db.execute(f'UPDATE "{table}" SET sync_uid = ? WHERE id = ?', (uid, row_id))
    return uid


def pause_cloud_sync_after_restore(db: sqlite3.Connection) -> None:
    """Zombie-Sync Guard: pause Cloud Sync automatically after restoring an old local backup
    so stale local records never overwrite newer cloud data on startup."""
    _meta_set(db, "cloud_sync_enabled", "0")
    _meta_set(db, "cloud_sync_paused_reason", "RESTORED_BACKUP")
    _meta_set(db, "cloud_sync_paused_at", vietnam_now())
    tables = {
        row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    if "sync_outbox" in tables:
        db.execute(
            """
            UPDATE sync_outbox
            SET status = 'FAILED',
                last_error = 'Tạm dừng tự động sau khi khôi phục bản sao lưu cũ.'
            WHERE status = 'PENDING'
            """
        )


def enqueue_outbox(
    db: sqlite3.Connection,
    *,
    op_type: str,
    entity_type: str,
    entity_uid: str,
    payload: dict[str, Any],
    expected_version: int | None = None,
    occurred_at: str | None = None,
    client_sync_id: str | None = None,
) -> str | None:
    """Insert or coalesce an outbox command inside the caller's active SQLite transaction."""
    if suppress_outbox.get():
        return None
    if not _is_enabled(db):
        return None

    sync_id = client_sync_id or f"op-{uuid4().hex}"
    encoded = _canonical_json(payload)
    digest = _sha256_hex(encoded)
    stamp = occurred_at or vietnam_now()

    # Coalesce rapid updates to the same PENDING SALE_ORDER_SYNC or CATALOG_SYNC row
    if op_type in COALESCABLE_OP_TYPES and entity_uid:
        existing = db.execute(
            """
            SELECT id, client_sync_id
            FROM sync_outbox
            WHERE status = 'PENDING' AND op_type = ? AND entity_uid = ?
            ORDER BY id DESC LIMIT 1
            """,
            (op_type, entity_uid),
        ).fetchone()
        if existing is not None:
            db.execute(
                """
                UPDATE sync_outbox
                SET payload_json = ?, payload_hash = ?, occurred_at = ?, last_error = NULL
                WHERE id = ?
                """,
                (encoded, digest, stamp, int(existing["id"])),
            )
            return str(existing["client_sync_id"])

    db.execute(
        """
        INSERT OR IGNORE INTO sync_outbox (
            client_sync_id, op_type, entity_type, entity_uid,
            payload_json, payload_hash, expected_version, occurred_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
        """,
        (sync_id, op_type, entity_type, entity_uid, encoded, digest, expected_version, stamp),
    )
    return sync_id


def enqueue_sale_order(db: sqlite3.Connection, order_id: int) -> str | None:
    """Snapshot a sales_orders row + lines + inventory deltas into sync_outbox."""
    if suppress_outbox.get() or not _is_enabled(db):
        return None
    order = db.execute("SELECT * FROM sales_orders WHERE id = ?", (order_id,)).fetchone()
    if order is None:
        return None

    uid = _ensure_sync_uid(db, "sales_orders", order_id)
    item_rows = db.execute(
        "SELECT * FROM sales_order_items WHERE sales_order_id = ? ORDER BY id",
        (order_id,),
    ).fetchall()
    item_index_by_id = {int(r["id"]): idx for idx, r in enumerate(item_rows)}
    items = [
        {
            "menu_item_id": int(r["menu_item_id"]),
            "menu_item_option_id": r["menu_item_option_id"],
            "item_name_snapshot": r["item_name_snapshot"],
            "option_name_snapshot": r["option_name_snapshot"],
            "unit_name_snapshot": r["unit_name_snapshot"],
            "quantity": float(r["quantity"]),
            "unit_price": int(r["unit_price"]),
            "line_total": int(r["line_total"]),
            "unit_cost_snapshot": r["unit_cost_snapshot"],
            "cost_total_snapshot": r["cost_total_snapshot"],
            "note": r["note"],
            "print_to_kitchen": int(r["print_to_kitchen"]),
            "stock_skipped": int(r["stock_skipped"]),
        }
        for r in item_rows
    ]
    surcharges: list[dict[str, Any]] = []
    if item_index_by_id:
        placeholders = ",".join("?" for _ in item_index_by_id)
        try:
            for s in db.execute(
                f"SELECT * FROM sales_order_item_surcharges WHERE sales_order_item_id IN ({placeholders}) ORDER BY id",
                tuple(item_index_by_id.keys()),
            ):
                keys = set(s.keys())
                name = s["name"] if "name" in keys else (s["label"] if "label" in keys else "")
                amount = int(s["amount"]) if "amount" in keys else (int(s["line_total"]) if "line_total" in keys else 0)
                surcharges.append(
                    {
                        "item_line_index": item_index_by_id[int(s["sales_order_item_id"])],
                        "name": str(name or ""),
                        "amount": amount,
                    }
                )
        except sqlite3.OperationalError:
            pass
    fund_txs = [
        {
            "sync_uid": ft["sync_uid"] or f"sale-ft-{order['order_code']}-{ft['reference_code'] or ft['id']}",
            "fund_account_id": int(ft["fund_account_id"]),
            "transaction_time": ft["transaction_time"],
            "business_day": ft["business_day"],
            "transaction_type": ft["transaction_type"],
            "category_id": ft["category_id"],
            "direction": ft["direction"],
            "amount": int(ft["amount"]),
            "source_component": ft["source_component"],
            "reference_code": ft["reference_code"],
            "description": ft["description"],
            "is_void": int(ft["is_void"]),
            "fund_balance_after": int(ft["current_balance"]) if ft["current_balance"] is not None else None,
        }
        for ft in db.execute(
            """
            SELECT t.*, fa.current_balance
            FROM fund_transactions t
            LEFT JOIN fund_accounts fa ON fa.id = t.fund_account_id
            WHERE t.source_type = 'SALE' AND t.source_id = ?
            ORDER BY t.id
            """,
            (str(order_id),),
        )
    ]
    moves = [
        {
            "item_id": int(m["item_id"]),
            "movement_time": m["movement_time"],
            "quantity_delta": float(m["quantity_delta"]),
            "source_type": m["source_type"],
            "source_line_id": m["source_line_id"],
            "note": m["note"],
        }
        for m in db.execute(
            "SELECT * FROM inventory_movements WHERE source_type IN ('SALE', 'SALE_VOID') AND source_id = ? ORDER BY id",
            (str(order_id),),
        )
    ]

    payload = {
        "order_code": order["order_code"],
        "order_time": order["order_time"],
        "business_day": order["business_day"],
        "status": order["status"],
        "customer_id": order["customer_id"],
        "fund_account_id": order["fund_account_id"],
        "total_amount": int(order["total_amount"]),
        "discount_amount": int(order["discount_amount"] or 0),
        "discount_reason": order["discount_reason"],
        "actual_received_amount": order["actual_received_amount"],
        "received_difference": int(order["received_difference"] or 0),
        "payment_reference_code": order["payment_reference_code"],
        "paid_at": order["paid_at"],
        "note": order["note"],
        "void_reason": order["void_reason"],
        "voided_at": order["voided_at"],
        "order_type": order["order_type"],
        "table_id": order["table_id"],
        "guest_count": order["guest_count"],
        "kitchen_sent_at": order["kitchen_sent_at"],
        "settlement_status": order["settlement_status"],
        "stock_processed_at": order["stock_processed_at"],
        "version": int(order["version"] or 0),
        "items": items,
        "surcharges": surcharges,
        "fund_transactions": fund_txs,
        "inventory_deltas": moves,
    }
    return enqueue_outbox(
        db,
        op_type="SALE_ORDER_SYNC",
        entity_type="SALES_ORDER",
        entity_uid=uid,
        payload=payload,
        expected_version=max(0, int(order["version"] or 0) - 1),
        occurred_at=order["updated_at"] or order["order_time"],
    )


def enqueue_catalog_row(db: sqlite3.Connection, table: str, row_id: int) -> str | None:
    if suppress_outbox.get() or not _is_enabled(db):
        return None
    row = db.execute(f'SELECT * FROM "{table}" WHERE id = ?', (row_id,)).fetchone()
    if row is None:
        return None
    uid = _ensure_sync_uid(db, table, row_id)
    record = dict(row)
    row_version = int(record.pop("row_version", 1) or 1)
    record.pop("id", None)
    record.pop("sync_uid", None)
    record.pop("updated_at", None)
    payload: dict[str, Any] = {"table": table, "local_id": int(row_id), "record": record}
    if table == "items":
        payload["conversions"] = [
            {
                "unit_id": int(c["unit_id"]),
                "quantity_in_smallest_unit": float(c["quantity_in_smallest_unit"]),
                "is_active": int(c["is_active"]),
            }
            for c in db.execute(
                "SELECT unit_id, quantity_in_smallest_unit, is_active FROM item_unit_conversions WHERE item_id = ? ORDER BY id",
                (row_id,),
            )
        ]
    return enqueue_outbox(
        db,
        op_type="CATALOG_SYNC",
        entity_type=table.upper(),
        entity_uid=uid,
        payload=payload,
        expected_version=max(1, row_version - 1),
    )


def enqueue_purchase_receipt(db: sqlite3.Connection, receipt_id: int, action: str = "UPSERT") -> str | None:
    if suppress_outbox.get() or not _is_enabled(db):
        return None
    row = db.execute("SELECT * FROM purchase_receipts WHERE id = ?", (receipt_id,)).fetchone()
    if row is None:
        return None
    uid = row["client_sync_id"] or _ensure_sync_uid(db, "purchase_receipts", receipt_id)
    lines = [
        dict(r)
        for r in db.execute(
            "SELECT item_id, unit_id, quantity, conversion_factor, quantity_in_smallest_unit, unit_price, line_total, note "
            "FROM purchase_receipt_items WHERE purchase_receipt_id = ? ORDER BY id",
            (receipt_id,),
        )
    ]
    movements = [
        dict(r)
        for r in db.execute(
            "SELECT item_id, movement_time, quantity_delta, source_type, source_line_id, note "
            "FROM inventory_movements WHERE source_type IN ('PURCHASE_RECEIPT', 'PURCHASE_RECEIPT_VOID') AND source_id = ? ORDER BY id",
            (str(receipt_id),),
        )
    ]
    fund_txs = [
        {
            "sync_uid": ft["sync_uid"] or f"pr-ft-{row['receipt_code']}-{ft['reference_code'] or ft['id']}",
            "fund_account_id": int(ft["fund_account_id"]),
            "transaction_time": ft["transaction_time"],
            "business_day": ft["business_day"],
            "transaction_type": ft["transaction_type"],
            "category_id": ft["category_id"],
            "direction": ft["direction"],
            "amount": int(ft["amount"]),
            "source_component": ft["source_component"],
            "reference_code": ft["reference_code"],
            "description": ft["description"],
            "note": ft["note"] if "note" in ft.keys() else None,
            "is_void": int(ft["is_void"]),
            "fund_balance_after": int(ft["current_balance"]) if ft["current_balance"] is not None else None,
        }
        for ft in db.execute(
            """
            SELECT t.*, fa.current_balance
            FROM fund_transactions t
            LEFT JOIN fund_accounts fa ON fa.id = t.fund_account_id
            WHERE t.source_type = 'PURCHASE_RECEIPT' AND t.source_id = ?
            ORDER BY t.id
            """,
            (str(receipt_id),),
        )
    ]
    return enqueue_outbox(
        db,
        op_type="PURCHASE_RECEIPT_SYNC",
        entity_type="PURCHASE_RECEIPT",
        entity_uid=str(uid),
        payload={
            "action": action,
            "receipt": dict(row),
            "items": lines,
            "movements": movements,
            "fund_transactions": fund_txs,
        },
        expected_version=int(row["version"] or 0),
        occurred_at=row["updated_at"] or row["receipt_time"],
    )


def enqueue_stock_adjustment(db: sqlite3.Connection, adjustment_id: int) -> str | None:
    if suppress_outbox.get() or not _is_enabled(db):
        return None
    row = db.execute("SELECT * FROM stock_adjustments WHERE id = ?", (adjustment_id,)).fetchone()
    if row is None:
        return None
    uid = row["client_sync_id"] or _ensure_sync_uid(db, "stock_adjustments", adjustment_id)
    lines = [
        dict(r)
        for r in db.execute(
            "SELECT item_id, system_quantity, actual_quantity, quantity_delta, note "
            "FROM stock_adjustment_items WHERE stock_adjustment_id = ? ORDER BY id",
            (adjustment_id,),
        )
    ]
    return enqueue_outbox(
        db,
        op_type="STOCKTAKE_SYNC",
        entity_type="STOCKTAKE",
        entity_uid=str(uid),
        payload={"adjustment": dict(row), "items": lines},
        occurred_at=row["adjustment_time"],
    )


def enqueue_fund_tx(db: sqlite3.Connection, tx_id: int, action: str = "UPSERT") -> str | None:
    if suppress_outbox.get() or not _is_enabled(db):
        return None
    row = db.execute("SELECT * FROM fund_transactions WHERE id = ?", (tx_id,)).fetchone()
    if row is None:
        return None
    uid = _ensure_sync_uid(db, "fund_transactions", tx_id)
    bal_row = db.execute(
        "SELECT current_balance FROM fund_accounts WHERE id = ?",
        (int(row["fund_account_id"]),),
    ).fetchone()
    payload: dict[str, Any] = {
        "action": action,
        "transaction": dict(row),
        "fund_balance_after": int(bal_row["current_balance"]) if bal_row is not None else None,
    }
    if row["source_type"] == "PURCHASE_RECEIPT_BATCH":
        batch_rows = db.execute(
            "SELECT receipt_code FROM purchase_receipts WHERE batch_payment_id = ? ORDER BY id",
            (tx_id,),
        ).fetchall()
        if batch_rows:
            payload["batch_receipt_codes"] = [str(r["receipt_code"]) for r in batch_rows]
    return enqueue_outbox(
        db,
        op_type="FUND_TX_SYNC",
        entity_type="FUND_TRANSACTION",
        entity_uid=uid,
        payload=payload,
        occurred_at=row["transaction_time"],
    )


def _default_transport(
    method: str,
    url: str,
    headers: dict[str, str],
    body: bytes | None,
    timeout: float,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


def _apply_android_purchase_event(event: dict[str, Any]) -> list[int]:
    """Apply a remote ANDROID_PURCHASE_CREATE event into local SQLite idempotently."""
    from .purchase_receipts import (
        PurchaseReceiptInput,
        apply_payments,
        clean_text,
        ensure_supplier,
        insert_receipt_lines,
        local_receipt_time,
        normalize_payment_status,
        prepare_items,
        purchase_hash,
        resolve_actual_paid_amount,
        resolve_goods_rounding_amount,
    )

    body = event.get("payload") or {}
    receipt_code = str(body.get("receipt_code") or "").strip()
    raw_doc = body.get("payload")
    if not receipt_code or not isinstance(raw_doc, dict):
        return []

    doc = PurchaseReceiptInput.model_validate(raw_doc)
    sync_id = (doc.client_sync_id or event.get("client_sync_id") or "").strip()
    if not sync_id:
        return []

    digest = str(body.get("payload_hash") or purchase_hash(doc))
    payment_status = normalize_payment_status(doc.payment_status)
    receipt_time = local_receipt_time(doc.receipt_time)
    receipt_day = business_day(receipt_time).isoformat()

    token = suppress_outbox.set(True)
    try:
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute(
                "SELECT id FROM purchase_receipts WHERE client_sync_id = ? OR receipt_code = ? LIMIT 1",
                (sync_id, receipt_code),
            ).fetchone()
            if existing is not None:
                return []

            supplier = ensure_supplier(db, doc.supplier_id)
            prepared_items, goods_total = prepare_items(db, doc.items)
            shipping_fee = int(doc.shipping_fee or 0)
            total_amount = goods_total + shipping_fee
            goods_rounding_amount = resolve_goods_rounding_amount(
                payment_status,
                goods_total,
                doc.goods_payable_amount,
                shipping_fee,
            )
            actual_paid_amount = resolve_actual_paid_amount(
                payment_status,
                total_amount,
                doc.actual_paid_amount,
                goods_paid_amount=doc.goods_paid_amount,
                shipping_fee=shipping_fee,
            )

            cursor = db.execute(
                """
                INSERT INTO purchase_receipts (
                    receipt_code, client_sync_id, client_payload_hash, supplier_id,
                    receipt_time, business_day, description, goods_total,
                    goods_rounding_amount, shipping_fee, total_amount,
                    actual_paid_amount, payment_status, replaces_receipt_id,
                    sync_uid, row_version, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                """,
                (
                    receipt_code,
                    sync_id,
                    digest,
                    doc.supplier_id,
                    receipt_time,
                    receipt_day,
                    clean_text(doc.description),
                    goods_total,
                    goods_rounding_amount,
                    shipping_fee,
                    total_amount,
                    actual_paid_amount,
                    payment_status,
                    doc.replaces_receipt_id,
                    sync_id,
                ),
            )
            receipt_id = int(cursor.lastrowid)
            insert_receipt_lines(
                db,
                receipt_id=receipt_id,
                receipt_code=receipt_code,
                receipt_time=receipt_time,
                prepared_items=prepared_items,
            )
            if actual_paid_amount:
                payment_reference = apply_payments(
                    db,
                    receipt_id,
                    receipt_code,
                    supplier["name"],
                    receipt_time,
                    receipt_day,
                    doc,
                    goods_total=goods_total,
                    actual_paid_amount=actual_paid_amount,
                    previous={},
                )
                db.execute(
                    "UPDATE purchase_receipts SET payment_reference_code = ? WHERE id = ?",
                    (payment_reference, receipt_id),
                )
            return [line.item_id for line in doc.items]
    finally:
        suppress_outbox.reset(token)


def _apply_android_stocktake_event(event: dict[str, Any]) -> None:
    """Apply a remote ANDROID_STOCKTAKE_CREATE event into local SQLite idempotently."""
    from .audit import record
    from .inventory import current_quantity

    body = event.get("payload") or {}
    adjustment_code = str(body.get("adjustment_code") or "").strip()
    adjustment_time = str(body.get("adjustment_time") or vietnam_now())
    raw_doc = body.get("payload") or {}
    items_resolved = body.get("items_resolved") or []
    sync_id = str(raw_doc.get("client_sync_id") or event.get("client_sync_id") or "").strip()
    digest = str(body.get("payload_hash") or "")
    reason = str(raw_doc.get("reason") or "Kiểm kho").strip() or "Kiểm kho"
    note_raw = raw_doc.get("note")
    note = str(note_raw).strip() or None if note_raw is not None else None
    movement_note = reason if note is None else f"{reason} - {note}"

    if not adjustment_code or not sync_id or not items_resolved:
        return

    token = suppress_outbox.set(True)
    try:
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute(
                "SELECT id FROM stock_adjustments WHERE client_sync_id = ? OR adjustment_code = ? LIMIT 1",
                (sync_id, adjustment_code),
            ).fetchone()
            if existing is not None:
                return

            cursor = db.execute(
                """
                INSERT INTO stock_adjustments (
                    adjustment_code, adjustment_time, reason, note,
                    client_sync_id, client_payload_hash, sync_uid, row_version, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
                """,
                (adjustment_code, adjustment_time, reason, note, sync_id, digest, sync_id),
            )
            adjustment_id = int(cursor.lastrowid)
            for line in items_resolved:
                item_id = int(line["item_id"] if "item_id" in line else line["itemId"])
                act_raw = line["actual_quantity"] if "actual_quantity" in line else line["actualQty"]
                act_qty = float(act_raw)
                # Always reconcile against local physical balance at adjustment_time so
                # cloud/POS drift can never double-add a stale delta.
                local_sys_qty = current_quantity(db, item_id, as_of=adjustment_time)
                local_delta = act_qty - local_sys_qty
                item_cursor = db.execute(
                    """
                    INSERT INTO stock_adjustment_items (
                        stock_adjustment_id, item_id, system_quantity,
                        actual_quantity, quantity_delta, note
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (adjustment_id, item_id, local_sys_qty, act_qty, local_delta, note),
                )
                db.execute(
                    """
                    INSERT INTO inventory_movements (
                        item_id, movement_time, quantity_delta, source_type,
                        source_id, source_line_id, note, created_at
                    ) VALUES (?, ?, ?, 'STOCK_ADJUSTMENT', ?, ?, ?, CURRENT_TIMESTAMP)
                    """,
                    (
                        item_id,
                        adjustment_time,
                        local_delta,
                        str(adjustment_id),
                        str(int(item_cursor.lastrowid)),
                        movement_note,
                    ),
                )
            record(
                db,
                "STOCK_ADJUST",
                "STOCK",
                adjustment_id,
                code=adjustment_code,
                count=len(items_resolved),
                reason=reason,
            )
    finally:
        suppress_outbox.reset(token)


def _apply_android_transfer_event(event: dict[str, Any]) -> None:
    """Apply a remote ANDROID_TRANSFER_CREATE event into local SQLite idempotently."""
    from .audit import record
    from .fund_transactions import next_reference_code

    body = event.get("payload") or {}
    raw_doc = body.get("payload")
    if not isinstance(raw_doc, dict):
        return
    sync_id = str(raw_doc.get("client_sync_id") or body.get("client_sync_id") or event.get("client_sync_id") or "").strip()
    if not sync_id:
        return
    from_id = int(raw_doc["from_fund_account_id"])
    to_id = int(raw_doc["to_fund_account_id"])
    amount = int(raw_doc["amount"])
    if amount <= 0 or from_id == to_id:
        return
    tx_time = str(raw_doc.get("transaction_time") or vietnam_now())
    tx_day = str(body.get("business_day") or business_day(tx_time).isoformat())
    desc_raw = raw_doc.get("description")
    description = str(desc_raw).strip() if desc_raw is not None and str(desc_raw).strip() else "Chuyển tiền đi chợ từ Android"
    note_raw = raw_doc.get("note")
    note = str(note_raw).strip() or None if note_raw is not None else None
    group_id = str(body.get("group_id") or f"TRF-{uuid4().hex[:12].upper()}")
    digest = str(body.get("payload_hash") or "")
    out_uid = f"{sync_id}:out"
    in_uid = f"{sync_id}:in"

    token = suppress_outbox.set(True)
    try:
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute(
                "SELECT 1 FROM fund_transaction_requests WHERE client_sync_id = ? LIMIT 1",
                (sync_id,),
            ).fetchone():
                return
            if db.execute(
                "SELECT 1 FROM fund_transactions WHERE sync_uid IN (?, ?) LIMIT 1",
                (out_uid, in_uid),
            ).fetchone():
                return

            preferred_out = str(body.get("out_reference") or "").strip()
            preferred_in = str(body.get("in_reference") or "").strip()
            out_ref = preferred_out if (
                preferred_out
                and not db.execute("SELECT 1 FROM fund_transactions WHERE reference_code = ? LIMIT 1", (preferred_out,)).fetchone()
            ) else next_reference_code(db, "OUT", tx_time)
            in_ref = preferred_in if (
                preferred_in
                and not db.execute("SELECT 1 FROM fund_transactions WHERE reference_code = ? LIMIT 1", (preferred_in,)).fetchone()
            ) else next_reference_code(db, "IN", tx_time)

            out_cur = db.execute(
                """
                INSERT INTO fund_transactions (
                    fund_account_id, transaction_time, business_day, transaction_type,
                    category_id, direction, amount, reference_code, group_id,
                    description, note, sync_uid, row_version, created_at, is_void
                ) VALUES (?, ?, ?, 'TRANSFER', NULL, 'OUT', ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 0)
                """,
                (from_id, tx_time, tx_day, amount, out_ref, group_id, description, note, out_uid),
            )
            out_id = int(out_cur.lastrowid)
            in_cur = db.execute(
                """
                INSERT INTO fund_transactions (
                    fund_account_id, transaction_time, business_day, transaction_type,
                    category_id, direction, amount, reference_code, group_id,
                    description, note, sync_uid, row_version, created_at, is_void
                ) VALUES (?, ?, ?, 'TRANSFER', NULL, 'IN', ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 0)
                """,
                (to_id, tx_time, tx_day, amount, in_ref, group_id, description, note, in_uid),
            )
            in_id = int(in_cur.lastrowid)

            db.execute("UPDATE fund_accounts SET current_balance = current_balance - ? WHERE id = ?", (amount, from_id))
            db.execute("UPDATE fund_accounts SET current_balance = current_balance + ? WHERE id = ?", (amount, to_id))
            result_json = json.dumps({"created_ids": [out_id, in_id], "reference_codes": [out_ref, in_ref]})
            db.execute(
                "INSERT INTO fund_transaction_requests (client_sync_id, payload_hash, result_json) VALUES (?, ?, ?)",
                (sync_id, digest, result_json),
            )
            record(
                db,
                "VOUCHER_CREATE",
                "VOUCHER",
                out_id,
                code=f"{out_ref}, {in_ref}",
                ids=[out_id, in_id],
                kind="TRANSFER",
                direction="OUT",
                amount=amount,
            )
    finally:
        suppress_outbox.reset(token)


def _apply_manager_menu_update_event(event: dict[str, Any]) -> None:
    """Apply a remote MANAGER_MENU_UPDATE event into local SQLite without echo loop."""
    body = event.get("payload") or {}
    if not isinstance(body, dict):
        return
    sync_uid = str(body.get("sync_uid") or event.get("entity_uid") or "").strip()
    menu_item_id = body.get("menu_item_id")
    incoming_version = int(body.get("row_version") or 1)

    token = suppress_outbox.set(True)
    try:
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = None
            if sync_uid:
                row = db.execute(
                    "SELECT id, name, base_price, is_active, note, row_version FROM menu_items WHERE sync_uid = ? LIMIT 1",
                    (sync_uid,),
                ).fetchone()
            if row is None and menu_item_id is not None:
                row = db.execute(
                    "SELECT id, name, base_price, is_active, note, row_version FROM menu_items WHERE id = ? LIMIT 1",
                    (int(menu_item_id),),
                ).fetchone()
            if row is None:
                return

            local_id = int(row["id"])
            local_version = int(row["row_version"] or 1)
            next_name = str(body["name"]).strip() if body.get("name") is not None else row["name"]
            next_price = int(body["base_price"]) if body.get("base_price") is not None else int(row["base_price"])
            next_active = int(bool(body["is_active"])) if body.get("is_active") is not None else int(row["is_active"])
            next_note = body["note"] if "note" in body else row["note"]
            if isinstance(next_note, str):
                next_note = next_note.strip() or None

            db.execute(
                """
                UPDATE menu_items
                SET name = ?, base_price = ?, is_active = ?, note = ?,
                    sync_uid = COALESCE(sync_uid, ?),
                    row_version = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (
                    next_name,
                    next_price,
                    next_active,
                    next_note,
                    sync_uid or f"legacy-menu_items-{local_id}",
                    max(local_version, incoming_version),
                    local_id,
                ),
            )

            options = body.get("options")
            if isinstance(options, list):
                for opt in options:
                    if not isinstance(opt, dict):
                        continue
                    extra_price = int(opt.get("extra_price", 0))
                    is_active = int(bool(opt.get("is_active", True)))
                    if opt.get("service_option_id") is not None:
                        db.execute(
                            """
                            UPDATE menu_item_options
                            SET extra_price = ?, is_active = ?
                            WHERE menu_item_id = ? AND service_option_id = ?
                            """,
                            (extra_price, is_active, local_id, int(opt["service_option_id"])),
                        )
                    elif opt.get("id") is not None:
                        db.execute(
                            """
                            UPDATE menu_item_options
                            SET extra_price = ?, is_active = ?
                            WHERE menu_item_id = ? AND id = ?
                            """,
                            (extra_price, is_active, local_id, int(opt["id"])),
                        )
    finally:
        suppress_outbox.reset(token)


class CloudSyncWorker:
    def __init__(self, transport: TransportFn | None = None) -> None:
        self._transport = transport or _default_transport
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._online: bool = False
        self._last_sync_at: str | None = None
        self._last_error: str | None = None
        self._open_conflicts: int = 0
        self._quota_mode: str = "NORMAL"
        self._last_activity_mono: float = time.monotonic()
        self._backoff = BACKOFF_MIN_SECONDS

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        try:
            with closing(connect()) as db:
                enabled, *_ = _config_from_db(db)
        except Exception:
            enabled = False
        if not enabled:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run_loop, name="oc11-cloud-sync", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=3.0)
        self._thread = None

    def notify(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            self._wake.set()

    def _next_poll_interval(self) -> float:
        if self._quota_mode == "PROTECT":
            return POLL_IDLE_OR_PROTECT_SECONDS
        if self._quota_mode == "CONSERVE":
            return POLL_CONSERVE_SECONDS
        if time.monotonic() - self._last_activity_mono >= IDLE_AFTER_SECONDS:
            return POLL_IDLE_OR_PROTECT_SECONDS
        return POLL_INTERVAL_SECONDS

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            try:
                result = self.sync_once()
                wait_for = self._next_poll_interval() if result.get("online", True) else self._backoff
            except Exception as exc:
                logger.exception("Cloud sync loop failed: %s", exc)
                wait_for = self._backoff
            self._wake.wait(timeout=wait_for)
            self._wake.clear()

    def _http_json(
        self,
        method: str,
        base_url: str,
        token: str,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout: float = 15.0,
    ) -> tuple[int, dict[str, Any]]:
        headers = {
            "User-Agent": SYNC_USER_AGENT,
            "Authorization": f"Bearer {token}",
            "X-OC11-Run": secrets.token_hex(8),
            "Accept": "application/json",
        }
        body: bytes | None = None
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        status_code, _, raw = self._transport(method, f"{base_url}{path}", headers, body, timeout)
        try:
            data = json.loads(raw.decode("utf-8")) if raw else {}
        except ValueError:
            data = {"detail": raw.decode("utf-8", errors="replace")[:300]}
        return status_code, data

    def sync_once(self) -> dict[str, Any]:
        if not self._lock.acquire(blocking=False):
            return self.status()
        try:
            with closing(connect()) as db:
                enabled, url, token, _ = _config_from_db(db)
            if not enabled:
                self._online = False
                return self.status()

            # 1. Push pending outbox rows in FIFO order (with OPEN order debounce)
            debounce_seconds = (
                OPEN_ORDER_DEBOUNCE_CONSERVE_SECONDS
                if self._quota_mode == "CONSERVE"
                else OPEN_ORDER_DEBOUNCE_NORMAL_SECONDS
            )
            now_vn = vietnam_now()
            pushed_any = False
            while True:
                with closing(connect()) as db:
                    all_rows = db.execute(
                        """
                        SELECT id, client_sync_id, op_type, entity_type, entity_uid,
                               payload_json, payload_hash, expected_version, occurred_at
                        FROM sync_outbox
                        WHERE status = 'PENDING'
                        ORDER BY id ASC
                        LIMIT ?
                        """,
                        (PUSH_BATCH_SIZE * 2,),
                    ).fetchall()
                if not all_rows:
                    break

                # Debounce in-progress OPEN sales orders; PAID/VOID & other ops push immediately
                rows = []
                for r in all_rows:
                    if len(rows) >= PUSH_BATCH_SIZE:
                        break
                    if r["op_type"] == "SALE_ORDER_SYNC":
                        try:
                            p_obj = json.loads(r["payload_json"])
                            if str(p_obj.get("status", "")).upper() == "OPEN":
                                occ = str(r["occurred_at"] or "")[:19]
                                if occ:
                                    from datetime import datetime
                                    age_s = (
                                        datetime.fromisoformat(now_vn[:19])
                                        - datetime.fromisoformat(occ)
                                    ).total_seconds()
                                    if 0 <= age_s < debounce_seconds:
                                        continue
                        except Exception:
                            pass
                    rows.append(r)

                if not rows:
                    break
                pushed_any = True

                operations = [
                    {
                        "client_sync_id": r["client_sync_id"],
                        "op_type": r["op_type"],
                        "entity_type": r["entity_type"],
                        "entity_uid": r["entity_uid"],
                        "payload": json.loads(r["payload_json"]),
                        "payload_hash": r["payload_hash"],
                        "expected_version": r["expected_version"],
                        "occurred_at": r["occurred_at"],
                    }
                    for r in rows
                ]
                code, resp = self._http_json(
                    "POST", url, token, "/api/cloud-sync/push", {"operations": operations}
                )
                if code != 200:
                    msg = str(resp.get("detail") or f"HTTP {code}")
                    with closing(connect()) as db, db:
                        for r in rows:
                            db.execute(
                                "UPDATE sync_outbox SET retry_count = retry_count + 1, last_error = ? WHERE id = ?",
                                (msg[:300], r["id"]),
                            )
                    raise RuntimeError(msg)

                if resp.get("quota_mode") in ("NORMAL", "CONSERVE", "PROTECT"):
                    self._quota_mode = str(resp["quota_mode"])

                results_map = {
                    str(item.get("client_sync_id")): item for item in (resp.get("results") or [])
                }
                with closing(connect()) as db, db:
                    for r in rows:
                        res = results_map.get(r["client_sync_id"])
                        if not res:
                            continue
                        st = res.get("status")
                        if st in ("APPLIED", "DUPLICATE"):
                            db.execute(
                                "UPDATE sync_outbox SET status = 'SYNCED', server_seq = ?, last_error = NULL, synced_at = CURRENT_TIMESTAMP WHERE id = ?",
                                (res.get("server_seq"), r["id"]),
                            )
                        elif st == "DEFERRED_QUOTA":
                            # Keep PENDING without incrementing retry_count; will retry after quota resets
                            db.execute(
                                "UPDATE sync_outbox SET last_error = 'DEFERRED_QUOTA' WHERE id = ?",
                                (r["id"],),
                            )
                        elif st == "CONFLICT":
                            db.execute(
                                "UPDATE sync_outbox SET status = 'CONFLICT', last_error = ? WHERE id = ?",
                                (str(res.get("error") or res.get("code") or "CONFLICT")[:300], r["id"]),
                            )
                        else:
                            db.execute(
                                "UPDATE sync_outbox SET retry_count = retry_count + 1, last_error = ? WHERE id = ?",
                                (str(res.get("error") or "ERROR")[:300], r["id"]),
                            )
                if len(rows) < PUSH_BATCH_SIZE:
                    break

            # 2. Pull delta events from Cloud (e.g. Android purchases & stocktakes)
            with closing(connect()) as db:
                since_seq = int(_meta_get(db, "cloud_sync_last_seq", "0") or "0")

            code, pull = self._http_json(
                "GET", url, token, f"/api/cloud-sync/pull?since_seq={since_seq}&limit=100"
            )
            if code != 200:
                raise RuntimeError(str(pull.get("detail") or f"Pull HTTP {code}"))

            affected_items: list[int] = []
            max_seq = since_seq
            for event in pull.get("events") or []:
                ev_seq = int(event.get("server_seq") or 0)
                op_type = str(event.get("op_type") or "")
                try:
                    if op_type == "ANDROID_PURCHASE_CREATE":
                        affected_items.extend(_apply_android_purchase_event(event))
                    elif op_type == "ANDROID_STOCKTAKE_CREATE":
                        _apply_android_stocktake_event(event)
                    elif op_type == "ANDROID_TRANSFER_CREATE":
                        _apply_android_transfer_event(event)
                    elif op_type == "MANAGER_MENU_UPDATE":
                        _apply_manager_menu_update_event(event)
                except Exception as ev_exc:
                    logger.exception("Failed applying cloud event seq=%s op=%s: %s", ev_seq, op_type, ev_exc)
                    raise
                if ev_seq > max_seq:
                    max_seq = ev_seq

            latest_seq = max(max_seq, int(pull.get("latest_seq") or 0))
            open_conflicts = int(pull.get("open_conflicts") or 0)
            if pull.get("quota_mode") in ("NORMAL", "CONSERVE", "PROTECT"):
                self._quota_mode = str(pull["quota_mode"])
            if pushed_any or (pull.get("events") or []):
                self._last_activity_mono = time.monotonic()
            with closing(connect()) as db, db:
                _meta_set(db, "cloud_sync_last_seq", str(latest_seq))

            if affected_items:
                from .cost_recipes import refresh_cost_alerts_for_items
                from .menu import refresh_menu_cost_alerts_for_items

                unique_ids = list(dict.fromkeys(affected_items))
                refresh_cost_alerts_for_items(unique_ids)
                refresh_menu_cost_alerts_for_items(unique_ids)

            self._online = True
            self._open_conflicts = open_conflicts
            self._last_sync_at = vietnam_now()
            self._last_error = None
            self._backoff = BACKOFF_MIN_SECONDS
            return self.status()
        except Exception as exc:
            self._online = False
            self._last_error = str(exc)[:300]
            self._backoff = min(BACKOFF_MAX_SECONDS, self._backoff * 2)
            return self.status()
        finally:
            self._lock.release()

    def status(self) -> dict[str, Any]:
        with closing(connect()) as db:
            enabled, url, token, device_id = _config_from_db(db)
            pending = int(
                db.execute("SELECT COUNT(*) FROM sync_outbox WHERE status = 'PENDING'").fetchone()[0]
            )
            local_conflicts = int(
                db.execute("SELECT COUNT(*) FROM sync_outbox WHERE status = 'CONFLICT'").fetchone()[0]
            )
            last_seq = int(_meta_get(db, "cloud_sync_last_seq", "0") or "0")
            paused_reason = _meta_get(db, "cloud_sync_paused_reason", "")
        return {
            "enabled": enabled,
            "configured": bool(url and token),
            "online": self._online if enabled else False,
            "url": url,
            "device_id": device_id,
            "pending_outbox": pending,
            "conflict_count": max(self._open_conflicts, local_conflicts),
            "last_sync_at": self._last_sync_at,
            "last_seq": last_seq,
            "last_error": self._last_error,
            "quota_mode": self._quota_mode,
            "paused_reason": paused_reason or None,
        }


worker = CloudSyncWorker()


def notify_cloud_sync() -> None:
    worker.notify()


class CloudSyncConfigInput(BaseModel):
    enabled: bool = True
    url: str = Field(min_length=8, max_length=300)
    token: str | None = Field(default=None, max_length=200)
    device_id: str | None = Field(default=None, max_length=64)


class ResolveConflictInput(BaseModel):
    status: Literal["RESOLVED_KEEP_SERVER", "RESOLVED_KEEP_LOCAL", "RESOLVED_MANUAL"] = "RESOLVED_MANUAL"
    resolution_note: str | None = Field(default=None, max_length=500)


router = APIRouter(prefix="/api/cloud-sync", tags=["cloud-sync"])


@router.get("/status")
def get_cloud_sync_status() -> dict[str, Any]:
    return worker.status()


@router.put("/config", dependencies=[Depends(_local_only)])
def update_cloud_sync_config(payload: CloudSyncConfigInput) -> dict[str, Any]:
    url = payload.url.strip().rstrip("/")
    if not url.startswith("https://"):
        raise HTTPException(status_code=422, detail="Địa chỉ Cloud phải bắt đầu bằng https://")

    with closing(connect()) as db, db:
        token = (payload.token or "").strip() or _meta_get(db, "cloud_sync_token", "")
        if payload.enabled and not token:
            raise HTTPException(status_code=422, detail="Vui lòng nhập token thiết bị POS.")
        _meta_set(db, "cloud_sync_url", url)
        if payload.token and payload.token.strip():
            _meta_set(db, "cloud_sync_token", token)
        if payload.device_id is not None:
            _meta_set(db, "cloud_sync_device_id", payload.device_id.strip())
        _meta_set(db, "cloud_sync_enabled", "1" if payload.enabled else "0")
        if payload.enabled:
            _meta_set(db, "cloud_sync_paused_reason", "")

    if payload.enabled:
        worker.start()
        worker.notify()
        return worker.sync_once()
    worker.stop()
    return worker.status()


@router.post("/sync-now")
def trigger_cloud_sync_now() -> dict[str, Any]:
    return worker.sync_once()


@router.post("/reconcile")
def reconcile_with_cloud(day: str | None = None) -> dict[str, Any]:
    """Compare lightweight local checksums against Cloudflare D1."""
    biz_day = (day or vietnam_now()[:10])[:10]
    with closing(connect()) as db:
        enabled, url, token, _ = _config_from_db(db)
        if not enabled:
            return {"ok": False, "source": "disabled"}
        s_row = db.execute(
            "SELECT COUNT(*), COALESCE(SUM(total_amount), 0) FROM sales_orders WHERE status = 'PAID' AND business_day = ?",
            (biz_day,),
        ).fetchone()
        open_cnt = int(
            db.execute("SELECT COUNT(*) FROM sales_orders WHERE status = 'OPEN'").fetchone()[0]
        )
        debt_sum = int(
            db.execute(
                """
                SELECT COALESCE(SUM(total_amount + goods_rounding_amount - COALESCE(actual_paid_amount, 0)), 0)
                FROM purchase_receipts WHERE is_void = 0 AND payment_status = 'DEBT'
                """
            ).fetchone()[0]
        )
        funds = {
            str(r[0]): int(r[1])
            for r in db.execute("SELECT id, current_balance FROM fund_accounts ORDER BY id")
        }
        item_cnt = int(db.execute("SELECT COUNT(*) FROM items").fetchone()[0])

    body = {
        "business_day": biz_day,
        "sales_count": int(s_row[0] or 0),
        "sales_revenue": int(s_row[1] or 0),
        "open_orders": open_cnt,
        "purchase_debt_sum": debt_sum,
        "fund_balances": funds,
        "stock_item_count": item_cnt,
    }
    code, resp = worker._http_json("POST", url, token, "/api/cloud-sync/reconcile", body)
    if code != 200:
        raise HTTPException(status_code=code, detail=resp.get("detail") or f"Cloud HTTP {code}")
    return resp


@router.get("/conflicts")
def list_cloud_conflicts() -> dict[str, Any]:
    with closing(connect()) as db:
        enabled, url, token, _ = _config_from_db(db)
    if not enabled:
        return {"conflicts": [], "source": "disabled"}
    code, resp = worker._http_json("GET", url, token, "/api/cloud-sync/conflicts?status=OPEN")
    if code == 200:
        conflicts = resp.get("conflicts") or []
        with closing(connect()) as db, db:
            db.execute("DELETE FROM sync_conflicts_local WHERE status = 'OPEN'")
            for c in conflicts:
                db.execute(
                    """
                    INSERT OR REPLACE INTO sync_conflicts_local (
                        id, conflict_type, entity_type, entity_ref, device_id,
                        client_sync_id, local_payload_json, server_state_json,
                        status, resolution_note, created_at, resolved_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        int(c["id"]),
                        c["conflict_type"],
                        c["entity_type"],
                        c["entity_ref"],
                        c["device_id"],
                        c.get("client_sync_id"),
                        c.get("local_payload_json") or json.dumps(c.get("local_payload") or {}),
                        c.get("server_state_json") or json.dumps(c.get("server_state") or {}),
                        c["status"],
                        c.get("resolution_note"),
                        c.get("created_at"),
                        c.get("resolved_at"),
                    ),
                )
        return {"conflicts": conflicts, "source": "cloud"}

    with closing(connect()) as db:
        rows = db.execute("SELECT * FROM sync_conflicts_local WHERE status = 'OPEN' ORDER BY id DESC").fetchall()
    return {"conflicts": [dict(r) for r in rows], "source": "cache"}


@router.post("/conflicts/{conflict_id}/resolve")
def resolve_cloud_conflict(conflict_id: int, payload: ResolveConflictInput) -> dict[str, Any]:
    with closing(connect()) as db:
        enabled, url, token, _ = _config_from_db(db)
    if not enabled:
        raise HTTPException(status_code=409, detail="Cloud Sync chưa bật.")
    code, resp = worker._http_json(
        "POST",
        url,
        token,
        f"/api/cloud-sync/conflicts/{conflict_id}/resolve",
        payload.model_dump(),
    )
    if code != 200:
        raise HTTPException(status_code=code, detail=resp.get("detail") or "Không xử lý được xung đột.")
    with closing(connect()) as db, db:
        db.execute(
            "UPDATE sync_conflicts_local SET status = ?, resolution_note = ? WHERE id = ?",
            (payload.status, payload.resolution_note, conflict_id),
        )
    worker.notify()
    return resp


@router.post("/android/{action}", dependencies=[Depends(_local_only)])
def proxy_cloud_android_admin(action: str, request: Request, identifier: str = "") -> dict[str, Any]:
    if action not in {"status", "new", "approve", "cancel", "revoke"}:
        raise HTTPException(status_code=404)
    with closing(connect()) as db:
        enabled, url, token, _ = _config_from_db(db)
    if not enabled:
        raise HTTPException(status_code=503, detail="Chưa bật đồng bộ Cloud.")
    query = f"?identifier={identifier}" if identifier else ""
    code, resp = worker._http_json("POST", url, token, f"/api/admin/devices/{action}{query}", {})
    if code != 200:
        raise HTTPException(status_code=code, detail=resp.get("detail") or f"Cloud HTTP {code}")
    return resp

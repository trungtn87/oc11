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
from datetime import datetime
from typing import Any, Callable, Literal
from uuid import uuid4

try:
    import httpx
except ImportError:  # pragma: no cover - fallback when httpx is absent
    httpx = None  # type: ignore[assignment]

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
OPEN_ORDER_DEBOUNCE_NORMAL_SECONDS = 2.0
OPEN_ORDER_DEBOUNCE_CONSERVE_SECONDS = 8.0
IDLE_AFTER_SECONDS = 300.0
BACKOFF_MIN_SECONDS = 5.0
BACKOFF_MAX_SECONDS = 60.0
MAX_HARD_ERROR_RETRIES = 5
ROW_BACKOFF_SECONDS = (10.0, 30.0, 60.0, 180.0, 300.0)
PUSH_BATCH_SIZE = 25
PULL_LIMIT = 100
COALESCABLE_OP_TYPES = frozenset({"SALE_ORDER_SYNC", "CATALOG_SYNC"})

_HARD_ERROR_PATTERNS = (
    "FOREIGN KEY constraint failed",
    "SQLITE_CONSTRAINT",
    "HTTP 422",
    "thiếu order_code",
    "thiếu fund_account_id",
)

_http_client_lock = threading.Lock()
_http_client: Any = None


def _is_hard_error(res: dict[str, Any] | None, err_msg: str) -> bool:
    if res and res.get("hard_error"):
        return True
    lower_msg = err_msg.lower()
    return any(pattern.lower() in lower_msg for pattern in _HARD_ERROR_PATTERNS)


def _row_backoff_delay(retry_count: int) -> float:
    idx = max(0, min(len(ROW_BACKOFF_SECONDS) - 1, retry_count - 1))
    return ROW_BACKOFF_SECONDS[idx]


def _get_http_client() -> Any:
    global _http_client
    if httpx is None:
        return None
    if _http_client is None:
        with _http_client_lock:
            if _http_client is None:
                _http_client = httpx.Client(
                    timeout=15.0,
                    limits=httpx.Limits(
                        max_keepalive_connections=4,
                        max_connections=8,
                        keepalive_expiry=60.0,
                    ),
                    follow_redirects=False,
                )
    return _http_client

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
    # An old backup must not overwrite the Cloud's newer balances either.
    _meta_set(db, "cloud_fund_align_blocked", "1")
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


def _catalog_snapshot(
    db: sqlite3.Connection, table: str, row_id: int
) -> tuple[str, dict[str, Any], int] | None:
    """Return (entity_uid, payload, expected_version) for a catalog row as it is now."""
    row = db.execute(f'SELECT * FROM "{table}" WHERE id = ?', (row_id,)).fetchone()
    if row is None:
        return None
    table_cols = {
        str(col["name"]) for col in db.execute(f'PRAGMA table_info("{table}")').fetchall()
    }
    if "sync_uid" in table_cols:
        uid = _ensure_sync_uid(db, table, row_id)
    else:
        uid = f"{table}-{int(row_id)}"
    record = dict(row)
    row_version = int(record.pop("row_version", 1) or 1) if "row_version" in table_cols else 1
    record.pop("id", None)
    record.pop("sync_uid", None)
    record.pop("updated_at", None)
    if table == "fund_accounts":
        # Balances travel with the vouchers; a copy here would count queued sales twice.
        record.pop("current_balance", None)
    payload: dict[str, Any] = {"table": table, "local_id": int(row_id), "record": record}
    if table == "menu_item_options":
        # Lets the Cloud reject this row when a manager edited the dish on the web after this point.
        payload["known_seq"] = int(_meta_get(db, "cloud_sync_last_seq", "0") or "0")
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
    return uid, payload, max(1, row_version - 1)


def enqueue_catalog_row(db: sqlite3.Connection, table: str, row_id: int) -> str | None:
    if suppress_outbox.get() or not _is_enabled(db):
        return None
    snapshot = _catalog_snapshot(db, table, row_id)
    if snapshot is None:
        return None
    uid, payload, expected_version = snapshot
    return enqueue_outbox(
        db,
        op_type="CATALOG_SYNC",
        entity_type=table.upper(),
        entity_uid=uid,
        payload=payload,
        expected_version=expected_version,
    )


def enqueue_menu_option_delete(db: sqlite3.Connection, option_id: int) -> str | None:
    """Tell the Cloud that a cooking option was removed from a dish."""
    return enqueue_outbox(
        db,
        op_type="CATALOG_SYNC",
        entity_type="MENU_ITEM_OPTIONS",
        entity_uid=f"menu_item_options-{int(option_id)}",
        payload={"table": "menu_item_options", "local_id": int(option_id), "deleted": True},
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
    client = _get_http_client()
    if client is not None:
        resp = client.request(method, url, headers=headers, content=body, timeout=timeout)
        return resp.status_code, dict(resp.headers), resp.content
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


def _paid_here_separately(db: sqlite3.Connection, order_id: int, body: dict[str, Any]) -> bool:
    """True when this order has an active receipt made on this PC that the event does not know.

    Receipts pulled from POS Mini keep its sync_uid; the PC's own have none or a backfilled one.
    """
    receipts = db.execute(
        """
        SELECT sync_uid, reference_code FROM fund_transactions
        WHERE source_type = 'SALE' AND source_id = ? AND direction = 'IN' AND is_void = 0
          AND (sync_uid IS NULL OR sync_uid LIKE 'legacy-%' OR sync_uid LIKE 'fund_transactions-%')
        """,
        (str(order_id),),
    ).fetchall()
    if not receipts:
        return False
    incoming = [ft for ft in body.get("fund_transactions") or [] if isinstance(ft, dict)]
    known = {str(ft.get("sync_uid") or "") for ft in incoming}
    known |= {str(ft.get("reference_code") or "") for ft in incoming}
    known.add(str(body.get("payment_reference_code") or ""))
    known.discard("")
    return not any(r["sync_uid"] in known or r["reference_code"] in known for r in receipts)


def _apply_mobile_pos_order_event(event: dict[str, Any]) -> None:
    """Apply a remote MOBILE_POS_ORDER_UPSERT event into local SQLite without printing or echoing."""
    body = event.get("payload") or {}
    if not isinstance(body, dict):
        return
    order_code = str(body.get("order_code") or "").strip()
    sync_uid = str(body.get("sync_uid") or event.get("entity_uid") or "").strip()
    if not order_code and not sync_uid:
        return

    token = suppress_outbox.set(True)
    try:
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            so_cols = {
                row["name"]
                for row in db.execute("PRAGMA table_info(sales_orders)").fetchall()
            }
            existing = None
            if sync_uid and "sync_uid" in so_cols:
                existing = db.execute(
                    "SELECT id, status, version FROM sales_orders WHERE sync_uid = ? LIMIT 1",
                    (sync_uid,),
                ).fetchone()
            if existing is None and order_code:
                existing = db.execute(
                    "SELECT id, status, version FROM sales_orders WHERE order_code = ? LIMIT 1",
                    (order_code,),
                ).fetchone()

            incoming_version = int(body.get("version") or 0)
            if (
                existing is not None
                and incoming_version > 0
                and "version" in so_cols
                and int(existing["version"] or 0) > incoming_version
            ):
                return

            if existing is not None and _paid_here_separately(db, int(existing["id"]), body):
                # Both devices took this payment. Keep the PC order and its receipt together;
                # the Cloud raises VERSION_CONFLICT when the PC's own copy is pushed.
                logger.warning("Order %s was paid on both the PC and POS Mini; kept the PC payment.", order_code)
                return

            order_time = str(body.get("order_time") or vietnam_now())
            biz_day = str(body.get("business_day") or business_day(order_time).isoformat())
            order_status = str(body.get("status") or "OPEN").upper()
            if order_status not in ("OPEN", "PAID", "VOID"):
                order_status = "OPEN"
            settlement_status = str(
                body.get("settlement_status")
                or ("PAID" if order_status == "PAID" else "DEBT")
            ).upper()
            if settlement_status not in ("DEBT", "PAID"):
                settlement_status = "PAID" if order_status == "PAID" else "DEBT"
            order_type = str(body.get("order_type") or "TAKEAWAY").upper()
            if order_type not in ("DINE_IN", "TAKEAWAY"):
                order_type = "TAKEAWAY"
            resolved_code = order_code or f"MB-{sync_uid[:12]}"
            resolved_version = (
                incoming_version
                if incoming_version > 0
                else (int(existing["version"] or 0) if existing is not None else 1)
            )

            field_values: dict[str, Any] = {
                "order_code": resolved_code,
                "order_time": order_time,
                "business_day": biz_day,
                "status": order_status,
                "customer_id": body.get("customer_id"),
                "fund_account_id": body.get("fund_account_id"),
                "total_amount": int(body.get("total_amount") or 0),
                "discount_amount": int(body.get("discount_amount") or 0),
                "discount_reason": body.get("discount_reason"),
                "actual_received_amount": (
                    int(body["actual_received_amount"])
                    if body.get("actual_received_amount") is not None
                    else None
                ),
                "received_difference": (
                    int(body["received_difference"])
                    if body.get("received_difference") is not None
                    else 0
                ),
                "payment_reference_code": body.get("payment_reference_code"),
                "paid_at": body.get("paid_at"),
                "note": body.get("note"),
                "void_reason": body.get("void_reason"),
                "voided_at": body.get("voided_at"),
                "order_type": order_type,
                "table_id": body.get("table_id"),
                "guest_count": int(body.get("guest_count") or 0),
                "kitchen_sent_at": body.get("kitchen_sent_at"),
                "settlement_status": settlement_status,
                "stock_processed_at": body.get("stock_processed_at"),
                "version": resolved_version,
            }
            if sync_uid:
                field_values["sync_uid"] = sync_uid

            valid_cols = [col for col in field_values if col in so_cols]
            if existing is None:
                placeholders = ", ".join("?" for _ in valid_cols)
                col_sql = ", ".join(valid_cols)
                cursor = db.execute(
                    f"INSERT INTO sales_orders ({col_sql}) VALUES ({placeholders})",
                    tuple(field_values[col] for col in valid_cols),
                )
                order_id = int(cursor.lastrowid)
            else:
                order_id = int(existing["id"])
                assignments = []
                params: list[Any] = []
                for col in valid_cols:
                    if col == "sync_uid":
                        assignments.append("sync_uid = COALESCE(sync_uid, ?)")
                    else:
                        assignments.append(f"{col} = ?")
                    params.append(field_values[col])
                if "updated_at" in so_cols:
                    assignments.append("updated_at = CURRENT_TIMESTAMP")
                params.append(order_id)
                db.execute(
                    f"UPDATE sales_orders SET {', '.join(assignments)} WHERE id = ?",
                    tuple(params),
                )

            items = body.get("items")
            inserted_item_ids: list[int] = []
            if isinstance(items, list):
                db.execute("DELETE FROM sales_order_items WHERE sales_order_id = ?", (order_id,))
                soi_cols = {
                    row["name"]
                    for row in db.execute("PRAGMA table_info(sales_order_items)").fetchall()
                }
                for line in items:
                    if not isinstance(line, dict):
                        continue
                    item_values: dict[str, Any] = {
                        "sales_order_id": order_id,
                        "menu_item_id": (
                            int(line["menu_item_id"])
                            if line.get("menu_item_id") is not None
                            else None
                        ),
                        "menu_item_option_id": (
                            int(line["menu_item_option_id"])
                            if line.get("menu_item_option_id") is not None
                            else None
                        ),
                        "item_name_snapshot": str(line.get("item_name_snapshot") or ""),
                        "option_name_snapshot": line.get("option_name_snapshot"),
                        "unit_name_snapshot": str(line.get("unit_name_snapshot") or ""),
                        "quantity": float(line.get("quantity") or 1),
                        "unit_price": int(line.get("unit_price") or 0),
                        "line_total": int(line.get("line_total") or 0),
                        "unit_cost_snapshot": line.get("unit_cost_snapshot"),
                        "cost_total_snapshot": line.get("cost_total_snapshot"),
                        "note": line.get("note"),
                        "print_to_kitchen": 0,
                        "stock_skipped": int(bool(line.get("stock_skipped", 0))),
                    }
                    option_id = item_values["menu_item_option_id"]
                    if option_id is not None and not db.execute(
                        "SELECT 1 FROM menu_item_options WHERE id = ?", (option_id,)
                    ).fetchone():
                        # Removed on the PC meanwhile; the line keeps its name and price snapshot.
                        item_values["menu_item_option_id"] = None
                    line_cols = [col for col in item_values if col in soi_cols]
                    line_placeholders = ", ".join("?" for _ in line_cols)
                    item_cur = db.execute(
                        f"INSERT INTO sales_order_items ({', '.join(line_cols)}) VALUES ({line_placeholders})",
                        tuple(item_values[col] for col in line_cols),
                    )
                    inserted_item_ids.append(int(item_cur.lastrowid))

                surcharges = body.get("surcharges")
                if isinstance(surcharges, list) and surcharges and inserted_item_ids:
                    for s in surcharges:
                        if not isinstance(s, dict):
                            continue
                        try:
                            line_idx = int(s.get("item_line_index", -1))
                            s_amount = int(s.get("amount") or 0)
                        except (TypeError, ValueError):
                            continue
                        s_name = str(s.get("name") or "").strip()
                        if 0 <= line_idx < len(inserted_item_ids) and s_name and s_amount > 0:
                            db.execute(
                                """
                                INSERT INTO sales_order_item_surcharges (
                                    sales_order_item_id, name, amount
                                ) VALUES (?, ?, ?)
                                """,
                                (inserted_item_ids[line_idx], s_name, s_amount),
                            )

            fund_txs = body.get("fund_transactions")
            if isinstance(fund_txs, list) and fund_txs:
                ft_cols = {
                    row["name"]
                    for row in db.execute("PRAGMA table_info(fund_transactions)").fetchall()
                }
                for ft in fund_txs:
                    if not isinstance(ft, dict):
                        continue
                    if ft.get("fund_account_id") is None or ft.get("amount") is None:
                        continue
                    ft_uid = str(ft.get("sync_uid") or "").strip() or None
                    ft_ref = str(ft.get("reference_code") or "").strip() or None
                    ft_account_id = int(ft["fund_account_id"])
                    ft_direction = str(ft.get("direction") or "IN").upper()
                    ft_amount = int(ft["amount"])
                    if ft_amount <= 0 or ft_direction not in ("IN", "OUT"):
                        continue

                    existing_ft = None
                    if ft_uid and "sync_uid" in ft_cols:
                        existing_ft = db.execute(
                            "SELECT id FROM fund_transactions WHERE sync_uid = ? LIMIT 1",
                            (ft_uid,),
                        ).fetchone()
                    if existing_ft is None:
                        existing_ft = db.execute(
                            """
                            SELECT id FROM fund_transactions
                            WHERE source_type = 'SALE' AND source_id = ? AND direction = ? AND is_void = 0
                            LIMIT 1
                            """,
                            (str(order_id), ft_direction),
                        ).fetchone()
                    if existing_ft is not None:
                        continue

                    tx_time = str(ft.get("transaction_time") or order_time)
                    tx_day = str(ft.get("business_day") or biz_day)
                    is_void = int(bool(ft.get("is_void", 0)))
                    ft_values: dict[str, Any] = {
                        "fund_account_id": ft_account_id,
                        "transaction_time": tx_time,
                        "business_day": tx_day,
                        "transaction_type": str(ft.get("transaction_type") or "SALE"),
                        "category_id": ft.get("category_id"),
                        "direction": ft_direction,
                        "amount": ft_amount,
                        "source_type": "SALE",
                        "source_id": str(order_id),
                        "source_component": ft.get("source_component"),
                        "reference_code": ft_ref,
                        "description": ft.get("description") or f"Thu tiền đơn {resolved_code}",
                        "note": ft.get("note"),
                        "is_void": is_void,
                    }
                    if ft_uid:
                        ft_values["sync_uid"] = ft_uid
                    valid_ft_cols = [col for col in ft_values if col in ft_cols]
                    ft_placeholders = ", ".join("?" for _ in valid_ft_cols)
                    db.execute(
                        f"INSERT INTO fund_transactions ({', '.join(valid_ft_cols)}) VALUES ({ft_placeholders})",
                        tuple(ft_values[col] for col in valid_ft_cols),
                    )
                    if not is_void:
                        delta = ft_amount if ft_direction == "IN" else -ft_amount
                        db.execute(
                            "UPDATE fund_accounts SET current_balance = current_balance + ? WHERE id = ?",
                            (delta, ft_account_id),
                        )

            inv_deltas = body.get("inventory_deltas")
            if isinstance(inv_deltas, list) and inv_deltas:
                db.execute(
                    "DELETE FROM inventory_movements WHERE source_type IN ('SALE', 'SALE_VOID') AND source_id = ?",
                    (str(order_id),),
                )
                for m in inv_deltas:
                    if not isinstance(m, dict) or m.get("item_id") is None:
                        continue
                    src_type = str(m.get("source_type") or "SALE")
                    if src_type not in ("SALE", "SALE_VOID"):
                        src_type = "SALE"
                    db.execute(
                        """
                        INSERT INTO inventory_movements (
                            item_id, movement_time, quantity_delta, source_type,
                            source_id, source_line_id, note, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                        """,
                        (
                            int(m["item_id"]),
                            str(m.get("movement_time") or order_time),
                            float(m.get("quantity_delta") or 0),
                            src_type,
                            str(order_id),
                            m.get("source_line_id"),
                            m.get("note"),
                        ),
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
        self._next_wakeup_override: float | None = None
        self._row_retry_after: dict[int, float] = {}
        self._funds_dirty = True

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
            override = self._next_wakeup_override
            self._next_wakeup_override = None
            if override is not None:
                wait_for = min(wait_for, max(0.25, override))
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

            # 1. Push pending outbox rows (CATALOG_SYNC first, then FIFO) with OPEN order debounce
            debounce_seconds = (
                OPEN_ORDER_DEBOUNCE_CONSERVE_SECONDS
                if self._quota_mode == "CONSERVE"
                else OPEN_ORDER_DEBOUNCE_NORMAL_SECONDS
            )
            now_vn = vietnam_now()
            any_succeeded = False
            min_debounce_remaining: float | None = None
            while True:
                now_mono = time.monotonic()
                expired_ids = [rid for rid, until in self._row_retry_after.items() if until <= now_mono]
                for rid in expired_ids:
                    self._row_retry_after.pop(rid, None)
                backoff_ids = [rid for rid, until in self._row_retry_after.items() if until > now_mono]

                with closing(connect()) as db:
                    if backoff_ids:
                        placeholders = ",".join("?" for _ in backoff_ids)
                        all_rows = db.execute(
                            f"""
                            SELECT id, client_sync_id, op_type, entity_type, entity_uid,
                                   payload_json, payload_hash, expected_version, occurred_at, retry_count
                            FROM sync_outbox
                            WHERE status = 'PENDING' AND id NOT IN ({placeholders})
                            ORDER BY CASE WHEN op_type = 'CATALOG_SYNC' THEN 0 ELSE 1 END, id ASC
                            LIMIT ?
                            """,
                            (*backoff_ids, PUSH_BATCH_SIZE * 2),
                        ).fetchall()
                    else:
                        all_rows = db.execute(
                            """
                            SELECT id, client_sync_id, op_type, entity_type, entity_uid,
                                   payload_json, payload_hash, expected_version, occurred_at, retry_count
                            FROM sync_outbox
                            WHERE status = 'PENDING'
                            ORDER BY CASE WHEN op_type = 'CATALOG_SYNC' THEN 0 ELSE 1 END, id ASC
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
                                    age_s = (
                                        datetime.fromisoformat(now_vn[:19])
                                        - datetime.fromisoformat(occ)
                                    ).total_seconds()
                                    if 0 <= age_s < debounce_seconds:
                                        remaining = max(0.25, debounce_seconds - age_s)
                                        if min_debounce_remaining is None or remaining < min_debounce_remaining:
                                            min_debounce_remaining = remaining
                                        continue
                        except Exception:
                            pass
                    rows.append(r)

                if not rows:
                    break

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
                    err_msg = msg[:300]
                    hard = code == 422 or _is_hard_error(resp, err_msg)
                    with closing(connect()) as db, db:
                        for r in rows:
                            row_id = int(r["id"])
                            new_retry = int(r["retry_count"] or 0) + 1
                            if hard and new_retry >= MAX_HARD_ERROR_RETRIES:
                                db.execute(
                                    "UPDATE sync_outbox SET status = 'FAILED', retry_count = ?, last_error = ? WHERE id = ?",
                                    (new_retry, err_msg, row_id),
                                )
                                self._row_retry_after.pop(row_id, None)
                            else:
                                db.execute(
                                    "UPDATE sync_outbox SET retry_count = ?, last_error = ? WHERE id = ?",
                                    (new_retry, err_msg, row_id),
                                )
                                self._row_retry_after[row_id] = time.monotonic() + _row_backoff_delay(new_retry)
                    raise RuntimeError(msg)

                if resp.get("quota_mode") in ("NORMAL", "CONSERVE", "PROTECT"):
                    self._quota_mode = str(resp["quota_mode"])

                results_map = {
                    str(item.get("client_sync_id")): item for item in (resp.get("results") or [])
                }
                batch_succeeded = 0
                with closing(connect()) as db, db:
                    for r in rows:
                        res = results_map.get(r["client_sync_id"])
                        if not res:
                            continue
                        row_id = int(r["id"])
                        st = res.get("status")
                        if st in ("APPLIED", "DUPLICATE"):
                            db.execute(
                                "UPDATE sync_outbox SET status = 'SYNCED', server_seq = ?, last_error = NULL, synced_at = CURRENT_TIMESTAMP WHERE id = ?",
                                (res.get("server_seq"), row_id),
                            )
                            self._row_retry_after.pop(row_id, None)
                            batch_succeeded += 1
                            any_succeeded = True
                        elif st == "DEFERRED_QUOTA":
                            # Keep PENDING without incrementing retry_count; will retry after quota resets
                            db.execute(
                                "UPDATE sync_outbox SET last_error = 'DEFERRED_QUOTA' WHERE id = ?",
                                (row_id,),
                            )
                        elif st == "CONFLICT":
                            db.execute(
                                "UPDATE sync_outbox SET status = 'CONFLICT', last_error = ? WHERE id = ?",
                                (str(res.get("error") or res.get("code") or "CONFLICT")[:300], row_id),
                            )
                            self._row_retry_after.pop(row_id, None)
                        else:
                            err_msg = str(res.get("error") or "ERROR")[:300]
                            new_retry = int(r["retry_count"] or 0) + 1
                            if _is_hard_error(res, err_msg) and new_retry >= MAX_HARD_ERROR_RETRIES:
                                db.execute(
                                    "UPDATE sync_outbox SET status = 'FAILED', retry_count = ?, last_error = ? WHERE id = ?",
                                    (new_retry, err_msg, row_id),
                                )
                                self._row_retry_after.pop(row_id, None)
                            else:
                                db.execute(
                                    "UPDATE sync_outbox SET retry_count = ?, last_error = ? WHERE id = ?",
                                    (new_retry, err_msg, row_id),
                                )
                                self._row_retry_after[row_id] = time.monotonic() + _row_backoff_delay(new_retry)
                if batch_succeeded == 0 or len(rows) < PUSH_BATCH_SIZE:
                    break

            # 2. Pull delta events from Cloud (e.g. Android purchases & stocktakes)
            with closing(connect()) as db:
                since_seq = int(_meta_get(db, "cloud_sync_last_seq", "0") or "0")

            code, pull = self._http_json(
                "GET", url, token, f"/api/cloud-sync/pull?since_seq={since_seq}&limit={PULL_LIMIT}"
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
                    elif op_type == "MOBILE_POS_ORDER_UPSERT":
                        _apply_mobile_pos_order_event(event)
                except Exception as ev_exc:
                    logger.exception("Failed applying cloud event seq=%s op=%s: %s", ev_seq, op_type, ev_exc)
                    raise
                if ev_seq > max_seq:
                    max_seq = ev_seq

            latest_seq = max_seq
            if len(pull.get("events") or []) < PULL_LIMIT:
                # A full page may have more behind it; jumping to the end would skip those events.
                latest_seq = max(max_seq, int(pull.get("latest_seq") or 0))
            open_conflicts = int(pull.get("open_conflicts") or 0)
            if pull.get("quota_mode") in ("NORMAL", "CONSERVE", "PROTECT"):
                self._quota_mode = str(pull["quota_mode"])
            if any_succeeded or (pull.get("events") or []):
                self._last_activity_mono = time.monotonic()
            with closing(connect()) as db, db:
                _meta_set(db, "cloud_sync_last_seq", str(latest_seq))
            if any_succeeded or (pull.get("events") or []):
                self._funds_dirty = True
            if self._funds_dirty and self._align_fund_balances(url, token):
                self._funds_dirty = False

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
            self._next_wakeup_override = min_debounce_remaining
            return self.status()
        except Exception as exc:
            self._online = False
            self._last_error = str(exc)[:300]
            self._backoff = min(BACKOFF_MAX_SECONDS, self._backoff * 2)
            self._next_wakeup_override = None
            return self.status()
        finally:
            self._lock.release()

    def _align_fund_balances(self, url: str, token: str) -> bool:
        """Correct drifted Cloud fund balances, only once every money movement is on both sides."""
        with closing(connect()) as db, db:
            db.execute("BEGIN")
            if _meta_get(db, "cloud_fund_align_blocked") == "1" or db.execute(
                """
                SELECT 1 FROM sync_outbox
                WHERE status IN ('PENDING', 'FAILED')
                  AND op_type IN ('SALE_ORDER_SYNC', 'PURCHASE_RECEIPT_SYNC', 'FUND_TX_SYNC')
                LIMIT 1
                """
            ).fetchone():
                return False
            body = {
                "since_seq": int(_meta_get(db, "cloud_sync_last_seq", "0") or "0"),
                "fund_balances": {
                    str(r[0]): int(r[1])
                    for r in db.execute("SELECT id, current_balance FROM fund_accounts ORDER BY id")
                },
            }
        try:
            code, resp = self._http_json("POST", url, token, "/api/cloud-sync/align-funds", body)
        except Exception as exc:
            logger.warning("Could not align Cloud fund balances: %s", exc)
            return False
        # Any refusal (such as a Worker that is not updated yet) waits for the next money movement.
        return code != 200 or bool(resp.get("aligned"))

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


def _collect_positive_int(target: set[int], value: Any) -> None:
    if value is None or isinstance(value, bool):
        return
    try:
        num = int(value)
    except (TypeError, ValueError):
        return
    if num > 0:
        target.add(num)


def _refresh_catalog_outbox_row(db: sqlite3.Connection, row_id: int, payload: dict[str, Any]) -> None:
    """Resend the row as it is now, so a repair never restores an old price or name."""
    table = str(payload.get("table") or "")
    local_id = payload.get("local_id")
    if not table.replace("_", "").isalpha() or not isinstance(local_id, int):
        return
    snapshot = _catalog_snapshot(db, table, local_id)
    if snapshot is not None:
        fresh, expected_version = snapshot[1], snapshot[2]
    elif table == "menu_item_options":
        fresh, expected_version = {"table": table, "local_id": local_id, "deleted": True}, None
    else:
        return
    encoded = _canonical_json(fresh)
    db.execute(
        "UPDATE sync_outbox SET payload_json = ?, payload_hash = ?, expected_version = ? WHERE id = ?",
        (encoded, _sha256_hex(encoded), expected_version, row_id),
    )


@router.post("/repair-outbox", dependencies=[Depends(_local_only)])
def repair_cloud_sync_outbox() -> dict[str, Any]:
    """Re-enqueue missing prerequisite catalog rows and reset FAILED/FK-blocked outbox entries."""
    repaired_outbox_ids: list[int] = []
    enqueued_catalog: dict[str, list[int]] = {}
    with closing(connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        broken_rows = db.execute(
            """
            SELECT id, op_type, payload_json
            FROM sync_outbox
            WHERE status = 'FAILED'
               OR (
                   status = 'PENDING'
                   AND (
                       last_error LIKE '%FOREIGN KEY%'
                       OR last_error LIKE '%SQLITE_CONSTRAINT_FOREIGNKEY%'
                   )
               )
            ORDER BY id ASC
            """
        ).fetchall()

        needed: dict[str, set[int]] = {
            "fund_transaction_categories": set(),
            "customers": set(),
            "menu_items": set(),
            "service_options": set(),
            "menu_item_options": set(),
            "items": set(),
        }
        for row in broken_rows:
            row_id = int(row["id"])
            repaired_outbox_ids.append(row_id)
            try:
                payload = json.loads(row["payload_json"])
            except ValueError:
                payload = {}
            if not isinstance(payload, dict):
                continue
            if row["op_type"] == "CATALOG_SYNC" and not payload.get("deleted"):
                _refresh_catalog_outbox_row(db, row_id, payload)
                continue

            _collect_positive_int(needed["fund_transaction_categories"], payload.get("category_id"))
            _collect_positive_int(needed["customers"], payload.get("customer_id"))

            tx_obj = payload.get("transaction")
            if isinstance(tx_obj, dict):
                _collect_positive_int(needed["fund_transaction_categories"], tx_obj.get("category_id"))
                _collect_positive_int(needed["customers"], tx_obj.get("customer_id"))

            order_obj = payload.get("order")
            if isinstance(order_obj, dict):
                _collect_positive_int(needed["customers"], order_obj.get("customer_id"))

            for ft in payload.get("fund_transactions") or []:
                if isinstance(ft, dict):
                    _collect_positive_int(needed["fund_transaction_categories"], ft.get("category_id"))

            for line in payload.get("items") or []:
                if isinstance(line, dict):
                    _collect_positive_int(needed["menu_items"], line.get("menu_item_id"))
                    _collect_positive_int(needed["menu_item_options"], line.get("menu_item_option_id"))
                    _collect_positive_int(needed["items"], line.get("item_id"))

            for mv in payload.get("inventory_deltas") or []:
                if isinstance(mv, dict):
                    _collect_positive_int(needed["items"], mv.get("item_id"))

            for mv in payload.get("movements") or []:
                if isinstance(mv, dict):
                    _collect_positive_int(needed["items"], mv.get("item_id"))

        for opt_id in sorted(needed["menu_item_options"]):
            opt_row = db.execute(
                "SELECT menu_item_id, service_option_id FROM menu_item_options WHERE id = ?",
                (opt_id,),
            ).fetchone()
            if opt_row is not None:
                _collect_positive_int(needed["menu_items"], opt_row["menu_item_id"])
                _collect_positive_int(needed["service_options"], opt_row["service_option_id"])

        for table, ids in needed.items():
            queued_ids: list[int] = []
            for local_id in sorted(ids):
                sid = enqueue_catalog_row(db, table, local_id)
                if sid is not None:
                    queued_ids.append(local_id)
            if queued_ids:
                enqueued_catalog[table] = queued_ids

        for row_id in repaired_outbox_ids:
            db.execute(
                "UPDATE sync_outbox SET status = 'PENDING', retry_count = 0, last_error = NULL WHERE id = ?",
                (row_id,),
            )

    for row_id in repaired_outbox_ids:
        worker._row_retry_after.pop(row_id, None)
    if repaired_outbox_ids or enqueued_catalog:
        worker.notify()
    return {
        "repaired_outbox_ids": repaired_outbox_ids,
        "enqueued_catalog": enqueued_catalog,
    }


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

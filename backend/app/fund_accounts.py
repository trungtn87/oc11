import sqlite3
import unicodedata
from contextlib import contextmanager

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, Field

from .audit import record
from .backup import request_backup
from .bank_catalog import BANKS, bank_name_for_bin
from .cloud_sync import enqueue_catalog_row, notify_cloud_sync
from .database import connect

router = APIRouter(prefix="/api/fund-accounts", tags=["fund-accounts"])


class FundAccountInput(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    type: str
    bank_name: str | None = Field(default=None, max_length=100)
    # Explicit bank identifier; never infer it from an account nickname.
    bank_bin: str | None = Field(default=None, pattern=r"^[0-9]{6}$")
    account_number: str | None = Field(default=None, max_length=100)
    account_name: str | None = Field(default=None, max_length=150)
    note: str | None = Field(default=None, max_length=500)
    is_active: bool = True
    is_default: bool = False


class FundAccountOutput(FundAccountInput):
    id: int
    current_balance: int
    can_delete: bool


def clean_text(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = unicodedata.normalize("NFC", value.strip())
    return cleaned or None


def clean_name(value: str) -> str:
    return unicodedata.normalize("NFC", value.strip())


def normalize_type(value: str) -> str:
    normalized = value.strip().upper()
    if normalized not in {"CASH", "BANK"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Loại quỹ không hợp lệ.",
        )
    return normalized


@contextmanager
def account_write():
    try:
        with connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            yield connection
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "Tên hoặc quỹ/tài khoản mặc định đã tồn tại.") from exc


def ensure_name_unique(
    connection: sqlite3.Connection,
    name: str,
    exclude_id: int | None = None,
) -> None:
    rows = connection.execute("SELECT id, name FROM fund_accounts")
    requested = clean_name(name).casefold()
    for row in rows:
        if exclude_id is not None and row["id"] == exclude_id:
            continue
        if clean_name(row["name"]).casefold() == requested:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Tên quỹ/tài khoản đã tồn tại.",
            )


def has_transactions(connection: sqlite3.Connection, account_id: int) -> bool:
    row = connection.execute(
        """
        SELECT 1
        FROM fund_transactions
        WHERE fund_account_id = ?
        LIMIT 1
        """,
        (account_id,),
    ).fetchone()
    return row is not None


def row_to_output(row: sqlite3.Row, *, can_delete: bool) -> FundAccountOutput:
    return FundAccountOutput(
        id=row["id"],
        name=row["name"],
        type=row["type"],
        bank_name=row["bank_name"],
        bank_bin=row["bank_bin"],
        account_number=row["account_number"],
        account_name=row["account_name"],
        note=row["note"],
        is_active=bool(row["is_active"]),
        is_default=bool(row["is_default"]),
        current_balance=row["current_balance"],
        can_delete=can_delete,
    )


@router.get("/banks")
def list_payment_banks() -> list[dict[str, str]]:
    """Bundled bank catalogue, available without an Internet connection."""
    return list(BANKS)


@router.get("", response_model=list[FundAccountOutput])
def list_fund_accounts(
    type: str | None = Query(default=None),
) -> list[FundAccountOutput]:
    with connect() as connection:
        return read_fund_accounts(connection, type)


def read_fund_accounts(connection, type):
    params: tuple = ()
    where = ""
    if type:
        account_type = normalize_type(type)
        where = "WHERE type = ?"
        params = (account_type,)

    rows = connection.execute(
        f"""
        SELECT
            id,
            name,
            type,
            bank_name,
            bank_bin,
            account_number,
            account_name,
            note,
            is_active,
            is_default,
            current_balance
        FROM fund_accounts
        {where}
        ORDER BY is_default DESC, is_active DESC, name COLLATE NOCASE ASC, id ASC
        """,
        params,
    ).fetchall()

    return [
        row_to_output(
            row,
            can_delete=not has_transactions(connection, row["id"]),
        )
        for row in rows
    ]


@router.post(
    "",
    response_model=FundAccountOutput,
    status_code=status.HTTP_201_CREATED,
)
def create_fund_account(payload: FundAccountInput) -> FundAccountOutput:
    name = clean_name(payload.name)
    account_type = normalize_type(payload.type)
    bank_bin = payload.bank_bin if account_type == "BANK" else None
    bank_name = bank_name_for_bin(bank_bin) or clean_text(payload.bank_name)
    if not name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Tên quỹ/tài khoản không được để trống.",
        )

    if payload.is_default and not payload.is_active:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Quỹ/tài khoản mặc định phải ở trạng thái đang sử dụng.",
        )

    with account_write() as connection:
        ensure_name_unique(connection, name)

        existing_default = connection.execute(
            """
            SELECT id
            FROM fund_accounts
            WHERE type = ? AND is_default = 1
            LIMIT 1
            """,
            (account_type,),
        ).fetchone()
        make_default = bool(payload.is_default) or (
            payload.is_active and existing_default is None
        )

        if make_default:
            connection.execute(
                "UPDATE fund_accounts SET is_default = 0 WHERE type = ?",
                (account_type,),
            )

        cursor = connection.execute(
            """
            INSERT INTO fund_accounts (
                name,
                type,
                bank_name,
                bank_bin,
                account_number,
                account_name,
                current_balance,
                is_active,
                is_default,
                note
            )
            VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
            """,
            (
                name,
                account_type,
                bank_name,
                bank_bin,
                clean_text(payload.account_number),
                clean_text(payload.account_name),
                int(payload.is_active),
                int(make_default),
                clean_text(payload.note),
            ),
        )

        row = connection.execute(
            """
            SELECT
                id,
                name,
                type,
                bank_name,
                bank_bin,
                account_number,
                account_name,
                note,
                is_active,
                is_default,
                current_balance
            FROM fund_accounts
            WHERE id = ?
            """,
            (cursor.lastrowid,),
        ).fetchone()

        record(connection, "ACCOUNT_CREATE", "ACCOUNT", row["id"])
        enqueue_catalog_row(connection, "fund_accounts", int(row["id"]))
    notify_cloud_sync()
    request_backup(reason="fund-account-created")
    return row_to_output(row, can_delete=True)


@router.put("/{account_id}", response_model=FundAccountOutput)
def update_fund_account(
    account_id: int,
    payload: FundAccountInput,
) -> FundAccountOutput:
    name = clean_name(payload.name)
    account_type = normalize_type(payload.type)
    if not name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Tên quỹ/tài khoản không được để trống.",
        )

    if payload.is_default and not payload.is_active:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Quỹ/tài khoản mặc định phải ở trạng thái đang sử dụng.",
        )

    with account_write() as connection:
        existing = connection.execute(
            "SELECT id, type, is_default, bank_name, bank_bin FROM fund_accounts WHERE id = ?",
            (account_id,),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy quỹ/tài khoản.",
            )

        bank_bin = payload.bank_bin
        if "bank_bin" not in payload.model_fields_set:
            # Older clients do not know about BIN. Preserve it on ordinary
            # edits, but clear it if they change the bank to avoid stale routing.
            bank_bin = (existing["bank_bin"]
                        if clean_text(payload.bank_name) == existing["bank_name"]
                        else None)
        if account_type != "BANK":
            bank_bin = None
        bank_name = bank_name_for_bin(bank_bin) or clean_text(payload.bank_name)

        if has_transactions(connection, account_id) and existing["type"] != account_type:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Quỹ đã có giao dịch nên không thể đổi loại.",
            )

        ensure_name_unique(connection, name, exclude_id=account_id)

        type_changed = account_type != existing["type"]
        # A default belongs to its type, even if the client echoes is_default on edit.
        if existing["is_default"]:
            next_default = payload.is_active and not type_changed
        else:
            next_default = payload.is_default
        if next_default:
            connection.execute(
                """
                UPDATE fund_accounts
                SET is_default = 0
                WHERE type = ? AND id <> ?
                """,
                (account_type, account_id),
            )

        connection.execute(
            """
            UPDATE fund_accounts
            SET
                name = ?,
                type = ?,
                bank_name = ?,
                bank_bin = ?,
                account_number = ?,
                account_name = ?,
                is_active = ?,
                is_default = ?,
                note = ?
            WHERE id = ?
            """,
            (
                name,
                account_type,
                bank_name,
                bank_bin,
                clean_text(payload.account_number),
                clean_text(payload.account_name),
                int(payload.is_active),
                int(next_default),
                clean_text(payload.note),
                account_id,
            ),
        )

        if existing["is_default"] and not next_default:
            replacement = connection.execute(
                """
                SELECT id
                FROM fund_accounts
                WHERE type = ? AND is_active = 1 AND id <> ?
                ORDER BY id ASC
                LIMIT 1
                """,
                (existing["type"], account_id),
            ).fetchone()
            if replacement is not None:
                connection.execute(
                    "UPDATE fund_accounts SET is_default = 1 WHERE id = ?",
                    (replacement["id"],),
                )

        row = connection.execute(
            """
            SELECT
                id,
                name,
                type,
                bank_name,
                bank_bin,
                account_number,
                account_name,
                note,
                is_active,
                is_default,
                current_balance
            FROM fund_accounts
            WHERE id = ?
            """,
            (account_id,),
        ).fetchone()

        can_delete = not has_transactions(connection, account_id)

        record(connection, "ACCOUNT_EDIT", "ACCOUNT", account_id)
        enqueue_catalog_row(connection, "fund_accounts", int(account_id))
    notify_cloud_sync()
    request_backup(reason="fund-account-updated")
    return row_to_output(row, can_delete=can_delete)


@router.delete("/{account_id}")
def delete_fund_account(account_id: int) -> dict[str, bool]:
    with connect() as connection:
        existing = connection.execute(
            "SELECT id FROM fund_accounts WHERE id = ?",
            (account_id,),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy quỹ/tài khoản.",
            )

        if has_transactions(connection, account_id):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Quỹ/tài khoản đã có giao dịch nên không thể xóa.",
            )

        deleted = connection.execute(
            "SELECT type, is_default FROM fund_accounts WHERE id = ?",
            (account_id,),
        ).fetchone()

        connection.execute(
            "DELETE FROM fund_accounts WHERE id = ?",
            (account_id,),
        )

        if deleted is not None and bool(deleted["is_default"]):
            replacement = connection.execute(
                """
                SELECT id
                FROM fund_accounts
                WHERE type = ? AND is_active = 1
                ORDER BY id ASC
                LIMIT 1
                """,
                (deleted["type"],),
            ).fetchone()
            if replacement is not None:
                connection.execute(
                    "UPDATE fund_accounts SET is_default = 1 WHERE id = ?",
                    (replacement["id"],),
                )

        record(connection, "ACCOUNT_DELETE", "ACCOUNT", account_id)
        connection.commit()

    request_backup(reason="fund-account-deleted")
    return {"deleted": True}

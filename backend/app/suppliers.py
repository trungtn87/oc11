import sqlite3
import unicodedata

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field, field_validator

from .backup import request_backup
from .cloud_sync import enqueue_catalog_row, enqueue_outbox, notify_cloud_sync
from .database import connect

router = APIRouter(prefix="/api/suppliers", tags=["suppliers"])


class SupplierOutput(BaseModel):
    id: int
    can_delete: bool
    name: str
    phone: str | None = None
    address: str | None = None
    note: str | None = None
    bank_name: str | None = None
    bank_account_number: str | None = None
    bank_account_name: str | None = None
    payment_qr_image: str | None = None


class SupplierInput(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    phone: str | None = Field(default=None, max_length=50)
    address: str | None = Field(default=None, max_length=500)
    note: str | None = Field(default=None, max_length=1000)
    bank_name: str | None = Field(default=None, max_length=150)
    bank_account_number: str | None = Field(default=None, max_length=64)
    bank_account_name: str | None = Field(default=None, max_length=200)
    payment_qr_image: str | None = Field(default=None, max_length=2 * 1024 * 1024)

    @field_validator("payment_qr_image")
    @classmethod
    def validate_qr(cls, value: str | None) -> str | None:
        prefixes = ("data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,")
        if value and (not value.isascii() or not value.startswith(prefixes)):
            raise ValueError("Ảnh QR phải có định dạng PNG, JPEG hoặc WebP dạng base64.")
        return value


def clean_text(value: str | None) -> str | None:
    if value is None:
        return None

    cleaned = unicodedata.normalize("NFC", value.strip())
    return cleaned or None


def clean_name(value: str) -> str:
    return unicodedata.normalize("NFC", value.strip())


def _quoted_identifier(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


def linked_supplier_ids(connection: sqlite3.Connection, supplier_id: int | None = None) -> set[int]:
    tables = connection.execute(
        """
        SELECT t.name
        FROM sqlite_master AS t JOIN pragma_table_info(t.name) AS c
        WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'
          AND t.name <> 'suppliers' AND c.name = 'supplier_id'
        """
    )
    condition = "supplier_id IS NOT NULL" if supplier_id is None else "supplier_id = :id"
    queries = [
        f"SELECT DISTINCT supplier_id FROM {_quoted_identifier(row['name'])} WHERE {condition}"
        for row in tables
    ]
    if not queries:
        return set()
    return {row[0] for row in connection.execute(" UNION ALL ".join(queries), {"id": supplier_id})}


def row_to_output(
    row: sqlite3.Row,
    *,
    can_delete: bool,
) -> SupplierOutput:
    return SupplierOutput(
        id=row["id"],
        name=row["name"],
        phone=row["phone"],
        address=row["address"],
        note=row["note"],
        bank_name=row["bank_name"],
        bank_account_number=row["bank_account_number"],
        bank_account_name=row["bank_account_name"],
        payment_qr_image=row["payment_qr_image"],
        can_delete=can_delete,
    )


def cleaned_payload(payload: SupplierInput) -> tuple:
    return (
        clean_name(payload.name),
        clean_text(payload.phone),
        clean_text(payload.address),
        clean_text(payload.note),
        clean_text(payload.bank_name),
        clean_text(payload.bank_account_number),
        clean_text(payload.bank_account_name),
        payload.payment_qr_image,
    )


@router.get("", response_model=list[SupplierOutput])
def list_suppliers() -> list[SupplierOutput]:
    with connect() as connection:
        connection.execute("BEGIN")
        return read_suppliers(connection)


def read_suppliers(connection):
    rows = connection.execute(
        """
        SELECT
            id,
            name,
            phone,
            address,
            note,
            bank_name,
            bank_account_number,
            bank_account_name,
            payment_qr_image
        FROM suppliers
        ORDER BY name COLLATE NOCASE ASC, id ASC
        """
    ).fetchall()

    linked = linked_supplier_ids(connection)
    return [
        row_to_output(
            row,
            can_delete=row["id"] not in linked,
        )
        for row in rows
    ]


@router.post(
    "",
    response_model=SupplierOutput,
    status_code=status.HTTP_201_CREATED,
)
def create_supplier(payload: SupplierInput) -> SupplierOutput:
    values = cleaned_payload(payload)

    if not values[0]:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Tên nhà cung cấp không được để trống.",
        )

    with connect() as connection:
        cursor = connection.execute(
            """
            INSERT INTO suppliers (
                name,
                phone,
                address,
                note,
                bank_name,
                bank_account_number,
                bank_account_name,
                payment_qr_image
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            values,
        )
        connection.commit()

        row = connection.execute(
            """
            SELECT
                id,
                name,
                phone,
                address,
                note,
                bank_name,
                bank_account_number,
                bank_account_name,
                payment_qr_image
            FROM suppliers
            WHERE id = ?
            """,
            (cursor.lastrowid,),
        ).fetchone()
        enqueue_catalog_row(connection, "suppliers", int(cursor.lastrowid))

    notify_cloud_sync()
    request_backup(reason="supplier-created")
    return row_to_output(row, can_delete=True)


@router.put("/{supplier_id}", response_model=SupplierOutput)
def update_supplier(
    supplier_id: int,
    payload: SupplierInput,
) -> SupplierOutput:
    values = cleaned_payload(payload)

    if not values[0]:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Tên nhà cung cấp không được để trống.",
        )

    with connect() as connection:
        existing = connection.execute(
            "SELECT id FROM suppliers WHERE id = ?",
            (supplier_id,),
        ).fetchone()

        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy nhà cung cấp.",
            )

        connection.execute(
            """
            UPDATE suppliers
            SET
                name = ?,
                phone = ?,
                address = ?,
                note = ?,
                bank_name = ?,
                bank_account_number = ?,
                bank_account_name = ?,
                payment_qr_image = ?
            WHERE id = ?
            """,
            (*values, supplier_id),
        )
        connection.commit()

        row = connection.execute(
            """
            SELECT
                id,
                name,
                phone,
                address,
                note,
                bank_name,
                bank_account_number,
                bank_account_name,
                payment_qr_image
            FROM suppliers
            WHERE id = ?
            """,
            (supplier_id,),
        ).fetchone()

        enqueue_catalog_row(connection, "suppliers", supplier_id)
        can_delete = not linked_supplier_ids(connection, supplier_id)

    notify_cloud_sync()
    request_backup(reason="supplier-updated")
    return row_to_output(row, can_delete=can_delete)


@router.delete("/{supplier_id}")
def delete_supplier(supplier_id: int) -> dict[str, bool]:
    with connect() as connection:
        existing = connection.execute(
            "SELECT id FROM suppliers WHERE id = ?",
            (supplier_id,),
        ).fetchone()

        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy nhà cung cấp.",
            )

        if linked_supplier_ids(connection, supplier_id):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "Nhà cung cấp đã có dữ liệu nghiệp vụ liên kết "
                    "nên không thể xóa."
                ),
            )

        connection.execute(
            "DELETE FROM suppliers WHERE id = ?",
            (supplier_id,),
        )
        enqueue_outbox(
            connection,
            op_type="CATALOG_SYNC",
            entity_type="SUPPLIERS",
            entity_uid=f"legacy-suppliers-{supplier_id}",
            payload={"table": "suppliers", "deleted": True, "id": supplier_id},
        )
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="supplier-deleted")
    return {"deleted": True}

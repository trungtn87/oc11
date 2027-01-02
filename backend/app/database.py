import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from uuid import uuid4


# Increment when adding a migration that needs a pre-upgrade snapshot.
SCHEMA_VERSION = 22


def get_db_path() -> Path:
    configured = os.getenv("OC11_DB_PATH")
    if configured:
        return Path(configured)

    if getattr(sys, "frozen", False):
        portable_root = Path(
            os.getenv("OC11_PORTABLE_ROOT", str(Path(sys.executable).resolve().parent))
        )
        return portable_root / "data" / "oc11.db"

    return Path(__file__).resolve().parents[1] / "data" / "oc11.db"


def connect() -> sqlite3.Connection:
    db_path = get_db_path()
    db_path.parent.mkdir(parents=True, exist_ok=True)

    connection = sqlite3.connect(db_path, timeout=10.0, check_same_thread=False)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout = 10000")
    connection.execute("PRAGMA journal_mode = WAL")
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def migrate_legacy_items(connection: sqlite3.Connection) -> None:
    table = connection.execute(
        """
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name = 'items'
        """
    ).fetchone()

    if table is None:
        return

    columns = {
        row["name"]
        for row in connection.execute("PRAGMA table_info(items)").fetchall()
    }

    if "default_unit_id" in columns and "smallest_unit_id" in columns:
        return

    if "unit_id" not in columns:
        return

    # SQLite ignores changes to foreign_keys inside a transaction. Finish
    # initialization writes first, then rebuild the table as one transaction.
    connection.commit()
    connection.execute("PRAGMA foreign_keys = OFF")
    try:
        with connection:
            connection.execute("BEGIN")
            _rebuild_legacy_items(connection)
    finally:
        connection.execute("PRAGMA foreign_keys = ON")


def _rebuild_legacy_items(connection: sqlite3.Connection) -> None:
    connection.execute(
        """
        CREATE TABLE items_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            item_group_id INTEGER NOT NULL,
            default_unit_id INTEGER NOT NULL,
            smallest_unit_id INTEGER NOT NULL,
            note TEXT,
            is_active INTEGER NOT NULL DEFAULT 1
                CHECK (is_active IN (0, 1)),
            FOREIGN KEY (item_group_id) REFERENCES item_groups(id),
            FOREIGN KEY (default_unit_id) REFERENCES units(id),
            FOREIGN KEY (smallest_unit_id) REFERENCES units(id)
        )
        """
    )
    connection.execute(
        """
        INSERT INTO items_v2 (
            id,
            name,
            item_group_id,
            default_unit_id,
            smallest_unit_id,
            note,
            is_active
        )
        SELECT
            id,
            name,
            item_group_id,
            unit_id,
            unit_id,
            note,
            is_active
        FROM items
        """
    )
    connection.execute("DROP TABLE items")
    connection.execute("ALTER TABLE items_v2 RENAME TO items")


def init_employee_management(connection: sqlite3.Connection) -> None:
    employee_columns = {
        row["name"] for row in connection.execute("PRAGMA table_info(employees)")
    }
    for column in ("start_date", "last_work_date"):
        if column not in employee_columns:
            connection.execute(f"ALTER TABLE employees ADD COLUMN {column} TEXT")

    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS employee_salaries (
            employee_id TEXT NOT NULL REFERENCES employees(id),
            effective_month TEXT NOT NULL,
            monthly_salary INTEGER NOT NULL CHECK (monthly_salary >= 0),
            PRIMARY KEY (employee_id, effective_month)
        )
        """
    )
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS employee_attendance (
            employee_id TEXT NOT NULL REFERENCES employees(id),
            work_date TEXT NOT NULL,
            clock_in TEXT,
            clock_out TEXT,
            shift_start TEXT NOT NULL,
            paid_minutes INTEGER CHECK (paid_minutes BETWEEN 0 AND 480),
            state TEXT NOT NULL CHECK (state IN ('PRESENT', 'ABSENT', 'UNRECORDED')),
            source TEXT NOT NULL CHECK (source IN ('POS', 'WEB')),
            revision INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (employee_id, work_date)
        )
        """
    )
    connection.execute(
        "CREATE INDEX IF NOT EXISTS idx_employee_attendance_date "
        "ON employee_attendance (work_date)"
    )
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS employee_attendance_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            shift_start TEXT NOT NULL
        )
        """
    )


def migrate_business_days(connection: sqlite3.Connection) -> None:
    # Historical reports used SQLite date(), including its offset handling.
    # Only backfill missing assignments, never reclassify a saved day.
    upgrading = connection.execute("PRAGMA user_version").fetchone()[0] < 5
    for table, stamp, name, predicate in (
        ("sales_orders", "order_time", "sales", "status = 'PAID'"),
        ("purchase_receipts", "receipt_time", "receipts", "is_void = 0"),
        ("fund_transactions", "transaction_time", "cash", "is_void = 0 AND transaction_type = 'NORMAL'"),
    ):
        index = f"idx_dashboard_{name}_day"
        columns = {r["name"] for r in connection.execute(f"PRAGMA table_info({table})")}
        if "business_day" not in columns:
            connection.execute(f"ALTER TABLE {table} ADD COLUMN business_day TEXT")
        if upgrading or "business_day" not in columns:
            connection.execute(f"UPDATE {table} SET business_day=date({stamp}) WHERE business_day IS NULL")
            connection.execute(f"DROP INDEX IF EXISTS {index}")
        connection.execute(f"CREATE INDEX IF NOT EXISTS {index} ON {table}(business_day) WHERE {predicate}")
        # Legacy SQL importers omit the new column. Application writes always
        # provide an explicit day, so the fallback never uses today's cutoff.
        connection.execute(f"""
            CREATE TRIGGER IF NOT EXISTS {table}_legacy_day AFTER INSERT ON {table}
            WHEN NEW.business_day IS NULL
            BEGIN
                UPDATE {table} SET business_day=date(NEW.{stamp}) WHERE id=NEW.id;
            END
        """)


def init_db() -> None:
    with closing(connect()) as connection, connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS employees (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                phone TEXT,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                note TEXT
            )
            """
        )
        init_employee_management(connection)
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS fund_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                type TEXT NOT NULL
                    CHECK (type IN ('CASH', 'BANK')),
                bank_name TEXT,
                bank_bin TEXT,
                account_number TEXT,
                account_name TEXT,
                current_balance INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                note TEXT
            )
            """
        )
        fund_columns = {
            row["name"]
            for row in connection.execute("PRAGMA table_info(fund_accounts)").fetchall()
        }
        for column_name in ("bank_name", "bank_bin", "account_number", "account_name"):
            if column_name not in fund_columns:
                connection.execute(
                    f"ALTER TABLE fund_accounts ADD COLUMN {column_name} TEXT"
                )

        fund_columns = {
            row["name"]
            for row in connection.execute("PRAGMA table_info(fund_accounts)").fetchall()
        }
        if "is_default" not in fund_columns:
            connection.execute(
                """
                ALTER TABLE fund_accounts
                ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0
                    CHECK (is_default IN (0, 1))
                """
            )

        for account_type in ("CASH", "BANK"):
            has_default = connection.execute(
                """
                SELECT 1
                FROM fund_accounts
                WHERE type = ? AND is_default = 1
                LIMIT 1
                """,
                (account_type,),
            ).fetchone()
            if has_default is None:
                first_active = connection.execute(
                    """
                    SELECT id
                    FROM fund_accounts
                    WHERE type = ? AND is_active = 1
                    ORDER BY id ASC
                    LIMIT 1
                    """,
                    (account_type,),
                ).fetchone()
                if first_active is not None:
                    connection.execute(
                        "UPDATE fund_accounts SET is_default = 1 WHERE id = ?",
                        (first_active["id"],),
                    )

        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_fund_accounts_default_type
            ON fund_accounts (type)
            WHERE is_default = 1
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS fund_transaction_categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL COLLATE NOCASE,
                direction TEXT NOT NULL
                    CHECK (direction IN ('IN', 'OUT')),
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (name, direction)
            )
            """
        )
        connection.execute(
            """
            INSERT OR IGNORE INTO fund_transaction_categories (
                name, direction, is_active, sort_order
            )
            VALUES ('Thanh toán nhà cung cấp', 'OUT', 1, 0)
            """
        )
        connection.execute(
            """
            INSERT OR IGNORE INTO fund_transaction_categories (
                name, direction, is_active, sort_order
            )
            VALUES ('Bán hàng', 'IN', 1, 0)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS fund_transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                fund_account_id INTEGER NOT NULL,
                transaction_time TEXT NOT NULL,
                transaction_type TEXT NOT NULL,
                direction TEXT NOT NULL
                    CHECK (direction IN ('IN', 'OUT')),
                amount INTEGER NOT NULL
                    CHECK (amount > 0),
                source_type TEXT,
                source_id TEXT,
                reference_code TEXT,
                group_id TEXT,
                counterparty_name TEXT,
                description TEXT,
                note TEXT,
                employee_id TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                is_void INTEGER NOT NULL DEFAULT 0
                    CHECK (is_void IN (0, 1)),
                FOREIGN KEY (fund_account_id) REFERENCES fund_accounts(id),
                FOREIGN KEY (employee_id) REFERENCES employees(id)
            )
            """
        )

        fund_transaction_columns = {
            row["name"]
            for row in connection.execute(
                "PRAGMA table_info(fund_transactions)"
            ).fetchall()
        }
        if "category_id" not in fund_transaction_columns:
            connection.execute(
                """
                ALTER TABLE fund_transactions
                ADD COLUMN category_id INTEGER
                REFERENCES fund_transaction_categories(id)
                """
            )
        if "employee_id" not in fund_transaction_columns:
            connection.execute("ALTER TABLE fund_transactions ADD COLUMN employee_id TEXT")
        if "source_component" not in fund_transaction_columns:
            connection.execute(
                """
                ALTER TABLE fund_transactions
                ADD COLUMN source_component TEXT
                """
            )

        # One create request can post multiple vouchers (transfers, split freight).
        connection.execute("""
            CREATE TABLE IF NOT EXISTS fund_transaction_requests (
                client_sync_id TEXT PRIMARY KEY NOT NULL,
                payload_hash TEXT NOT NULL,
                result_json TEXT NOT NULL
            ) WITHOUT ROWID
        """)

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS item_groups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                note TEXT,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1))
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS suppliers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                phone TEXT,
                address TEXT,
                note TEXT,
                bank_name TEXT,
                bank_account_number TEXT,
                bank_account_name TEXT,
                payment_qr_image TEXT
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS units (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1))
            )
            """
        )

        migrate_legacy_items(connection)

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                item_group_id INTEGER NOT NULL,
                default_unit_id INTEGER NOT NULL,
                smallest_unit_id INTEGER NOT NULL,
                note TEXT,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                FOREIGN KEY (item_group_id) REFERENCES item_groups(id),
                FOREIGN KEY (default_unit_id) REFERENCES units(id),
                FOREIGN KEY (smallest_unit_id) REFERENCES units(id)
            )
            """
        )
        # Add inventory tracking independently of sales availability.
        item_columns = {
            row["name"]
            for row in connection.execute("PRAGMA table_info(items)").fetchall()
        }
        if "is_stock_tracked" not in item_columns:
            connection.execute(
                """
                ALTER TABLE items
                ADD COLUMN is_stock_tracked INTEGER NOT NULL DEFAULT 1
                    CHECK (is_stock_tracked IN (0, 1))
                """
            )

        # Existing items are opted out until a minimum is configured.
        if "min_stock_quantity" not in item_columns:
            connection.execute("""
                ALTER TABLE items ADD COLUMN min_stock_quantity REAL
                CHECK (min_stock_quantity >= 0)
            """)
        if "target_stock_quantity" not in item_columns:
            connection.execute("""
                ALTER TABLE items ADD COLUMN target_stock_quantity REAL
                CHECK (target_stock_quantity >= 0 AND target_stock_quantity >= min_stock_quantity)
            """)

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS item_unit_conversions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                item_id INTEGER NOT NULL,
                unit_id INTEGER NOT NULL,
                quantity_in_smallest_unit REAL NOT NULL
                    CHECK (quantity_in_smallest_unit > 0),
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE,
                FOREIGN KEY (unit_id) REFERENCES units(id),
                UNIQUE (item_id, unit_id)
            )
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS service_options (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                note TEXT,
                display_order INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1))
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_service_options_name_nocase
            ON service_options (name COLLATE NOCASE)
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS recipes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                service_option_id INTEGER NOT NULL UNIQUE,
                output_quantity REAL NOT NULL CHECK (output_quantity > 0),
                output_unit_id INTEGER NOT NULL,
                waste_percent REAL NOT NULL DEFAULT 5
                    CHECK (waste_percent >= 0 AND waste_percent <= 100),
                alert_threshold_percent REAL NOT NULL DEFAULT 5
                    CHECK (
                        alert_threshold_percent > 0
                        AND alert_threshold_percent <= 100
                    ),
                reference_unit_cost REAL,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                FOREIGN KEY (service_option_id)
                    REFERENCES service_options(id) ON DELETE CASCADE,
                FOREIGN KEY (output_unit_id) REFERENCES units(id)
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS recipe_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recipe_id INTEGER NOT NULL,
                item_id INTEGER NOT NULL,
                unit_id INTEGER NOT NULL,
                quantity REAL NOT NULL CHECK (quantity > 0),
                FOREIGN KEY (recipe_id)
                    REFERENCES recipes(id) ON DELETE CASCADE,
                FOREIGN KEY (item_id) REFERENCES items(id),
                FOREIGN KEY (unit_id) REFERENCES units(id),
                UNIQUE (recipe_id, item_id, unit_id)
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_recipe_items_item
            ON recipe_items (item_id, recipe_id)
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS cost_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recipe_id INTEGER NOT NULL,
                reference_unit_cost REAL NOT NULL,
                current_unit_cost REAL NOT NULL,
                change_percent REAL NOT NULL,
                status TEXT NOT NULL DEFAULT 'OPEN'
                    CHECK (status IN ('OPEN', 'RESOLVED')),
                detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                resolved_at TEXT,
                FOREIGN KEY (recipe_id)
                    REFERENCES recipes(id) ON DELETE CASCADE
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_cost_alerts_open_recipe
            ON cost_alerts (recipe_id)
            WHERE status = 'OPEN'
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS menu_groups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                display_order INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                note TEXT
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_menu_groups_name_nocase
            ON menu_groups (name COLLATE NOCASE)
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS menu_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                menu_group_id INTEGER NOT NULL,
                sale_unit_id INTEGER NOT NULL,
                base_price INTEGER NOT NULL DEFAULT 0
                    CHECK (base_price >= 0),
                alert_threshold_percent REAL NOT NULL DEFAULT 3
                    CHECK (
                        alert_threshold_percent > 0
                        AND alert_threshold_percent <= 100
                    ),
                reference_cost REAL,
                display_order INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                print_to_kitchen INTEGER NOT NULL DEFAULT 1
                    CHECK (print_to_kitchen IN (0, 1)),
                note TEXT,
                FOREIGN KEY (menu_group_id) REFERENCES menu_groups(id),
                FOREIGN KEY (sale_unit_id) REFERENCES units(id)
            )
            """
        )
        menu_item_columns = {
            row["name"]
            for row in connection.execute(
                "PRAGMA table_info(menu_items)"
            ).fetchall()
        }
        if "alert_threshold_percent" not in menu_item_columns:
            connection.execute(
                """
                ALTER TABLE menu_items
                ADD COLUMN alert_threshold_percent REAL NOT NULL DEFAULT 3
            """
            )
        if "reference_cost" not in menu_item_columns:
            connection.execute(
                "ALTER TABLE menu_items ADD COLUMN reference_cost REAL"
            )
        if "print_to_kitchen" not in menu_item_columns:
            connection.execute(
                "ALTER TABLE menu_items "
                "ADD COLUMN print_to_kitchen INTEGER NOT NULL DEFAULT 1 "
                "CHECK (print_to_kitchen IN (0, 1))"
            )

        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_menu_items_group_name_nocase
            ON menu_items (menu_group_id, name COLLATE NOCASE)
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS menu_item_ingredients (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                menu_item_id INTEGER NOT NULL,
                item_id INTEGER NOT NULL,
                unit_id INTEGER NOT NULL,
                quantity REAL NOT NULL CHECK (quantity > 0),
                FOREIGN KEY (menu_item_id)
                    REFERENCES menu_items(id) ON DELETE CASCADE,
                FOREIGN KEY (item_id) REFERENCES items(id),
                FOREIGN KEY (unit_id) REFERENCES units(id),
                UNIQUE (menu_item_id, item_id, unit_id)
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_menu_item_ingredients_item
            ON menu_item_ingredients (item_id, menu_item_id)
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS menu_item_options (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                menu_item_id INTEGER NOT NULL,
                service_option_id INTEGER NOT NULL,
                extra_price INTEGER NOT NULL DEFAULT 0
                    CHECK (extra_price >= 0),
                alert_threshold_percent REAL NOT NULL DEFAULT 5
                    CHECK (
                        alert_threshold_percent > 0
                        AND alert_threshold_percent <= 100
                    ),
                reference_cost REAL,
                display_order INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                FOREIGN KEY (menu_item_id)
                    REFERENCES menu_items(id) ON DELETE CASCADE,
                FOREIGN KEY (service_option_id)
                    REFERENCES service_options(id),
                UNIQUE (menu_item_id, service_option_id)
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS menu_item_components (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                menu_item_option_id INTEGER NOT NULL,
                component_type TEXT NOT NULL
                    CHECK (component_type IN ('ITEM', 'RECIPE')),
                item_id INTEGER,
                unit_id INTEGER,
                recipe_id INTEGER,
                quantity REAL NOT NULL CHECK (quantity > 0),
                FOREIGN KEY (menu_item_option_id)
                    REFERENCES menu_item_options(id) ON DELETE CASCADE,
                FOREIGN KEY (item_id) REFERENCES items(id),
                FOREIGN KEY (unit_id) REFERENCES units(id),
                FOREIGN KEY (recipe_id) REFERENCES recipes(id),
                CHECK (
                    (
                        component_type = 'ITEM'
                        AND item_id IS NOT NULL
                        AND unit_id IS NOT NULL
                        AND recipe_id IS NULL
                    )
                    OR
                    (
                        component_type = 'RECIPE'
                        AND item_id IS NULL
                        AND unit_id IS NULL
                        AND recipe_id IS NOT NULL
                    )
                )
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_menu_item_components_item
            ON menu_item_components (item_id, menu_item_option_id)
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_menu_item_components_recipe
            ON menu_item_components (recipe_id, menu_item_option_id)
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS menu_item_cost_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                menu_item_id INTEGER NOT NULL,
                reference_cost REAL NOT NULL,
                current_cost REAL NOT NULL,
                change_percent REAL NOT NULL,
                status TEXT NOT NULL DEFAULT 'OPEN'
                    CHECK (status IN ('OPEN', 'RESOLVED')),
                detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                resolved_at TEXT,
                FOREIGN KEY (menu_item_id)
                    REFERENCES menu_items(id) ON DELETE CASCADE
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_menu_item_cost_alerts_open_item
            ON menu_item_cost_alerts (menu_item_id)
            WHERE status = 'OPEN'
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS menu_cost_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                menu_item_option_id INTEGER NOT NULL,
                reference_cost REAL NOT NULL,
                current_cost REAL NOT NULL,
                change_percent REAL NOT NULL,
                status TEXT NOT NULL DEFAULT 'OPEN'
                    CHECK (status IN ('OPEN', 'RESOLVED')),
                detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                resolved_at TEXT,
                FOREIGN KEY (menu_item_option_id)
                    REFERENCES menu_item_options(id) ON DELETE CASCADE
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_menu_cost_alerts_open_option
            ON menu_cost_alerts (menu_item_option_id)
            WHERE status = 'OPEN'
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS customers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_code TEXT NOT NULL UNIQUE,
                customer_type TEXT NOT NULL DEFAULT 'PERSON'
                    CHECK (customer_type IN ('PERSON', 'ORGANIZATION')),
                name TEXT NOT NULL,
                tax_code TEXT,
                address TEXT,
                phone TEXT,
                email TEXT,
                contact_name TEXT,
                bank_account TEXT,
                bank_name TEXT,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                note TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT,
                CHECK (
                    tax_code IS NULL
                    OR TRIM(tax_code) = ''
                    OR (
                        address IS NOT NULL
                        AND TRIM(address) <> ''
                    )
                )
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_customers_tax_code
            ON customers (tax_code)
            WHERE tax_code IS NOT NULL
              AND TRIM(tax_code) <> ''
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_customers_name_phone
            ON customers (name, phone)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS restaurant_areas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL COLLATE NOCASE,
                display_order INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_restaurant_areas_name
            ON restaurant_areas (name COLLATE NOCASE)
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS restaurant_tables (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                area_id INTEGER NOT NULL,
                name TEXT NOT NULL COLLATE NOCASE,
                seats INTEGER NOT NULL DEFAULT 4 CHECK (seats >= 0),
                display_order INTEGER NOT NULL DEFAULT 0,
                pos_x REAL NOT NULL DEFAULT 0,
                pos_y REAL NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1)),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT,
                FOREIGN KEY (area_id) REFERENCES restaurant_areas(id)
            )
            """
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_restaurant_tables_area_name
            ON restaurant_tables (area_id, name COLLATE NOCASE)
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_restaurant_tables_area
            ON restaurant_tables (area_id, is_active, display_order, id)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sales_orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_code TEXT NOT NULL UNIQUE,
                order_time TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'OPEN'
                    CHECK (status IN ('OPEN', 'PAID', 'VOID')),
                order_type TEXT NOT NULL DEFAULT 'TAKEAWAY'
                    CHECK (order_type IN ('DINE_IN', 'TAKEAWAY')),
                table_id INTEGER,
                guest_count INTEGER NOT NULL DEFAULT 0
                    CHECK (guest_count >= 0),
                kitchen_sent_at TEXT,
                customer_id INTEGER,
                fund_account_id INTEGER,
                settlement_status TEXT NOT NULL DEFAULT 'DEBT'
                    CHECK (settlement_status IN ('DEBT', 'PAID')),
                total_amount INTEGER NOT NULL DEFAULT 0
                    CHECK (total_amount >= 0),
                discount_amount INTEGER NOT NULL DEFAULT 0
                    CHECK (discount_amount >= 0),
                discount_reason TEXT,
                actual_received_amount INTEGER
                    CHECK (
                        actual_received_amount IS NULL
                        OR actual_received_amount >= 0
                    ),
                payment_reference_code TEXT,
                paid_at TEXT,
                note TEXT,
                void_reason TEXT,
                voided_at TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT,
                FOREIGN KEY (customer_id) REFERENCES customers(id),
                FOREIGN KEY (fund_account_id) REFERENCES fund_accounts(id),
                FOREIGN KEY (table_id) REFERENCES restaurant_tables(id)
            )
            """
        )

        sales_order_columns = {
            row["name"]
            for row in connection.execute(
                "PRAGMA table_info(sales_orders)"
            ).fetchall()
        }
        if "stock_processed_at" not in sales_order_columns:
            connection.execute("ALTER TABLE sales_orders ADD COLUMN stock_processed_at TEXT")
        if "received_difference" not in sales_order_columns:
            connection.execute("ALTER TABLE sales_orders ADD COLUMN received_difference INTEGER")
        if "discount_amount" not in sales_order_columns:
            connection.execute(
                "ALTER TABLE sales_orders ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0 "
                "CHECK (discount_amount >= 0)"
            )
        if "discount_reason" not in sales_order_columns:
            connection.execute("ALTER TABLE sales_orders ADD COLUMN discount_reason TEXT")
        if "settlement_status" not in sales_order_columns:
            connection.execute(
                "ALTER TABLE sales_orders ADD COLUMN settlement_status TEXT NOT NULL DEFAULT 'DEBT' "
                "CHECK (settlement_status IN ('DEBT', 'PAID'))"
            )
            connection.execute(
                "UPDATE sales_orders SET settlement_status = 'PAID' WHERE status = 'PAID' "
                "AND fund_account_id IS NOT NULL"
            )
        if "customer_id" not in sales_order_columns:
            connection.execute(
                """
                ALTER TABLE sales_orders
                ADD COLUMN customer_id INTEGER
                    REFERENCES customers(id)
                """
            )
        if "order_type" not in sales_order_columns:
            connection.execute(
                """
                ALTER TABLE sales_orders
                ADD COLUMN order_type TEXT NOT NULL DEFAULT 'TAKEAWAY'
                    CHECK (order_type IN ('DINE_IN', 'TAKEAWAY'))
                """
            )
        if "table_id" not in sales_order_columns:
            connection.execute(
                """
                ALTER TABLE sales_orders
                ADD COLUMN table_id INTEGER
                    REFERENCES restaurant_tables(id)
                """
            )
        if "guest_count" not in sales_order_columns:
            connection.execute(
                """
                ALTER TABLE sales_orders
                ADD COLUMN guest_count INTEGER NOT NULL DEFAULT 0
                    CHECK (guest_count >= 0)
                """
            )
        if "kitchen_sent_at" not in sales_order_columns:
            connection.execute(
                "ALTER TABLE sales_orders ADD COLUMN kitchen_sent_at TEXT"
            )

        if "version" not in sales_order_columns:
            connection.execute(
                "ALTER TABLE sales_orders ADD COLUMN version INTEGER NOT NULL DEFAULT 0"
            )

        connection.execute("""
            CREATE TABLE IF NOT EXISTS sales_checkout_requests (
                client_sync_id TEXT PRIMARY KEY NOT NULL,
                payload_hash TEXT NOT NULL,
                order_id INTEGER NOT NULL UNIQUE REFERENCES sales_orders(id),
                order_version INTEGER NOT NULL
            ) WITHOUT ROWID
        """)

        # Keep the names as printed at the time of the move, even after a rename.
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sales_order_table_moves (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_id TEXT NOT NULL UNIQUE,
                order_id INTEGER NOT NULL REFERENCES sales_orders(id),
                order_code TEXT NOT NULL,
                order_version INTEGER NOT NULL,
                from_table_id INTEGER NOT NULL,
                from_table_name TEXT NOT NULL,
                from_area_name TEXT NOT NULL,
                to_table_id INTEGER NOT NULL,
                to_table_name TEXT NOT NULL,
                to_area_id INTEGER NOT NULL,
                to_area_name TEXT NOT NULL,
                moved_at TEXT NOT NULL,
                undo_of INTEGER UNIQUE REFERENCES sales_order_table_moves(id),
                CHECK (from_table_id <> to_table_id),
                UNIQUE (order_id, order_version)
            )
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sales_order_table_splits (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_id TEXT NOT NULL UNIQUE,
                source_order_id INTEGER NOT NULL REFERENCES sales_orders(id),
                source_order_code TEXT NOT NULL,
                source_order_version INTEGER NOT NULL,
                new_order_id INTEGER NOT NULL REFERENCES sales_orders(id),
                new_order_code TEXT NOT NULL,
                from_table_id INTEGER NOT NULL,
                from_table_name TEXT NOT NULL,
                from_area_name TEXT NOT NULL,
                to_table_id INTEGER NOT NULL,
                to_table_name TEXT NOT NULL,
                to_area_id INTEGER NOT NULL,
                to_area_name TEXT NOT NULL,
                split_items_json TEXT NOT NULL,
                split_amount INTEGER NOT NULL DEFAULT 0,
                split_at TEXT NOT NULL,
                CHECK (from_table_id <> to_table_id),
                UNIQUE (source_order_id, source_order_version)
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_order_table_splits_source
            ON sales_order_table_splits (source_order_id, id)
            """
        )

        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_sales_orders_open_table
            ON sales_orders (table_id)
            WHERE status = 'OPEN' AND table_id IS NOT NULL
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_orders_time_status
            ON sales_orders (order_time, status)
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_orders_customer
            ON sales_orders (customer_id, order_time)
            WHERE customer_id IS NOT NULL
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sales_order_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sales_order_id INTEGER NOT NULL,
                menu_item_id INTEGER,
                menu_item_option_id INTEGER,
                item_name_snapshot TEXT NOT NULL,
                option_name_snapshot TEXT,
                unit_name_snapshot TEXT NOT NULL,
                quantity REAL NOT NULL CHECK (quantity > 0),
                unit_price INTEGER NOT NULL DEFAULT 0
                    CHECK (unit_price >= 0),
                line_total INTEGER NOT NULL DEFAULT 0
                    CHECK (line_total >= 0),
                unit_cost_snapshot REAL
                    CHECK (
                        unit_cost_snapshot IS NULL
                        OR unit_cost_snapshot >= 0
                    ),
                cost_total_snapshot REAL
                    CHECK (
                        cost_total_snapshot IS NULL
                        OR cost_total_snapshot >= 0
                    ),
                print_to_kitchen INTEGER NOT NULL DEFAULT 1
                    CHECK (print_to_kitchen IN (0, 1)),
                note TEXT,
                FOREIGN KEY (sales_order_id)
                    REFERENCES sales_orders(id) ON DELETE CASCADE,
                FOREIGN KEY (menu_item_id)
                    REFERENCES menu_items(id) ON DELETE SET NULL,
                FOREIGN KEY (menu_item_option_id)
                    REFERENCES menu_item_options(id) ON DELETE SET NULL
            )
            """
        )
        sales_item_columns = {
            row["name"] for row in connection.execute(
                "PRAGMA table_info(sales_order_items)"
            ).fetchall()
        }
        if "stock_skipped" not in sales_item_columns:
            connection.execute(
                "ALTER TABLE sales_order_items ADD COLUMN stock_skipped INTEGER NOT NULL DEFAULT 0 "
                "CHECK (stock_skipped IN (0, 1))"
            )
        if "print_to_kitchen" not in sales_item_columns:
            connection.execute(
                "ALTER TABLE sales_order_items "
                "ADD COLUMN print_to_kitchen INTEGER NOT NULL DEFAULT 1 "
                "CHECK (print_to_kitchen IN (0, 1))"
            )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_order_items_order
            ON sales_order_items (sales_order_id, id)
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_order_items_menu
            ON sales_order_items (menu_item_id, menu_item_option_id)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sale_surcharge_presets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL COLLATE NOCASE,
                amount INTEGER NOT NULL CHECK (amount > 0),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT,
                UNIQUE (name)
            )
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sales_order_item_surcharges (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sales_order_item_id INTEGER NOT NULL,
                name TEXT NOT NULL CHECK (TRIM(name) <> ''),
                amount INTEGER NOT NULL CHECK (amount > 0),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (sales_order_item_id)
                    REFERENCES sales_order_items(id) ON DELETE CASCADE
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_order_item_surcharges_line
            ON sales_order_item_surcharges (sales_order_item_id, id)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sales_order_surcharges (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sales_order_id INTEGER NOT NULL,
                name TEXT NOT NULL CHECK (TRIM(name) <> ''),
                amount INTEGER NOT NULL CHECK (amount > 0),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (sales_order_id)
                    REFERENCES sales_orders(id) ON DELETE CASCADE
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_order_surcharges_order
            ON sales_order_surcharges (sales_order_id, id)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS kitchen_tickets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sales_order_id INTEGER NOT NULL,
                sent_at TEXT NOT NULL,
                printer_name TEXT,
                print_status TEXT NOT NULL
                    CHECK (print_status IN ('PRINTED', 'FAILED')),
                error_message TEXT,
                payload_json TEXT NOT NULL,
                kitchen_print_ok INTEGER,
                check_print_ok INTEGER,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (sales_order_id)
                    REFERENCES sales_orders(id) ON DELETE CASCADE
            )
            """
        )
        ticket_columns = {
            row["name"] for row in connection.execute(
                "PRAGMA table_info(kitchen_tickets)"
            ).fetchall()
        }
        if "ticket_type" not in ticket_columns:
            connection.execute(
                "ALTER TABLE kitchen_tickets ADD COLUMN ticket_type TEXT NOT NULL DEFAULT 'SEND' "
                "CHECK (ticket_type IN ('SEND', 'REDUCE'))"
            )
        if "kitchen_print_ok" not in ticket_columns:
            connection.execute(
                "ALTER TABLE kitchen_tickets ADD COLUMN kitchen_print_ok INTEGER"
            )
        if "check_print_ok" not in ticket_columns:
            connection.execute(
                "ALTER TABLE kitchen_tickets ADD COLUMN check_print_ok INTEGER"
            )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_kitchen_tickets_order
            ON kitchen_tickets (sales_order_id, sent_at, id)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS electronic_invoices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sales_order_id INTEGER NOT NULL,
                provider TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'DRAFT'
                    CHECK (
                        status IN (
                            'DRAFT',
                            'ISSUED',
                            'CANCELLED',
                            'REPLACED',
                            'ADJUSTED'
                        )
                    ),
                invoice_series TEXT,
                invoice_number TEXT,
                external_id TEXT,
                issued_at TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT,
                FOREIGN KEY (sales_order_id)
                    REFERENCES sales_orders(id) ON DELETE RESTRICT
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_electronic_invoices_sale
            ON electronic_invoices (sales_order_id, issued_at, id)
            """
        )

        # Non-secret metadata only. Never store MISA tokens/passwords in SQLite or serve them over the LAN.
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS einvoice_integration_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                environment TEXT NOT NULL DEFAULT 'SANDBOX'
                    CHECK (environment IN ('SANDBOX', 'PRODUCTION')),
                company_tax_code TEXT NOT NULL DEFAULT '',
                invoice_series TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """
        )
        connection.execute(
            """
            INSERT OR IGNORE INTO einvoice_integration_settings
                (id, environment, company_tax_code, invoice_series)
            VALUES (1, 'SANDBOX', '', '')
            """
        )

        # Existing OC11 databases retain all historical drafts and legacy metadata.
        connection.execute("""
            CREATE TABLE IF NOT EXISTS einvoice_connections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE COLLATE NOCASE,
                provider TEXT NOT NULL,
                environment TEXT NOT NULL CHECK(environment IN ('SANDBOX','PRODUCTION')),
                company_tax_code TEXT NOT NULL,
                invoice_type TEXT NOT NULL,
                template TEXT NOT NULL,
                invoice_series TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS matbao_demo_runs (
                id INTEGER PRIMARY KEY,
                account TEXT NOT NULL,
                ref TEXT NOT NULL UNIQUE,
                day TEXT NOT NULL,
                phase TEXT NOT NULL CHECK (phase IN ('READY','UNKNOWN','DRAFT','NUMBERED')),
                invoice_id TEXT,
                number INTEGER,
                tax_status INTEGER,
                tax_code TEXT
            )
        """)
        for table, additions in {
            "matbao_demo_runs": {
                "sales_order_id": "INTEGER", "order_version": "INTEGER", "order_code": "TEXT",
                "received": "INTEGER", "payload": "TEXT",
            },
            "einvoice_integration_settings": {
                "enabled": "INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1))",
                "seller_name": "TEXT NOT NULL DEFAULT ''",
                "seller_address": "TEXT NOT NULL DEFAULT ''",
                "connection_id": "INTEGER REFERENCES einvoice_connections(id)",
            },
            "electronic_invoices": {
                "snapshot": "TEXT", "request_id": "TEXT", "request_hash": "TEXT",
                "connection_id": "INTEGER REFERENCES einvoice_connections(id)",
                "needs_review": "INTEGER NOT NULL DEFAULT 0",
                "environment": "TEXT",
                "tax_authority_code": "TEXT",
                "tax_status": "INTEGER",
                "lookup_code": "TEXT",
                "template_code": "TEXT",
                "seller_tax_code": "TEXT",
            },
        }.items():
            columns = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
            for column, definition in additions.items():
                if column not in columns:
                    connection.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
        connection.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS ux_matbao_demo_sale
            ON matbao_demo_runs(sales_order_id) WHERE sales_order_id IS NOT NULL
        """)
        connection.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS ux_invoice_request
            ON electronic_invoices(request_id) WHERE request_id IS NOT NULL
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS einvoice_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                invoice_id INTEGER REFERENCES electronic_invoices(id),
                action TEXT NOT NULL, details TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        """)
        connection.execute("""
            UPDATE electronic_invoices
               SET seller_tax_code = (
                   SELECT json_extract(l.details, '$.seller_tax_code')
                     FROM einvoice_logs l
                    WHERE l.invoice_id = electronic_invoices.id
                      AND l.action = 'ISSUE_SENT'
                      AND json_extract(l.details, '$.lookup_code') = electronic_invoices.lookup_code
                      AND COALESCE(json_extract(l.details, '$.seller_tax_code'), '') != ''
                    ORDER BY l.id DESC LIMIT 1
               )
             WHERE seller_tax_code IS NULL AND COALESCE(lookup_code, '') != ''
        """)

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS sales_order_revisions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sales_order_id INTEGER NOT NULL,
                action TEXT NOT NULL
                    CHECK (action IN ('UPDATE', 'DELETE')),
                previous_total_amount INTEGER NOT NULL DEFAULT 0,
                new_total_amount INTEGER,
                reason TEXT,
                snapshot_json TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (sales_order_id)
                    REFERENCES sales_orders(id) ON DELETE CASCADE
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_order_revisions_time
            ON sales_order_revisions (created_at, id)
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_sales_order_revisions_order
            ON sales_order_revisions (sales_order_id, created_at, id)
            """
        )

        if connection.execute("PRAGMA user_version").fetchone()[0] < 6:
            connection.execute("DROP INDEX IF EXISTS ux_fund_transactions_sale_active")
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_fund_transactions_sale_active
            ON fund_transactions (source_type, source_id)
            WHERE source_type = 'SALE' AND direction = 'IN' AND is_void = 0
              AND (source_component IS NULL OR source_component = 'SALE_PAYMENT')
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS ix_sale_receipts
            ON fund_transactions (source_id, id)
            WHERE source_type = 'SALE' AND direction = 'IN' AND is_void = 0
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS purchase_receipts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                receipt_code TEXT NOT NULL UNIQUE,
                client_sync_id TEXT,
                supplier_id INTEGER NOT NULL,
                receipt_time TEXT NOT NULL,
                description TEXT,
                goods_total INTEGER NOT NULL DEFAULT 0 CHECK (goods_total >= 0),
                goods_rounding_amount INTEGER NOT NULL DEFAULT 0,
                shipping_fee INTEGER NOT NULL DEFAULT 0 CHECK (shipping_fee >= 0),
                total_amount INTEGER NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
                actual_paid_amount INTEGER CHECK (
                    actual_paid_amount IS NULL OR actual_paid_amount >= 0
                ),
                payment_status TEXT NOT NULL
                    CHECK (payment_status IN ('PAID', 'DEBT')),
                payment_reference_code TEXT,
                replaces_receipt_id INTEGER,
                is_void INTEGER NOT NULL DEFAULT 0
                    CHECK (is_void IN (0, 1)),
                voided_at TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT,
                FOREIGN KEY (supplier_id) REFERENCES suppliers(id),
                FOREIGN KEY (replaces_receipt_id) REFERENCES purchase_receipts(id)
            )
            """
        )

        purchase_receipt_columns = {
            row["name"]
            for row in connection.execute(
                "PRAGMA table_info(purchase_receipts)"
            ).fetchall()
        }
        if "goods_rounding_amount" not in purchase_receipt_columns:
            connection.execute(
                "ALTER TABLE purchase_receipts ADD COLUMN goods_rounding_amount INTEGER NOT NULL DEFAULT 0"
            )
        if "version" not in purchase_receipt_columns:
            connection.execute(
                "ALTER TABLE purchase_receipts ADD COLUMN version INTEGER NOT NULL DEFAULT 0"
            )
        if "batch_payment_id" not in purchase_receipt_columns:
            connection.execute(
                "ALTER TABLE purchase_receipts ADD COLUMN batch_payment_id INTEGER REFERENCES fund_transactions(id)"
            )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_purchase_batch_payment "
            "ON purchase_receipts(batch_payment_id) WHERE batch_payment_id IS NOT NULL"
        )
        # Keep the original allocation after clearing the receipts for re-payment.
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS purchase_batch_voids (
                transaction_id INTEGER PRIMARY KEY REFERENCES fund_transactions(id),
                voided_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                snapshot TEXT NOT NULL
            )
            """
        )
        if "client_sync_id" not in purchase_receipt_columns:
            connection.execute(
                "ALTER TABLE purchase_receipts ADD COLUMN client_sync_id TEXT"
            )
        if "client_payload_hash" not in purchase_receipt_columns:
            connection.execute("ALTER TABLE purchase_receipts ADD COLUMN client_payload_hash TEXT")
        if "actual_paid_amount" not in purchase_receipt_columns:
            connection.execute(
                """
                ALTER TABLE purchase_receipts
                ADD COLUMN actual_paid_amount INTEGER
                    CHECK (actual_paid_amount IS NULL OR actual_paid_amount >= 0)
                """
            )
            connection.execute(
                """
                UPDATE purchase_receipts
                SET actual_paid_amount = total_amount
                WHERE payment_status = 'PAID'
                  AND actual_paid_amount IS NULL
                """
            )
        if "replaces_receipt_id" not in purchase_receipt_columns:
            connection.execute(
                "ALTER TABLE purchase_receipts ADD COLUMN replaces_receipt_id INTEGER"
            )
        if "is_void" not in purchase_receipt_columns:
            connection.execute(
                """
                ALTER TABLE purchase_receipts
                ADD COLUMN is_void INTEGER NOT NULL DEFAULT 0
                    CHECK (is_void IN (0, 1))
                """
            )
        if "voided_at" not in purchase_receipt_columns:
            connection.execute(
                "ALTER TABLE purchase_receipts ADD COLUMN voided_at TEXT"
            )
        if "updated_at" not in purchase_receipt_columns:
            connection.execute(
                "ALTER TABLE purchase_receipts ADD COLUMN updated_at TEXT"
            )
            connection.execute(
                """
                UPDATE purchase_receipts
                SET updated_at = created_at
                WHERE updated_at IS NULL
                """
            )

        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_receipts_client_sync_id
            ON purchase_receipts (client_sync_id)
            WHERE client_sync_id IS NOT NULL
            """
        )

        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_purchase_receipts_payment_ref "
            "ON purchase_receipts(payment_reference_code)"
        )

        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_purchase_receipts_replaces
            ON purchase_receipts (replaces_receipt_id)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS purchase_receipt_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                purchase_receipt_id INTEGER NOT NULL,
                item_id INTEGER NOT NULL,
                unit_id INTEGER NOT NULL,
                quantity REAL NOT NULL CHECK (quantity > 0),
                conversion_factor REAL NOT NULL CHECK (conversion_factor > 0),
                quantity_in_smallest_unit REAL NOT NULL
                    CHECK (quantity_in_smallest_unit > 0),
                unit_price INTEGER NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
                line_total INTEGER NOT NULL DEFAULT 0 CHECK (line_total >= 0),
                note TEXT,
                FOREIGN KEY (purchase_receipt_id)
                    REFERENCES purchase_receipts(id) ON DELETE CASCADE,
                FOREIGN KEY (item_id) REFERENCES items(id),
                FOREIGN KEY (unit_id) REFERENCES units(id)
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS inventory_movements (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                item_id INTEGER NOT NULL,
                movement_time TEXT NOT NULL,
                quantity_delta REAL NOT NULL,
                source_type TEXT NOT NULL,
                source_id TEXT,
                source_line_id TEXT,
                note TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (item_id) REFERENCES items(id)
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_time_qty
            ON inventory_movements (item_id, movement_time, quantity_delta)
            """
        )
        connection.execute("DROP INDEX IF EXISTS idx_inventory_movements_item_time")

        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_inventory_movements_source
            ON inventory_movements (source_type, source_id, source_line_id)
            """
        )
        connection.execute(
            "DROP INDEX IF EXISTS ux_inventory_sale_source_line"
        )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_inventory_sale_source_line_item
            ON inventory_movements (
                source_type,
                source_id,
                source_line_id,
                item_id
            )
            WHERE source_type = 'SALE'
              AND source_id IS NOT NULL
              AND source_line_id IS NOT NULL
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS stock_adjustments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                adjustment_code TEXT NOT NULL UNIQUE,
                adjustment_time TEXT NOT NULL,
                reason TEXT,
                note TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """
        )
        # Retried Android uploads must not double-apply a stocktake.
        adjustment_columns = {
            row["name"]
            for row in connection.execute(
                "PRAGMA table_info(stock_adjustments)"
            ).fetchall()
        }
        if "client_sync_id" not in adjustment_columns:
            connection.execute(
                "ALTER TABLE stock_adjustments ADD COLUMN client_sync_id TEXT"
            )
        if "client_payload_hash" not in adjustment_columns:
            connection.execute(
                "ALTER TABLE stock_adjustments ADD COLUMN client_payload_hash TEXT"
            )
        connection.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS ux_stock_adjustments_client_sync_id
            ON stock_adjustments (client_sync_id)
            WHERE client_sync_id IS NOT NULL
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS stock_adjustment_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                stock_adjustment_id INTEGER NOT NULL,
                item_id INTEGER NOT NULL,
                system_quantity REAL NOT NULL,
                actual_quantity REAL NOT NULL,
                quantity_delta REAL NOT NULL,
                note TEXT,
                FOREIGN KEY (stock_adjustment_id)
                    REFERENCES stock_adjustments(id) ON DELETE CASCADE,
                FOREIGN KEY (item_id) REFERENCES items(id),
                UNIQUE (stock_adjustment_id, item_id)
            )
            """
        )
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_stock_adjustment_items_item
            ON stock_adjustment_items (item_id, stock_adjustment_id)
            """
        )

        legacy_items_without_conversions = connection.execute(
            """
            SELECT id, smallest_unit_id
            FROM items
            WHERE NOT EXISTS (
                SELECT 1
                FROM item_unit_conversions AS c
                WHERE c.item_id = items.id
            )
            """
        ).fetchall()

        for item in legacy_items_without_conversions:
            connection.execute(
                """
                INSERT INTO item_unit_conversions (
                    item_id,
                    unit_id,
                    quantity_in_smallest_unit,
                    is_active
                )
                VALUES (?, ?, 1, 1)
                """,
                (item["id"], item["smallest_unit_id"]),
            )

        migrate_business_days(connection)
        # The dashboard's partial index excludes open and voided orders.
        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_sales_orders_day_time
            ON sales_orders (business_day, order_time, id)
        """)
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_receipt_payment_source "
            "ON fund_transactions(source_id, source_component, id DESC) WHERE source_type = 'PURCHASE_RECEIPT' AND direction = 'OUT'"
        )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_out_payment_reference "
            "ON fund_transactions(reference_code, id DESC) WHERE direction = 'OUT'"
        )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_purchase_lines_item "
            "ON purchase_receipt_items(item_id, purchase_receipt_id)"
        )

        connection.execute("""
            CREATE TABLE IF NOT EXISTS daily_reconciliations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                business_day TEXT NOT NULL,
                recorded_at TEXT NOT NULL,
                snapshot TEXT NOT NULL,
                counts TEXT NOT NULL,
                note TEXT NOT NULL
            )
        """)
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_reconciliation_day ON daily_reconciliations(business_day,id)"
        )
        connection.execute("""
            CREATE TABLE IF NOT EXISTS daily_reopenings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                business_day TEXT NOT NULL,
                reconciliation_id INTEGER NOT NULL UNIQUE REFERENCES daily_reconciliations(id),
                reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
                reopened_at TEXT NOT NULL
            )
        """)
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_reopening_day ON daily_reopenings(business_day,id)"
        )
        connection.execute("""
            CREATE TABLE IF NOT EXISTS closed_day_overrides (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                business_day TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                entity_id TEXT,
                reason TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS ledger_order_decisions (
                sales_order_id INTEGER PRIMARY KEY
                    REFERENCES sales_orders(id) ON DELETE CASCADE,
                decision TEXT NOT NULL DEFAULT 'INCLUDE'
                    CHECK (decision IN ('INCLUDE', 'EXCLUDE')),
                reason TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        """)
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_ledger_order_decisions_decision "
            "ON ledger_order_decisions (decision)"
        )
        connection.execute("""
            CREATE TABLE IF NOT EXISTS ledger_order_decision_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id),
                old_decision TEXT CHECK (old_decision IN ('INCLUDE', 'EXCLUDE')),
                new_decision TEXT NOT NULL CHECK (new_decision IN ('INCLUDE', 'EXCLUDE')),
                reason TEXT NOT NULL,
                changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        """)
        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_ledger_decision_history_order
            ON ledger_order_decision_history (sales_order_id, id)
        """)
        for action in ("UPDATE", "DELETE"):
            connection.execute(f"""
                CREATE TRIGGER IF NOT EXISTS ledger_history_no_{action.lower()}
                BEFORE {action} ON ledger_order_decision_history
                BEGIN
                    SELECT RAISE(ABORT, 'Ledger decision history is append-only');
                END
            """)
        if connection.execute("PRAGMA user_version").fetchone()[0] < 9:
            # Preserve the last known decision and timestamp. Earlier states are unknown.
            connection.execute("""
                INSERT INTO ledger_order_decision_history
                    (sales_order_id, old_decision, new_decision, reason, changed_at)
                SELECT d.sales_order_id, NULL, d.decision, d.reason, d.updated_at
                FROM ledger_order_decisions d
                WHERE NOT EXISTS (SELECT 1 FROM ledger_order_decision_history h
                                  WHERE h.sales_order_id = d.sales_order_id)
            """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS tax_ledger_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                book_code TEXT NOT NULL DEFAULT 'S2a-HKD',
                period_start TEXT NOT NULL,
                period_end TEXT NOT NULL,
                grouping_mode TEXT NOT NULL CHECK (grouping_mode IN ('DAILY', 'ORDER')),
                recorded_at TEXT NOT NULL,
                pos_revenue INTEGER NOT NULL,
                excluded_revenue INTEGER NOT NULL,
                ledger_revenue INTEGER NOT NULL,
                included_orders INTEGER NOT NULL,
                excluded_orders INTEGER NOT NULL,
                header_info TEXT NOT NULL,
                rows_snapshot TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT ''
            )
        """)
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_tax_ledger_snapshots_period "
            "ON tax_ledger_snapshots (period_start, period_end, id)"
        )

        connection.execute(
            "CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        connection.execute(
            "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('database_id', ?)",
            (str(uuid4()),),
        )
        connection.execute("""
            CREATE TABLE IF NOT EXISTS audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                at TEXT NOT NULL,
                channel TEXT NOT NULL CHECK(channel IN ('POS', 'MANAGER', 'ANDROID', 'SYSTEM')),
                actor TEXT,
                action TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
                request_id TEXT NOT NULL
            )
        """)
        connection.execute("CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(at, id)")
        connection.execute("CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action, at, id)")
        for operation in ("UPDATE", "DELETE"):
            connection.execute(f"""
                CREATE TRIGGER IF NOT EXISTS audit_no_{operation} BEFORE {operation} ON audit_log
                BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END
            """)
        # REPLACE can bypass DELETE triggers on SQLite connections without recursive triggers.
        connection.execute("""
            CREATE TRIGGER IF NOT EXISTS audit_no_replace BEFORE INSERT ON audit_log
            WHEN EXISTS(SELECT 1 FROM audit_log WHERE id = NEW.id)
            BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END
        """)
        connection.execute(
            "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('pin_salt', ?)", (uuid4().hex,)
        )
        connection.execute("""
            CREATE TABLE IF NOT EXISTS login_accounts (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL UNIQUE COLLATE NOCASE,
                role TEXT NOT NULL CHECK(role IN ('MANAGER', 'CASHIER')),
                active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
                pin_hash BLOB NOT NULL UNIQUE
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS login_sessions (
                token_hash BLOB PRIMARY KEY,
                account_id INTEGER NOT NULL REFERENCES login_accounts(id) ON DELETE CASCADE,
                expires_at INTEGER NOT NULL
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS login_failures (
                host TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
            )
        """)
        init_cloud_sync_schema(connection)
        # Commit the version with the final schema changes, never downgrade it.
        if connection.execute("PRAGMA user_version").fetchone()[0] < SCHEMA_VERSION:
            connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")


CLOUD_SYNC_ENTITY_TABLES = (
    "sales_orders",
    "purchase_receipts",
    "stock_adjustments",
    "fund_transactions",
    "items",
    "menu_items",
    "suppliers",
    "customers",
    "employees",
    "item_groups",
    "menu_groups",
    "units",
    "recipes",
    "restaurant_areas",
    "restaurant_tables",
    "fund_accounts",
    "fund_transaction_categories",
    "sale_surcharge_presets",
    "service_options",
)


def init_cloud_sync_schema(connection: sqlite3.Connection) -> None:
    connection.execute("""
        CREATE TABLE IF NOT EXISTS sync_outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            client_sync_id TEXT NOT NULL UNIQUE,
            op_type TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            entity_uid TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            expected_version INTEGER,
            occurred_at TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING'
                CHECK(status IN ('PENDING', 'SYNCED', 'CONFLICT', 'FAILED')),
            retry_count INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            server_seq INTEGER,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            synced_at TEXT
        )
    """)
    connection.execute(
        "CREATE INDEX IF NOT EXISTS idx_sync_outbox_status_id "
        "ON sync_outbox(status, id)"
    )
    connection.execute("""
        CREATE TABLE IF NOT EXISTS sync_conflicts_local (
            id INTEGER PRIMARY KEY,
            conflict_type TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            entity_ref TEXT NOT NULL,
            device_id TEXT NOT NULL,
            client_sync_id TEXT,
            local_payload_json TEXT NOT NULL,
            server_state_json TEXT NOT NULL,
            status TEXT NOT NULL,
            resolution_note TEXT,
            created_at TEXT,
            resolved_at TEXT
        )
    """)
    for table in CLOUD_SYNC_ENTITY_TABLES:
        cols = {
            row["name"]
            for row in connection.execute(f'PRAGMA table_info("{table}")').fetchall()
        }
        if not cols:
            continue
        if "sync_uid" not in cols:
            connection.execute(f'ALTER TABLE "{table}" ADD COLUMN sync_uid TEXT')
        if "row_version" not in cols:
            connection.execute(
                f'ALTER TABLE "{table}" ADD COLUMN row_version INTEGER NOT NULL DEFAULT 1'
            )
        if "updated_at" not in cols:
            connection.execute(f'ALTER TABLE "{table}" ADD COLUMN updated_at TEXT')
        connection.execute(
            f'CREATE UNIQUE INDEX IF NOT EXISTS "ux_{table}_sync_uid" '
            f'ON "{table}"(sync_uid) WHERE sync_uid IS NOT NULL'
        )
        connection.execute(
            f"UPDATE \"{table}\" SET sync_uid = 'legacy-{table}-' || id WHERE sync_uid IS NULL"
        )

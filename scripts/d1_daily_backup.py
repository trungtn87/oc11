#!/usr/bin/env python3
"""Nightly Cloudflare D1 -> Google Drive 3-2-1 Backup with automatic Restore Drill.

Uses Cloudflare D1 Export API (output_format="polling") which exports directly from
storage with ZERO D1 rows_written cost. Pure Python 3.12 stdlib (uses `openssl` only
if authenticating Google Drive with a Service Account RS256 key).

Modes:
  1. CI / production:
       CF_API_TOKEN=... CF_ACCOUNT_ID=... CF_D1_DATABASE_ID=...
       GDRIVE_FOLDER_ID=... (plus OAuth2 refresh token OR Service Account JSON)
       python scripts/d1_daily_backup.py
  2. Offline local drill / test:
       python scripts/d1_daily_backup.py --local-sql path/to/dump.sql --out-dir ./tmp_out
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

USER_AGENT = "OC11-POS/1.0"
CORE_TABLES = (
    "sales_orders",
    "purchase_receipts",
    "fund_transactions",
    "inventory_movements",
    "items",
    "menu_items",
    "fund_accounts",
)
DAILY_KEEP_COUNT = 30
MONTHLY_KEEP_COUNT = 12
BACKUP_FILE_RE = re.compile(r"^oc11_d1_(\d{4}-\d{2}-\d{2})\.(sql\.gz|db\.gz|manifest\.json)$")


def _http_json(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    payload: dict[str, Any] | None = None,
    timeout: int = 60,
) -> dict[str, Any]:
    hdrs = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    data: bytes | None = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            return json.loads(raw.decode("utf-8")) if raw else {}
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")[:500]
        raise RuntimeError(f"HTTP {err.code} from {url}: {detail}") from err


def export_d1_sql(account_id: str, database_id: str, api_token: str, max_polls: int = 60) -> str:
    """Export Cloudflare D1 via polling API (0 rows_written)."""
    endpoint = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{database_id}/export"
    headers = {"Authorization": f"Bearer {api_token}"}
    bookmark: str | None = None
    for attempt in range(1, max_polls + 1):
        body: dict[str, Any] = {"output_format": "polling"}
        if bookmark:
            body["current_bookmark"] = bookmark
        resp = _http_json("POST", endpoint, headers=headers, payload=body, timeout=60)
        if not resp.get("success", False):
            raise RuntimeError(f"D1 export failed: {resp.get('errors')}")
        result = resp.get("result") or {}
        status = result.get("status")
        if status == "complete":
            signed_url = (result.get("result") or {}).get("signed_url")
            if not signed_url:
                raise RuntimeError("D1 export completed without signed_url")
            req = urllib.request.Request(signed_url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=120) as dl:
                return dl.read().decode("utf-8")
        if status == "error":
            raise RuntimeError(f"D1 export error: {result.get('error')}")
        bookmark = result.get("at_bookmark") or bookmark
        time.sleep(min(5, 1 + attempt * 0.25))
    raise TimeoutError(f"D1 export timed out after {max_polls} polls")


def run_restore_drill(sql_text: str, target_db: Path) -> dict[str, Any]:
    """Load exported SQL into a clean SQLite DB and verify integrity, FKs, and row counts."""
    target_db.unlink(missing_ok=True)
    conn = sqlite3.connect(str(target_db))
    try:
        conn.execute("PRAGMA foreign_keys = OFF;")
        conn.executescript(sql_text)
        conn.commit()
        integrity = [r[0] for r in conn.execute("PRAGMA integrity_check;").fetchall()]
        integrity_ok = integrity == ["ok"]
        fk_errors = conn.execute("PRAGMA foreign_key_check;").fetchall()
        fk_ok = len(fk_errors) == 0

        existing_tables = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table';").fetchall()
        }
        table_counts: dict[str, int] = {}
        for tbl in CORE_TABLES:
            if tbl in existing_tables:
                table_counts[tbl] = int(conn.execute(f'SELECT COUNT(*) FROM "{tbl}";').fetchone()[0])

        schema_ver = 0
        if "app_meta" in existing_tables:
            row = conn.execute("SELECT value FROM app_meta WHERE key = 'cloud_schema_version';").fetchone()
            if row and str(row[0]).isdigit():
                schema_ver = int(row[0])

        return {
            "drill_ok": integrity_ok and fk_ok,
            "integrity_check": integrity,
            "fk_error_count": len(fk_errors),
            "fk_errors_sample": [list(e) for e in fk_errors[:5]],
            "total_tables": len(existing_tables),
            "cloud_schema_version": schema_ver,
            "table_counts": table_counts,
        }
    finally:
        conn.close()


def gzip_file(src: Path, dst: Path) -> tuple[str, int]:
    """Compress src -> dst and return (sha256_hex, compressed_size_bytes)."""
    h = hashlib.sha256()
    with src.open("rb") as fin, gzip.open(dst, "wb", compresslevel=6) as fout:
        for chunk in iter(lambda: fin.read(65_536), b""):
            fout.write(chunk)
    with dst.open("rb") as f:
        for chunk in iter(lambda: f.read(65_536), b""):
            h.update(chunk)
    return h.hexdigest(), dst.stat().st_size


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def get_gdrive_access_token() -> str:
    """Authenticate Google Drive via OAuth2 refresh token (recommended) or Service Account JWT."""
    client_id = os.getenv("GDRIVE_CLIENT_ID", "").strip()
    client_secret = os.getenv("GDRIVE_CLIENT_SECRET", "").strip()
    refresh_token = os.getenv("GDRIVE_REFRESH_TOKEN", "").strip()
    if client_id and client_secret and refresh_token:
        body = urllib.parse.urlencode(
            {
                "client_id": client_id,
                "client_secret": client_secret,
                "refresh_token": refresh_token,
                "grant_type": "refresh_token",
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            "https://oauth2.googleapis.com/token",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return str(json.loads(resp.read().decode("utf-8"))["access_token"])

    sa_raw = os.getenv("GDRIVE_SERVICE_ACCOUNT_JSON", "").strip()
    if sa_raw:
        sa = json.loads(sa_raw)
        now = int(time.time())
        header = _b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode("utf-8"))
        claims = _b64url(
            json.dumps(
                {
                    "iss": sa["client_email"],
                    "scope": "https://www.googleapis.com/auth/drive.file",
                    "aud": "https://oauth2.googleapis.com/token",
                    "iat": now,
                    "exp": now + 3600,
                }
            ).encode("utf-8")
        )
        signing_input = f"{header}.{claims}".encode("ascii")
        with tempfile.NamedTemporaryFile("w", suffix=".pem", delete=False) as key_f:
            key_f.write(sa["private_key"])
            key_path = key_f.name
        try:
            sig = subprocess.check_output(
                ["openssl", "dgst", "-sha256", "-sign", key_path],
                input=signing_input,
            )
        finally:
            Path(key_path).unlink(missing_ok=True)
        assertion = f"{header}.{claims}.{_b64url(sig)}"
        body = urllib.parse.urlencode(
            {"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion}
        ).encode("utf-8")
        req = urllib.request.Request(
            "https://oauth2.googleapis.com/token",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return str(json.loads(resp.read().decode("utf-8"))["access_token"])

    raise RuntimeError(
        "Missing Google Drive credentials. Provide GDRIVE_CLIENT_ID + GDRIVE_CLIENT_SECRET + "
        "GDRIVE_REFRESH_TOKEN (recommended), or GDRIVE_SERVICE_ACCOUNT_JSON."
    )


def gdrive_upload_file(access_token: str, folder_id: str, path: Path, mime_type: str) -> dict[str, Any]:
    """Multipart upload a file to Google Drive folder."""
    boundary = f"oc11_{int(time.time() * 1000)}"
    meta = json.dumps({"name": path.name, "parents": [folder_id]}).encode("utf-8")
    file_bytes = path.read_bytes()
    body = (
        f"--{boundary}\r\n"
        f"Content-Type: application/json; charset=UTF-8\r\n\r\n"
    ).encode("utf-8") + meta + (
        f"\r\n--{boundary}\r\n"
        f"Content-Type: {mime_type}\r\n\r\n"
    ).encode("utf-8") + file_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")

    req = urllib.request.Request(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size",
        data=body,
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": f"multipart/related; boundary={boundary}",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


def gdrive_apply_retention(access_token: str, folder_id: str) -> int:
    """Keep all files from the newest 30 days + last day of each older month (up to 12 months)."""
    q = urllib.parse.quote(f"'{folder_id}' in parents and trashed = false")
    url = f"https://www.googleapis.com/drive/v3/files?q={q}&fields=files(id,name)&pageSize=500"
    resp = _http_json("GET", url, headers={"Authorization": f"Bearer {access_token}"})
    files = resp.get("files") or []

    by_day: dict[str, list[dict[str, Any]]] = {}
    for f in files:
        m = BACKUP_FILE_RE.match(str(f.get("name", "")))
        if not m:
            continue
        by_day.setdefault(m.group(1), []).append(f)

    sorted_days = sorted(by_day.keys(), reverse=True)
    keep_days = set(sorted_days[:DAILY_KEEP_COUNT])
    seen_months: set[str] = set()
    kept_months = 0
    for day in sorted_days[DAILY_KEEP_COUNT:]:
        month = day[:7]
        if month not in seen_months and kept_months < MONTHLY_KEEP_COUNT:
            keep_days.add(day)
            seen_months.add(month)
            kept_months += 1

    deleted = 0
    for day, day_files in by_day.items():
        if day in keep_days:
            continue
        for f in day_files:
            del_url = f"https://www.googleapis.com/drive/v3/files/{f['id']}"
            req = urllib.request.Request(
                del_url,
                headers={"Authorization": f"Bearer {access_token}", "User-Agent": USER_AGENT},
                method="DELETE",
            )
            with urllib.request.urlopen(req, timeout=30):
                deleted += 1
    return deleted


def send_heartbeat(manifest: dict[str, Any]) -> None:
    sync_url = os.getenv("OC11_SYNC_URL", "").strip().rstrip("/")
    secret = os.getenv("OC11_BOOTSTRAP_SECRET", "").strip()
    token = os.getenv("OC11_SYNC_TOKEN", "").strip()
    if not sync_url or not (secret or token):
        print("Skipping heartbeat (OC11_SYNC_URL or auth secret/token not set).", flush=True)
        return
    headers: dict[str, str] = {}
    if secret:
        headers["X-OC11-Bootstrap-Secret"] = secret
    else:
        headers["Authorization"] = f"Bearer {token}"
    payload = {
        "backup_at": manifest["created_at_utc"],
        "drive_file": manifest["sql_gz_name"],
        "sha256": manifest["sql_gz_sha256"],
        "drill_ok": manifest["drill"]["drill_ok"],
        "bytes": manifest["sql_gz_bytes"],
    }
    _http_json("POST", f"{sync_url}/api/admin/backup-heartbeat", headers=headers, payload=payload)
    print(f"Heartbeat sent to {sync_url}/api/admin/backup-heartbeat", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="OC11 D1 nightly backup to Google Drive")
    parser.add_argument("--local-sql", type=Path, help="Offline test mode: read SQL dump from local file")
    parser.add_argument("--out-dir", type=Path, help="Directory to write backup artifacts (optional)")
    parser.add_argument("--skip-upload", action="store_true", help="Skip Google Drive upload & retention")
    parser.add_argument("--skip-heartbeat", action="store_true", help="Skip Worker heartbeat POST")
    args = parser.parse_args()

    now_utc = datetime.now(timezone.utc)
    day_str = now_utc.strftime("%Y-%m-%d")

    if args.local_sql:
        sql_text = args.local_sql.read_text(encoding="utf-8")
        source = f"local:{args.local_sql.name}"
    else:
        account_id = os.environ["CF_ACCOUNT_ID"].strip()
        database_id = os.environ["CF_D1_DATABASE_ID"].strip()
        api_token = os.environ["CF_API_TOKEN"].strip()
        print("Exporting D1 via Export API (0 rows_written)...", flush=True)
        sql_text = export_d1_sql(account_id, database_id, api_token)
        source = f"d1:{database_id}"

    with tempfile.TemporaryDirectory(prefix="oc11_d1_backup_") as tmp:
        work_dir = args.out_dir if args.out_dir else Path(tmp)
        work_dir.mkdir(parents=True, exist_ok=True)

        raw_sql_path = Path(tmp) / f"oc11_d1_{day_str}.sql"
        raw_db_path = Path(tmp) / f"oc11_d1_{day_str}.db"
        raw_sql_path.write_text(sql_text, encoding="utf-8")

        print("Running automatic Restore Drill on clean SQLite...", flush=True)
        drill = run_restore_drill(sql_text, raw_db_path)

        sql_gz_path = work_dir / f"oc11_d1_{day_str}.sql.gz"
        db_gz_path = work_dir / f"oc11_d1_{day_str}.db.gz"
        manifest_path = work_dir / f"oc11_d1_{day_str}.manifest.json"

        sql_sha, sql_bytes = gzip_file(raw_sql_path, sql_gz_path)
        db_sha, db_bytes = gzip_file(raw_db_path, db_gz_path)

        manifest = {
            "version": 1,
            "source": source,
            "utc_day": day_str,
            "created_at_utc": now_utc.isoformat().replace("+00:00", "Z"),
            "sql_gz_name": sql_gz_path.name,
            "sql_gz_sha256": sql_sha,
            "sql_gz_bytes": sql_bytes,
            "db_gz_name": db_gz_path.name,
            "db_gz_sha256": db_sha,
            "db_gz_bytes": db_bytes,
            "drill": drill,
        }
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(manifest, ensure_ascii=False, indent=2), flush=True)

        if not drill["drill_ok"]:
            print("ERROR: Restore drill FAILED!", file=sys.stderr)
            if not args.skip_heartbeat:
                try:
                    send_heartbeat(manifest)
                except Exception as hb_exc:
                    print(f"Heartbeat error: {hb_exc}", file=sys.stderr)
            return 2

        if not args.skip_upload and not args.local_sql:
            folder_id = os.environ["GDRIVE_FOLDER_ID"].strip()
            access_token = get_gdrive_access_token()
            for p, mime in (
                (sql_gz_path, "application/gzip"),
                (db_gz_path, "application/gzip"),
                (manifest_path, "application/json"),
            ):
                up = gdrive_upload_file(access_token, folder_id, p, mime)
                print(f"Uploaded {p.name} -> Drive ID {up.get('id')}", flush=True)
            deleted = gdrive_apply_retention(access_token, folder_id)
            print(f"Retention pruned {deleted} old backup files.", flush=True)

        if not args.skip_heartbeat and not args.local_sql:
            send_heartbeat(manifest)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

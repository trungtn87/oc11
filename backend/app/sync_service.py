"""Local PC controls and a separate pinned HTTPS application for phones."""
import hashlib
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import tempfile
import threading
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone

import ifaddr
import uvicorn
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, Field
from zeroconf import IPVersion, ServiceInfo, Zeroconf

from .audited_settings import commit_file, recover_file
from .database import connect
from .api_access import api_request_allowed
from .request_logging import install_request_logging
from .settings import get_data_dir
from .sync_data import router as data_router

logger = logging.getLogger(__name__)

PORT = 8443
SERVICE = "_oc11._tcp.local."


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def addresses():
    try:
        values = [a.ip for adapter in ifaddr.get_adapters() for a in adapter.ips if a.is_IPv4]
    except OSError:
        try:
            values = socket.gethostbyname_ex(socket.gethostname())[2]
        except OSError:
            return []
    private = [ipaddress.ip_network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")]
    return sorted({ip for ip in values if any(ipaddress.ip_address(ip) in net for net in private)})


def identity(folder):
    path = folder / "key.pem"
    if not path.exists():
        key = ec.generate_private_key(ec.SECP256R1())
        # mkstemp creates a private (0600) file on the destination filesystem.
        fd, tmp = tempfile.mkstemp(dir=folder, prefix="key.", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption()))
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
    key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    pin = hashlib.sha256(key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)).hexdigest()
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "OC11-" + pin[:16])])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=3650))
            .sign(key, SHA256()))
    (folder / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return pin


class Pair(BaseModel):
    ticket: str = Field(max_length=80)
    token: str = Field(pattern=r"^[0-9a-f]{64}$")
    model: str = Field(min_length=1, max_length=64)


class Hub:
    def __init__(self, folder):
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.folder = folder
        self.pin = identity(folder)
        self.pc = self.pin[:24]
        self.name = socket.gethostname()[:48] or "Máy thu ngân"
        self.lock = threading.RLock()
        self.ticket = self.pending = None
        self.until = 0
        self.devices = self.read("devices", {})
        self.history = self.read("history", [])
        self.acks = {}
        self.mdns = False
        self.stop = threading.Event()
        self.server = None

    def read(self, name, default):
        path = self.folder / (name + ".json")
        try:
            value = json.loads(path.read_text("utf8"))
            if not isinstance(value, type(default)):
                raise ValueError("unexpected JSON root type")
            if name == "devices" and any(not isinstance(model, str) for model in value.values()):
                raise ValueError("invalid device model")
            # record() indexes these fields on every authenticated request.
            if name == "history" and any(
                not isinstance(row, dict)
                or not isinstance(row.get("device"), str)
                or not isinstance(row.get("run"), str)
                or not isinstance(row.get("ms"), int)
                for row in value
            ):
                raise ValueError("invalid sync history entry")
            return value
        except FileNotFoundError:
            return default
        except ValueError as exc:  # Invalid JSON, UTF-8 or root type.
            bad = path.with_name(f"{path.name}.{time.time_ns()}.bad")
            path.rename(bad)
            logger.warning("Quarantined %s as %s: %s", path.name, bad.name, exc)
            return default

    def save(self, name, obj):
        tmp = self.folder / (name + ".tmp")
        tmp.write_text(json.dumps(obj, ensure_ascii=False), "utf8")
        tmp.replace(self.folder / (name + ".json"))

    def change_devices(self, devices, action):
        if devices == self.devices:
            return
        path = self.folder / "devices.json"
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            recover_file(db, path)
            commit_file(db, path, lambda: self.save("devices", devices), "android_" + action)
        self.devices = devices

    def command(self, action, identifier=""):
        with self.lock:
            if self.until <= time.monotonic():
                self.pending = self.ticket = None
            if action == "new":
                self.ticket = secrets.token_urlsafe(32)
                self.pending = None
                self.until = time.monotonic() + 120
            elif action == "approve":
                if not self.pending or self.pending["id"] != identifier:
                    raise HTTPException(409, "Yêu cầu đã hết hạn.")
                self.change_devices({**self.devices, identifier: self.pending["model"]}, action)
                self.pending = None
            elif action == "cancel":
                self.pending = self.ticket = None
            elif action == "revoke":
                self.change_devices({k: v for k, v in self.devices.items() if k != identifier}, action)
            qr = dict(pc=self.pc, name=self.name, pin=self.pin, port=PORT,
                      ips=addresses(), ticket=self.ticket) if self.ticket else None
            return dict(name=self.name, pc=self.pc, qr=qr, pending=self.pending,
                        seconds=max(0, int(self.until-time.monotonic())), mdns=self.mdns,
                        devices=self.devices, history=self.history)

    def pair(self, body):
        key = digest(body.token)
        with self.lock:
            if key in self.devices:
                if self.ticket and secrets.compare_digest(self.ticket.encode(), body.ticket.encode()):
                    self.ticket = None
                return {"approved": True}
            if self.until <= time.monotonic():
                raise HTTPException(410, "Mã hết hạn.")
            if self.ticket and secrets.compare_digest(self.ticket.encode(), body.ticket.encode()):
                self.ticket = None
                self.pending = dict(id=key, model=body.model)
            if not self.pending or self.pending["id"] != key:
                raise HTTPException(403, "Hãy quét mã mới.")
            return {"approved": False}

    def record(self, run, device, step, elapsed, status, ack):
        with self.lock:
            key = (device, run)
            seen = self.acks.setdefault(key, set())
            if ack:
                seen.add(ack)
            old = next((r for r in self.history if (r["device"], r["run"]) == key), None)
            if old:
                self.history.remove(old)
            row = dict(run=run, device=device, pc=self.pc, time=datetime.now().isoformat(timespec="seconds"),
                       step=step, ms=(old["ms"] if old else 0)+elapsed, http=status, received=len(seen))
            if status >= 400 or (old and old.get("error")):
                row["error"] = f"{step} HTTP {status}" if status >= 400 else old["error"]
            self.history.insert(0, row)
            if len(self.history) > 20:
                removed = self.history.pop()
                self.acks.pop((removed["device"], removed["run"]), None)
            self.save("history", self.history)

    def advertise(self):
        current = None
        zc = None
        try:
            while not self.stop.is_set():
                try:
                    ips = addresses()
                    if ips != current:
                        self.mdns = False
                        if zc:
                            zc.close()
                            zc = None
                        if ips:
                            zc = Zeroconf(interfaces=ips, ip_version=IPVersion.V4Only)
                            host = "OC11-" + self.pc
                            info = ServiceInfo(SERVICE, host + "." + SERVICE, port=PORT,
                                               parsed_addresses=ips, server=host + ".local.")
                            zc.register_service(info, allow_name_change=True)
                            self.mdns = True
                        current = ips
                except Exception:
                    self.mdns = False
                    current = None
                self.stop.wait(5)
        finally:
            if zc:
                zc.close()

    def serve(self):
        cfg = uvicorn.Config(phone_app(self), host="0.0.0.0", port=PORT,
                             ssl_certfile=str(self.folder / "cert.pem"),
                             ssl_keyfile=str(self.folder / "key.pem"), proxy_headers=False,
                             log_config=None, access_log=False, lifespan="off")
        self.server = uvicorn.Server(cfg)
        threading.Thread(target=self.server.run, daemon=True, name="oc11-https").start()
        threading.Thread(target=self.advertise, daemon=True, name="oc11-mdns").start()


def phone_app(hub):
    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)

    @app.post("/api/sync/pair")
    def pair(body: Pair):
        return hub.pair(body)

    @app.middleware("http")
    async def authorize(request: Request, call_next):
        if request.url.path == "/api/sync/pair":
            return await call_next(request)
        auth = request.headers.get("authorization", "")
        device = digest(auth[7:])
        run = request.headers.get("x-oc11-run", "")
        if (not auth.startswith("Bearer ") or device not in hub.devices
                or not re.fullmatch("[0-9a-f]{16}", run)):
            return Response(status_code=401)
        start = time.monotonic()
        status = 500
        try:
            response = await call_next(request)
            status = response.status_code
            response.headers["X-OC11-PC"] = hub.pc
            return response
        finally:
            route = request.scope.get("route")
            step = getattr(route, "name", "unknown")
            if (step == "transfer" and request.path_params.get("kind") in ("purchase", "stocktake", "transfer")
                    and request.path_params.get("operation") in ("send", "check")):
                step = request.path_params["kind"] + "/" + request.path_params["operation"]
            try:
                hub.record(run, device[:12], step, int((time.monotonic()-start)*1000),
                           status, getattr(request.state, "ack", None))
            except OSError:
                pass  # A full diagnostics disk must not turn a committed receipt into a failure.

    @app.get("/api/sync/identity")
    def identity_check():
        return {"pc": hub.pc}

    install_request_logging(app, android=True)
    app.include_router(data_router)
    return app


def local_only(request: Request):
    if (
        not request.client
        or request.client.host not in ("127.0.0.1", "::1")
        or not api_request_allowed(request)
    ):
        raise HTTPException(403, "Chỉ mở trên máy thu ngân.")


admin = APIRouter(prefix="/api/android", dependencies=[Depends(local_only)])
active = None


@admin.post("/{action}")
def control(action: str, request: Request, response: Response, identifier: str = ""):
    if action not in {"new", "status", "approve", "cancel", "revoke"}:
        raise HTTPException(404)
    if not active or not active.server or not active.server.started or active.server.should_exit:
        raise HTTPException(503, "HTTPS chưa chạy. Kiểm tra cổng 8443 và khởi động lại OC11.")
    response.headers["Cache-Control"] = "no-store"
    return active.command(action, identifier)


def start():
    global active
    if os.getenv("OC11_ANDROID_SYNC") == "1":
        try:
            active = Hub(get_data_dir() / "android-sync")
            active.serve()
        except Exception:
            logger.exception("Failed to start Android sync")
            active = None  # Leave POS available. Manager reports service unavailable.


def stop():
    global active
    if active:
        active.stop.set()
        if active.server:
            active.server.should_exit = True
        active = None

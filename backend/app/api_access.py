"""Request checks shared by the main HTTP API and cashier-only routes."""

import os
import re
from contextvars import ContextVar

from fastapi import Request

is_cashier = ContextVar("is_cashier", default=False)
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
_LAUNCHER_PATHS = {"/api/health", "/api/runtime"}


def _allowed_host(value: str) -> bool:
    # Match the whole Host field, including optional port and IPv6 brackets.
    match = re.fullmatch(
        r"(?:\[([0-9a-f]*:[0-9a-f:]+)\]|([a-z0-9._-]+))(?::([0-9]{1,5}))?",
        value.lower(),
    )
    if not match:
        return False
    ipv6, name, port = match.groups()
    if port and not 1 <= int(port) <= 65535:
        return False
    host = ipv6 or name
    if host in _LOOPBACK_HOSTS:
        return True
    return host in {item.strip().lower() for item in os.getenv("OC11_ALLOWED_HOSTS", "").split(",")}


def api_request_allowed(request: Request) -> bool:
    hosts = request.headers.getlist("host")
    if len(hosts) != 1 or not _allowed_host(hosts[0]):
        return False
    if request.scope["path"] in _LAUNCHER_PATHS:
        return True
    return (
        request.headers.getlist("x-oc11-local") == ["1"]
        and request.headers.getlist("sec-fetch-site") in ([], ["same-origin"])
    )

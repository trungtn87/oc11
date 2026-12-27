from time import monotonic
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .audit import channel
from .logging_setup import request_id, server_log

_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}


class RequestLogging:
    def __init__(self, app: ASGIApp, *, android: bool):
        self.android = android
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        identifier = uuid4().hex
        scope["oc11.request_id"] = identifier
        token = request_id.set(identifier)
        # Client hints are for display only. The dedicated phone listener knows its channel.
        values = Headers(scope=scope).getlist("x-oc11-channel")
        hint = values[0] if len(values) == 1 and values[0] in {"MANAGER", "POS", "ANDROID"} else "SYSTEM"
        source = channel.set("ANDROID" if self.android else hint)
        start = monotonic()
        status = 500

        async def send_response(message: Message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                MutableHeaders(scope=message)["X-Request-ID"] = identifier
            await send(message)

        failed = False
        try:
            await self.app(scope, receive, send_response)
        except Exception:
            failed = True
            raise
        finally:
            duration = monotonic() - start
            if failed or status >= 500 or duration > 2:
                # Only the router's template is safe, including for 404s and mounts.
                fields = {
                    "event": "request_exception" if failed else "http_error" if status >= 500 else "slow_request",
                    "method": scope["method"] if scope["method"] in _METHODS else "OTHER",
                    "route": getattr(scope.get("route"), "path", "<unmatched>"),
                    "status": status,
                    "duration_ms": round(duration * 1000, 2),
                }
                log = server_log.error if failed or status >= 500 else server_log.warning
                log(fields["event"], extra=fields, exc_info=failed)
            channel.reset(source)
            request_id.reset(token)


async def internal_error(request: Request, exc: Exception):
    # Starlette's outer error handler sends this response outside the middleware.
    identifier = request.scope["oc11.request_id"]
    return JSONResponse(
        {"detail": f"Lỗi hệ thống. Mã yêu cầu: {identifier}"},
        status_code=500, headers={"X-Request-ID": identifier},
    )


def install_request_logging(app: FastAPI, *, android: bool = False) -> None:
    app.add_middleware(RequestLogging, android=android)
    app.add_exception_handler(Exception, internal_error)

from __future__ import annotations

import logging
from pathlib import Path

from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from .config import get_settings
from .db import system_session
from .purchases_ai import router as bill_scan  # wise-plus: Ease My Bill bill scanning
from .ledger import router as ledger  # wise-plus: supplier dues
from .assistant import router as assistant  # wise-plus: owner keyword answers
from .whatsapp import router as whatsapp  # wise-plus: WhatsApp Cloud API
from .daily_sheet import router as daily_sheets  # wise-plus: daily cash sheets (from Ease My Bill)
from .stockplus import router as stockplus  # wise-plus: stock app extras (transfers, spot checks, profit, nightly)
from .routers import accounts, ads, roles, events, cash, dayclose, inventory, loyalty, offline, payments, sms, report_tables, bill_edits, auth, billing, menu, menu_import, orders, printing, public, qr, reports, tenant, users

logging.basicConfig(level=logging.INFO)
logging.getLogger("httpx").setLevel(logging.WARNING)   # its INFO lines carry full URLs, tokens included


def create_app() -> FastAPI:
    s = get_settings()
    if len(s.jwt_secret) < 32 or s.jwt_secret == "change-me-in-production":
        if s.otp_provider != "console":
            raise RuntimeError("Set WISE_JWT_SECRET to a random string of at least 32 characters")
        logging.getLogger("wise").warning("Using an insecure development JWT secret")
    app = FastAPI(title="Wise POS API", version="0.1.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[o.strip() for o in s.cors_origins.split(",") if o.strip()],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    from .activity import install as _activity
    _activity(app)          # every change by a signed-in person goes in the activity log
    from .ai_usage import install as _ai_usage
    _ai_usage(app)          # what each AI read costs, per restaurant

    @app.exception_handler(IntegrityError)
    async def integrity_error(_: Request, exc: IntegrityError) -> JSONResponse:
        msg = str(exc.orig).lower() if exc.orig else ""
        detail = "That conflicts with an existing record"
        if "unique" in msg or "duplicate" in msg:
            detail = "That name or code is already used"
        elif "foreign key" in msg:
            detail = "A linked record doesn't exist"
        elif "check constraint" in msg:
            detail = "A value is out of the allowed range"
        return JSONResponse({"detail": detail}, status_code=status.HTTP_409_CONFLICT)

    from fastapi import Depends

    from .modules import guard
    # wise-plus: each service's endpoints answer only for businesses that switched it on (app/modules.py)
    pos, stock_or_bills = [Depends(guard("pos"))], [Depends(guard("stock", "bills"))]
    from .billing import router as plans   # wise-plus subscriptions (not routers.billing, the POS bills)
    from .custwa import router as custfb
    from .tableqr import router as tableqr
    from .banking import router as banks
    from .creditnotes import router as creditnotes
    from . import exports, tenant_backup
    from .offers import router as offers
    from .expenses import router as petty
    from .billing import admin_auth, platform
    from .whatsapp import connect as waconnect
    from .growth import router as growth
    from .push import router as push
    from . import activity
    from .posimport import router as posimport
    from .staff import router as staff
    from .daily_sheet import vijay_ras
    from .vouchers import router as vouchers
    from .invoicing import router as invoicing
    from .stockplus import prices, lots
    from . import attention, dues
    routes = [(tableqr.router, [Depends(guard("pos"))]), (custfb.router, [Depends(guard("pos"))]), (plans.router, []), (plans.public, []), (stockplus.router, [Depends(guard("stock"))]), (stockplus.alerts, []), (bill_scan.router, [Depends(guard("bills"))]),
              (ledger.router, [Depends(guard("bills"))]), (daily_sheets.router, [Depends(guard("sheets"))]),
              (inventory.router, stock_or_bills), (orders.router, pos), (billing.router, pos), (bill_edits.router, pos), (qr.router, pos),
              (printing.router, pos), (cash.router, pos), (dayclose.router, pos), (payments.router, pos), (loyalty.router, pos),
              (offline.router, pos), (ads.router, pos), (banks.router, []), (creditnotes.router, []), (exports.router, []), (tenant_backup.router, []), (offers.router, []), (offers.public, []), (offers.pay_public, []), (petty.router, []), (platform.router, []), (admin_auth.router, []), (waconnect.router, []), (growth.public, []), (growth.router, []), (push.router, []), (activity.router, []), (posimport.router, []), (staff.router, [Depends(guard("staff"))]), (vijay_ras.router, [Depends(guard("sheets"))]), (vouchers.router, []), (invoicing.router, [Depends(guard("invoices"))]), (invoicing.public, []), (prices.router, stock_or_bills), (lots.router, [Depends(guard("stock"))]), (attention.router, []), (dues.router, pos)]
    routes += [(r, []) for r in (assistant.router, whatsapp.router, public.router, auth.router, tenant.router, users.router, menu.router,
                                 menu_import.router, reports.router, report_tables.router, sms.router, events.router, accounts.router, roles.router)]
    for r, deps in routes:
        app.include_router(r, prefix="/api", dependencies=deps)

    Path(s.upload_dir).mkdir(parents=True, exist_ok=True)
    # Only logos and screen pictures (/uploads/<tenant id>/<file>) are public. Bill photos, daily sheets, bank
    # statements and exports live in sub-folders of the same directory and are never served from here.
    from fastapi import HTTPException as _HTTPException
    from fastapi.responses import FileResponse as _FileResponse
    import re as _re

    @app.get("/uploads/{tenant_dir}/{name}", include_in_schema=False)
    def public_upload(tenant_dir: str, name: str):
        if not _re.fullmatch(r"[0-9a-f-]{36}", tenant_dir) or not _re.fullmatch(r"[A-Za-z0-9._-]{1,120}", name) or name.startswith("."):
            raise _HTTPException(404, "Not found")
        p = Path(s.upload_dir) / tenant_dir / name
        if not p.is_file():
            raise _HTTPException(404, "Not found")
        return _FileResponse(p, headers={"Cache-Control": "public, max-age=86400"})

    from .services import events as live
    live.install()  # NOTIFY screens on every committed change
    if s.live_updates:
        @app.on_event("startup")
        def _live() -> None:
            live.start_listener()

    if s.sms_worker:
        from .services.sms import start_worker

        @app.on_event("startup")
        def _sms_worker() -> None:
            from .services.alerts import box_was_off
            try:
                box_was_off()
            except Exception:  # noqa: BLE001  (database not ready yet: nothing to report)
                pass
            start_worker()

    @app.get("/api/health")
    def health() -> JSONResponse:
        """Used by the Wise Box health check and Docker: the API is up and the database answers."""
        try:
            with system_session() as db:
                db.execute(text("select 1"))
        except Exception:  # noqa: BLE001
            return JSONResponse({"ok": False, "db": False}, status_code=503)
        return JSONResponse({"ok": True, "db": True})

    @app.get("/api/health/whatsapp")
    def health_whatsapp() -> JSONResponse:
        """wise-plus: is WhatsApp sending? Only yes/no and counts: the server's nightly check emails you when it's no."""
        from .whatsapp.health import status as wa_status
        try:
            st = wa_status()
        except Exception:  # noqa: BLE001
            return JSONResponse({"ok": False}, status_code=503)
        body = {"ok": st["ok"], "configured": st["configured"], "day": st["day"]}
        return JSONResponse(body, status_code=200 if st["ok"] or not st["configured"] else 503)

    @app.get("/api/public/config")
    def public_config() -> dict:
        return {"customer_url": s.customer_url.rstrip("/") or None}

    @app.on_event("startup")
    async def _nightly() -> None:   # wise-plus: nightly WhatsApp summary
        import asyncio
        from .stockplus.nightly import scheduler
        app.state.nightly = asyncio.create_task(scheduler())
        from .custwa.service import sender
        app.state.custwa = asyncio.create_task(sender())   # wise-plus: customers' WhatsApp bills

    return app


app = create_app()

"""Recipe newsletter: double opt-in signup, confirm, one-click unsubscribe, and a
moderator-only send of a recipe announcement.

Public endpoints never reveal whether an address is on the list: subscribe always
answers 202 the same way, whatever the address's state. Confirm and unsubscribe
are POSTs keyed by the secret token in the emailed link (the site's
/newsletter/confirm/ and /newsletter/unsubscribe/ pages POST it). A GET would let
mail scanners that pre-fetch links confirm or unsubscribe people by accident.
"""

import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app import mailer
from app.auth import require_moderator
from app.config import Settings, get_settings
from app.db import get_session
from app.models import NewsletterSend, Recipe, Subscriber
from app.ratelimit import limiter
from app.schemas import NewsletterOverview, NewsletterSendWrite, SubscribeWrite

router = APIRouter(tags=["newsletter"])
_settings = get_settings()

# A pending address gets at most one confirmation email per hour, however many
# times the form is submitted for it, so the form can't be used to flood someone.
CONFIRM_RESEND_AFTER = timedelta(hours=1)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(dt: datetime | None) -> datetime | None:
    # SQLite hands back naive datetimes even for timezone=True columns.
    return dt.replace(tzinfo=timezone.utc) if dt is not None and dt.tzinfo is None else dt


def _token() -> str:
    return secrets.token_urlsafe(24)


async def _by_token(session: AsyncSession, token: str) -> Subscriber | None:
    return (await session.execute(select(Subscriber).where(Subscriber.token == token))).scalar_one_or_none()


@router.post("/newsletter/subscribe", status_code=status.HTTP_202_ACCEPTED)
@limiter.limit(_settings.rate_limit_post)
async def subscribe(
    request: Request,
    payload: SubscribeWrite,
    session: AsyncSession = Depends(get_session),
    settings: Settings = Depends(get_settings),
):
    accepted = {"status": "check-your-email"}
    if payload.hp:
        return accepted
    email = payload.email.strip().lower()
    now = _now()

    sub = (await session.execute(select(Subscriber).where(Subscriber.email == email))).scalar_one_or_none()
    if sub is None:
        sub = Subscriber(email=email, status="pending", token=_token())
        session.add(sub)
    elif sub.status == "confirmed":
        return accepted  # already on the list; say nothing different, send nothing
    elif sub.status == "unsubscribed":
        sub.status, sub.token = "pending", _token()
    elif sub.confirm_sent_at and now - _aware(sub.confirm_sent_at) < CONFIRM_RESEND_AFTER:
        return accepted  # pending, and a confirmation went out recently

    sub.confirm_sent_at = now
    try:
        await session.commit()
    except IntegrityError:  # the same address submitted twice at once
        await session.rollback()
        return accepted
    await run_in_threadpool(mailer.confirm_subscription, settings, to=sub.email, token=sub.token)
    return accepted


@router.post("/newsletter/confirm")
@limiter.limit(_settings.rate_limit_post)
async def confirm(request: Request, token: str = Query(min_length=16, max_length=64),
                  session: AsyncSession = Depends(get_session)):
    sub = await _by_token(session, token)
    if sub is None or sub.status == "unsubscribed":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "This confirmation link is no longer valid.")
    if sub.status == "pending":
        sub.status, sub.confirmed_at = "confirmed", _now()
        await session.commit()
    return {"status": "confirmed"}


# Not rate-limited: RFC 8058 one-click requests come from the mail provider's
# servers (many users behind few IPs), and the 192-bit token can't be guessed.
# The provider POSTs "List-Unsubscribe=One-Click" as a form body; it's ignored.
@router.post("/newsletter/unsubscribe")
async def unsubscribe(token: str = Query(min_length=16, max_length=64),
                      session: AsyncSession = Depends(get_session)):
    sub = await _by_token(session, token)
    # Unknown token: answer the same as success. There's nothing to undo, and a
    # mail client retrying a one-click unsubscribe shouldn't see an error.
    if sub is not None and sub.status != "unsubscribed":
        sub.status, sub.unsubscribed_at = "unsubscribed", _now()
        await session.commit()
    return {"status": "unsubscribed"}


# --- Moderator ---------------------------------------------------------------


@router.get("/admin/newsletter", response_model=NewsletterOverview, dependencies=[Depends(require_moderator)])
async def overview(session: AsyncSession = Depends(get_session), settings: Settings = Depends(get_settings)):
    counts = dict((await session.execute(
        select(Subscriber.status, func.count()).group_by(Subscriber.status))).all())
    subs = (await session.execute(select(Subscriber).order_by(Subscriber.created_at.desc()))).scalars().all()
    sends = (await session.execute(
        select(NewsletterSend).order_by(NewsletterSend.sent_at.desc()).limit(50))).scalars().all()
    return {
        "email_enabled": mailer.enabled(settings),
        "counts": {k: counts.get(k, 0) for k in ("pending", "confirmed", "unsubscribed")},
        "subscribers": list(subs),
        "sends": list(sends),
    }


@router.post("/admin/newsletter/send", dependencies=[Depends(require_moderator)])
async def send(payload: NewsletterSendWrite, session: AsyncSession = Depends(get_session),
               settings: Settings = Depends(get_settings)):
    if not mailer.enabled(settings):
        raise HTTPException(status.HTTP_409_CONFLICT, "Email isn't configured in this environment.")
    recipe = (await session.execute(select(Recipe).where(Recipe.slug == payload.recipe_slug))).scalar_one_or_none()
    if recipe is None or not recipe.published:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No published recipe with that slug.")
    content = {"title": recipe.title, "slug": recipe.slug, "summary": recipe.summary,
               "hero_image_url": recipe.hero_image_url}

    if payload.test_to:
        ok = await run_in_threadpool(mailer.recipe_announcement, settings, to=payload.test_to,
                                     token="test-send-no-subscriber", **content)
        return {"test": True, "sent": int(ok), "failed": int(not ok)}

    if not payload.force:
        prior = (await session.execute(select(NewsletterSend).where(
            NewsletterSend.recipe_slug == recipe.slug).order_by(NewsletterSend.sent_at.desc()))).scalars().first()
        if prior is not None:
            when = _aware(prior.sent_at).strftime("%b %-d, %Y")
            raise HTTPException(status.HTTP_409_CONFLICT,
                                f"This recipe was already sent on {when}. Tick “send again” to resend.")

    recipients = [(s.email, s.token) for s in (await session.execute(
        select(Subscriber).where(Subscriber.status == "confirmed"))).scalars()]
    if not recipients:
        raise HTTPException(status.HTTP_409_CONFLICT, "There are no confirmed subscribers yet.")
    sent, failed = await run_in_threadpool(mailer.send_recipe_to_all, settings, recipients, **content)
    session.add(NewsletterSend(recipe_slug=recipe.slug, subject=f"New recipe: {recipe.title}",
                               sent_count=sent, failed_count=failed))
    await session.commit()
    return {"test": False, "sent": sent, "failed": failed}

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update

from app import mailer
from app.config import get_settings
from app.db import engine
from app.main import app
from app.models import Subscriber
from tests.conftest import auth, make_token

MOD = lambda: make_token(sub="mod", name="Mod", groups=["moderators"])  # noqa: E731

RECIPE = {
    "slug": "pan-con-tomate", "title": "Pan con Tomate",
    "summary": "The *simplest* good thing. See [my notes](https://example.com).",
    "ingredients": ["bread", "tomato"], "steps": ["Toast", "Rub"], "published": True,
}


class FakeSES:
    def __init__(self):
        self.sent = []
        self.fail_for = set()

    def send_email(self, **kw):
        to = kw["Destination"]["ToAddresses"][0]
        if to in self.fail_for:
            raise RuntimeError("MessageRejected")
        self.sent.append(kw)

    def to(self, addr):
        return [m for m in self.sent if m["Destination"]["ToAddresses"] == [addr]]


@pytest.fixture
def ses(monkeypatch):
    """Email on, with SES replaced by a recorder."""
    fake = FakeSES()
    settings = get_settings().model_copy(update={
        "ses_from_address": "recipes@cohns.net", "ses_configuration_set": "comments-test",
        "site_origin": "https://site.test", "public_api_url": "https://api.test",
    })
    app.dependency_overrides[get_settings] = lambda: settings
    monkeypatch.setattr(mailer, "_ses", lambda s: fake)
    monkeypatch.setattr(mailer.time, "sleep", lambda s: None)
    yield fake
    app.dependency_overrides.pop(get_settings, None)


def _token_from(msg) -> str:
    text = msg["Content"]["Simple"]["Body"]["Text"]["Data"]
    return text.split("?t=")[1].split()[0]


async def _sub(client, email):
    return await client.post("/newsletter/subscribe", json={"email": email})


async def _row(email):
    async with engine.connect() as conn:
        return (await conn.execute(select(Subscriber).where(Subscriber.email == email))).one()


# --- signup, confirm, unsubscribe -------------------------------------------


async def test_subscribe_sends_confirmation_and_confirm_link_works(client, ses):
    r = await _sub(client, "Ann@Example.com")
    assert r.status_code == 202 and r.json() == {"status": "check-your-email"}
    [msg] = ses.to("ann@example.com")  # stored and mailed lowercased
    assert msg["FromEmailAddress"] == '"cohns.net" <recipes@cohns.net>'
    assert msg["ConfigurationSetName"] == "comments-test"
    assert "https://site.test/newsletter/confirm/?t=" in msg["Content"]["Simple"]["Body"]["Text"]["Data"]
    assert "Headers" not in msg["Content"]["Simple"]  # transactional: no List-Unsubscribe
    assert (await _row("ann@example.com")).status == "pending"

    r = await client.post("/newsletter/confirm", params={"token": _token_from(msg)})
    assert r.status_code == 200
    assert (await _row("ann@example.com")).status == "confirmed"


async def test_subscribe_answers_the_same_whatever_the_state(client, ses):
    await _sub(client, "ann@example.com")
    await client.post("/newsletter/confirm", params={"token": _token_from(ses.sent[0])})
    r = await _sub(client, "ann@example.com")  # already confirmed
    assert r.status_code == 202 and r.json() == {"status": "check-your-email"}
    assert len(ses.sent) == 1  # nothing new mailed


async def test_pending_resend_is_throttled(client, ses):
    await _sub(client, "ann@example.com")
    await _sub(client, "ann@example.com")
    assert len(ses.sent) == 1
    # An hour later a resend is allowed (same token: the first link still works).
    async with engine.begin() as conn:
        await conn.execute(update(Subscriber).values(
            confirm_sent_at=datetime.now(timezone.utc) - timedelta(hours=2)))
    await _sub(client, "ann@example.com")
    assert len(ses.sent) == 2 and _token_from(ses.sent[0]) == _token_from(ses.sent[1])


async def test_honeypot_is_silently_dropped(client, ses):
    r = await client.post("/newsletter/subscribe", json={"email": "bot@example.com", "hp": "x"})
    assert r.status_code == 202 and ses.sent == []


async def test_bad_email_is_rejected(client, ses):
    assert (await _sub(client, "not-an-email")).status_code == 422


async def test_unsubscribe_and_resubscribe_rotates_the_token(client, ses):
    await _sub(client, "ann@example.com")
    old = _token_from(ses.sent[0])
    await client.post("/newsletter/confirm", params={"token": old})

    # RFC 8058 one-click: a form body, token in the URL.
    r = await client.post("/newsletter/unsubscribe", params={"token": old},
                          content="List-Unsubscribe=One-Click",
                          headers={"Content-Type": "application/x-www-form-urlencoded"})
    assert r.status_code == 200
    assert (await _row("ann@example.com")).status == "unsubscribed"
    # Repeating it, or an unknown token, is still a quiet success.
    assert (await client.post("/newsletter/unsubscribe", params={"token": old})).status_code == 200
    assert (await client.post("/newsletter/unsubscribe", params={"token": "x" * 32})).status_code == 200

    # The old confirm link can't re-add them; a new signup needs a new confirmation.
    assert (await client.post("/newsletter/confirm", params={"token": old})).status_code == 404
    await _sub(client, "ann@example.com")
    new = _token_from(ses.sent[-1])
    assert new != old and (await _row("ann@example.com")).status == "pending"


async def test_works_with_email_off(client):
    # No SES configured (local/dev): the signup persists, nothing is sent, no error.
    assert (await _sub(client, "ann@example.com")).status_code == 202
    assert (await _row("ann@example.com")).status == "pending"


# --- moderator send ----------------------------------------------------------


async def _confirmed(client, ses, email):
    await _sub(client, email)
    await client.post("/newsletter/confirm", params={"token": _token_from(ses.to(email)[-1])})


async def test_send_is_moderator_only(client, ses):
    body = {"recipe_slug": "pan-con-tomate"}
    assert (await client.post("/admin/newsletter/send", json=body)).status_code == 401
    assert (await client.post("/admin/newsletter/send", json=body,
                              headers=auth(make_token()))).status_code == 403
    assert (await client.get("/admin/newsletter", headers=auth(make_token()))).status_code == 403


async def test_send_mails_confirmed_only_with_one_click_unsubscribe(client, ses):
    await client.post("/recipes", json=RECIPE, headers=auth(MOD()))
    await _confirmed(client, ses, "ann@example.com")
    await _confirmed(client, ses, "bob@example.com")
    await _sub(client, "pending@example.com")
    ses.sent.clear()

    r = await client.post("/admin/newsletter/send", json={"recipe_slug": "pan-con-tomate"}, headers=auth(MOD()))
    assert r.status_code == 200 and r.json() == {"test": False, "sent": 2, "failed": 0}
    assert sorted(m["Destination"]["ToAddresses"][0] for m in ses.sent) == ["ann@example.com", "bob@example.com"]

    msg = ses.to("ann@example.com")[0]
    simple = msg["Content"]["Simple"]
    assert simple["Subject"]["Data"] == "New recipe: Pan con Tomate"
    text = simple["Body"]["Text"]["Data"]
    assert "The simplest good thing. See my notes." in text  # markdown flattened
    assert "https://site.test/recipes/pan-con-tomate/" in text
    headers = {h["Name"]: h["Value"] for h in simple["Headers"]}
    token = (await _row("ann@example.com")).token
    assert headers["List-Unsubscribe"] == f"<https://api.test/newsletter/unsubscribe?token={token}>"
    assert headers["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"

    # The same recipe again is refused unless forced.
    r = await client.post("/admin/newsletter/send", json={"recipe_slug": "pan-con-tomate"}, headers=auth(MOD()))
    assert r.status_code == 409 and "already sent" in r.json()["detail"]
    r = await client.post("/admin/newsletter/send", json={"recipe_slug": "pan-con-tomate", "force": True},
                          headers=auth(MOD()))
    assert r.status_code == 200

    o = (await client.get("/admin/newsletter", headers=auth(MOD()))).json()
    assert o["email_enabled"] is True
    assert o["counts"] == {"pending": 1, "confirmed": 2, "unsubscribed": 0}
    assert [s["sent_count"] for s in o["sends"]] == [2, 2]


async def test_send_counts_failures(client, ses):
    await client.post("/recipes", json=RECIPE, headers=auth(MOD()))
    await _confirmed(client, ses, "ann@example.com")
    await _confirmed(client, ses, "bad@example.com")
    ses.fail_for.add("bad@example.com")
    r = await client.post("/admin/newsletter/send", json={"recipe_slug": "pan-con-tomate"}, headers=auth(MOD()))
    assert r.json() == {"test": False, "sent": 1, "failed": 1}


async def test_test_send_goes_to_one_address_and_records_nothing(client, ses):
    await client.post("/recipes", json=RECIPE, headers=auth(MOD()))
    r = await client.post("/admin/newsletter/send", headers=auth(MOD()),
                          json={"recipe_slug": "pan-con-tomate", "test_to": "me@example.com"})
    assert r.json() == {"test": True, "sent": 1, "failed": 0}
    assert len(ses.to("me@example.com")) == 1
    assert (await client.get("/admin/newsletter", headers=auth(MOD()))).json()["sends"] == []


async def test_send_refuses_drafts_unknown_and_empty_list(client, ses):
    await client.post("/recipes", json={**RECIPE, "slug": "draft", "published": False}, headers=auth(MOD()))
    await client.post("/recipes", json=RECIPE, headers=auth(MOD()))
    for slug in ("draft", "nope"):
        r = await client.post("/admin/newsletter/send", json={"recipe_slug": slug}, headers=auth(MOD()))
        assert r.status_code == 404
    r = await client.post("/admin/newsletter/send", json={"recipe_slug": "pan-con-tomate"}, headers=auth(MOD()))
    assert r.status_code == 409 and "no confirmed subscribers" in r.json()["detail"]


async def test_send_with_email_off_is_a_clear_409(client):
    r = await client.post("/admin/newsletter/send", json={"recipe_slug": "x"}, headers=auth(MOD()))
    assert r.status_code == 409 and "isn't configured" in r.json()["detail"]


# --- class confirmations -------------------------------------------------------


async def test_class_signup_and_request_email_the_person(client, ses):
    r = await client.post("/admin/classes", json={"slug": "paella", "title": "Paella", "published": True},
                          headers=auth(MOD()))
    cid = r.json()["id"]
    starts = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()
    s = (await client.post(f"/admin/classes/{cid}/sessions", json={"starts_at": starts, "capacity": 2},
                           headers=auth(MOD()))).json()

    await client.post(f"/classes/paella/sessions/{s['id']}/signup",
                      json={"name": "Ann", "email": "ann@example.com", "party_size": 2})
    await client.post(f"/classes/paella/sessions/{s['id']}/signup",
                      json={"name": "Bob", "email": "bob@example.com"})
    await client.post("/classes/paella/request", json={"name": "Cy", "email": "cy@example.com"})

    assert ses.to("ann@example.com")[0]["Content"]["Simple"]["Subject"]["Data"] == "You’re signed up: Paella"
    bob = ses.to("bob@example.com")[0]["Content"]["Simple"]
    assert bob["Subject"]["Data"] == "Waitlisted: Paella" and "waitlist" in bob["Body"]["Text"]["Data"]
    assert ses.to("cy@example.com")[0]["Content"]["Simple"]["Subject"]["Data"] == "Got your request: Paella"


async def test_class_signup_succeeds_when_ses_rejects(client, ses):
    r = await client.post("/admin/classes", json={"slug": "paella", "title": "Paella", "published": True},
                          headers=auth(MOD()))
    starts = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()
    s = (await client.post(f"/admin/classes/{r.json()['id']}/sessions", json={"starts_at": starts},
                           headers=auth(MOD()))).json()
    ses.fail_for.add("ann@example.com")  # e.g. sandbox: unverified recipient
    r = await client.post(f"/classes/paella/sessions/{s['id']}/signup", json={"name": "Ann", "email": "ann@example.com"})
    assert r.status_code == 202 and r.json() == {"status": "registered"}

"""Outbound email through Amazon SES (v2), plus the messages the API sends.

`send()` returns False, without raising, when email is off (no from-address
configured) or SES refuses the message. Callers treat email as best-effort: a
class signup or newsletter subscription has already been saved by the time
anything is mailed, and a failed send must never turn that into an error.

Everything here is synchronous (boto3); routers call it via run_in_threadpool.
"""

import html
import logging
import re
import time

log = logging.getLogger(__name__)

_client = None


def enabled(settings) -> bool:
    return bool(settings.ses_from_address)


def _ses(settings):
    global _client
    if _client is None:
        import boto3
        from botocore.config import Config

        # "standard" retries back off on SES throttling (the sandbox allows 1/s).
        _client = boto3.client("sesv2", region_name=settings.aws_region,
                               config=Config(retries={"mode": "standard", "max_attempts": 5}))
    return _client


def send(settings, *, to: str, subject: str, text: str, html_body: str | None = None,
         headers: dict[str, str] | None = None) -> bool:
    if not enabled(settings):
        return False
    body = {"Text": {"Data": text, "Charset": "UTF-8"}}
    if html_body:
        body["Html"] = {"Data": html_body, "Charset": "UTF-8"}
    simple = {"Subject": {"Data": subject, "Charset": "UTF-8"}, "Body": body}
    if headers:
        simple["Headers"] = [{"Name": k, "Value": v} for k, v in headers.items()]
    kwargs = {
        "FromEmailAddress": f'"{settings.ses_from_name}" <{settings.ses_from_address}>',
        "Destination": {"ToAddresses": [to]},
        "Content": {"Simple": simple},
    }
    if settings.ses_configuration_set:
        kwargs["ConfigurationSetName"] = settings.ses_configuration_set
    try:
        _ses(settings).send_email(**kwargs)
        return True
    except Exception as e:  # noqa: BLE001 — best-effort by design; see module docstring
        # Log the error class and SES's message, not the recipient address.
        log.warning("SES send failed (%s): %s", type(e).__name__, e)
        return False


# --- Messages ----------------------------------------------------------------

_MD_LINK = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_MD_MARKS = re.compile(r"[*_`#>]+")


def plain(md: str | None) -> str:
    """Markdown summary -> plain text: keep link text, drop emphasis marks."""
    if not md:
        return ""
    return _MD_MARKS.sub("", _MD_LINK.sub(r"\1", md)).strip()


def _wrap_html(inner: str, footer: str = "") -> str:
    foot = f'<p style="color:#777;font-size:13px;margin-top:32px">{footer}</p>' if footer else ""
    return (
        '<!doctype html><html><body style="margin:0;background:#faf6ee">'
        '<div style="max-width:560px;margin:0 auto;padding:24px;font:16px/1.5 Georgia,serif;color:#2b2b2b">'
        f"{inner}{foot}</div></body></html>"
    )


def confirm_subscription(settings, *, to: str, token: str) -> bool:
    url = f"{settings.site_origin}/newsletter/confirm/?t={token}"
    text = (
        "Someone, hopefully you, asked to get new recipes from steve.cohns.net by email.\n\n"
        f"Confirm here: {url}\n\n"
        "If that wasn't you, ignore this message. You won't be added, and you won't hear from us again.\n"
    )
    inner = (
        "<p>Someone, hopefully you, asked to get new recipes from steve.cohns.net by email.</p>"
        f'<p><a href="{html.escape(url)}" style="color:#9a3412">Confirm your subscription</a></p>'
        "<p>If that wasn't you, ignore this message. You won't be added, and you won't hear from us again.</p>"
    )
    return send(settings, to=to, subject="Confirm your subscription to cohns.net recipes",
                text=text, html_body=_wrap_html(inner))


def _unsubscribe_headers(settings, token: str) -> dict[str, str]:
    # RFC 8058 one-click: the mail client POSTs "List-Unsubscribe=One-Click" to this
    # URL itself, with no page in between. Gmail and Yahoo require it for bulk mail.
    return {
        "List-Unsubscribe": f"<{settings.public_api_url}/newsletter/unsubscribe?token={token}>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    }


def recipe_announcement(settings, *, to: str, token: str, title: str, slug: str,
                        summary: str | None, hero_image_url: str | None) -> bool:
    link = f"{settings.site_origin}/recipes/{slug}/"
    unsub = f"{settings.site_origin}/newsletter/unsubscribe/?t={token}"
    blurb = plain(summary)
    text = f"{title}\n\n" + (f"{blurb}\n\n" if blurb else "") + f"Get the recipe: {link}\n\n" + (
        "--\nYou're getting this because you subscribed to new recipes at steve.cohns.net.\n"
        f"Unsubscribe: {unsub}\n"
    )
    img = (f'<a href="{html.escape(link)}"><img src="{html.escape(hero_image_url)}" alt="" '
           'style="width:100%;height:auto;border-radius:8px"></a>') if hero_image_url else ""
    inner = (
        f'{img}<h1 style="font-size:26px;margin:20px 0 8px">{html.escape(title)}</h1>'
        + (f"<p>{html.escape(blurb)}</p>" if blurb else "")
        + f'<p><a href="{html.escape(link)}" style="color:#9a3412;font-weight:bold">Get the recipe →</a></p>'
    )
    footer = ("You're getting this because you subscribed to new recipes at steve.cohns.net. "
              f'<a href="{html.escape(unsub)}" style="color:#777">Unsubscribe</a>')
    return send(settings, to=to, subject=f"New recipe: {title}", text=text,
                html_body=_wrap_html(inner, footer), headers=_unsubscribe_headers(settings, token))


def send_recipe_to_all(settings, recipients: list[tuple[str, str]], **recipe) -> tuple[int, int]:
    """Mail one recipe to every (email, token). Paced well under SES's production
    rate (14/s) so a list of a few hundred finishes inside the ALB's 60 s timeout."""
    sent = failed = 0
    for email, token in recipients:
        if recipe_announcement(settings, to=email, token=token, **recipe):
            sent += 1
        else:
            failed += 1
        time.sleep(0.1)
    return sent, failed


def class_signup_confirmation(settings, *, to: str, name: str, class_title: str, when: str,
                              party_size: int, status: str) -> bool:
    waitlisted = status == "waitlisted"
    subject = f"{'Waitlisted' if waitlisted else 'You’re signed up'}: {class_title}"
    lead = (f"The session is full, so you're on the waitlist for {class_title}. "
            "I'll email you if a spot opens up."
            if waitlisted else f"You're signed up for {class_title}.")
    seats = f"{party_size} {'person' if party_size == 1 else 'people'}"
    text = (f"Hi {name},\n\n{lead}\n\nWhen: {when}\nParty: {seats}\n\n"
            "Need to change or cancel? Just reply to this email.\n\n— Steve\n")
    inner = (f"<p>Hi {html.escape(name)},</p><p>{html.escape(lead)}</p>"
             f"<p><strong>When:</strong> {html.escape(when)}<br><strong>Party:</strong> {seats}</p>"
             "<p>Need to change or cancel? Just reply to this email.</p><p>— Steve</p>")
    return send(settings, to=to, subject=subject, text=text, html_body=_wrap_html(inner))


def class_request_confirmation(settings, *, to: str, name: str, class_title: str | None) -> bool:
    what = class_title or "a class"
    text = (f"Hi {name},\n\nThanks, I got your request for {what}. "
            "I'll get back to you at this address.\n\n— Steve\n")
    inner = (f"<p>Hi {html.escape(name)},</p><p>Thanks, I got your request for {html.escape(what)}. "
             "I'll get back to you at this address.</p><p>— Steve</p>")
    return send(settings, to=to, subject=f"Got your request: {what}", text=text, html_body=_wrap_html(inner))

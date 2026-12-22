#!/usr/bin/env python3
"""The Google rail, in the language its libraries live in — a worker, not a cell.

Reads one day of calendar and a slice of unread mail, READ-ONLY, and returns data. It gets no wire,
no registry, no journal: one JSON line in on stdin, one out on stdout. Anything a human should read
goes to stderr, because stdout is the protocol.

The scopes are readonly and that is a ceiling, not a default: this worker cannot send, delete or
accept anything, and it should stay that way. The mailbox is untrusted input — subjects are copied,
never interpreted.
"""
import json
import os
import sys
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo


def answer(**kw):
    print(json.dumps(kw))
    sys.exit(0)


def fail(message, needs_human=False):
    answer(ok=False, needsHuman=needs_human, error=message)


def day_window(day, zone):
    """Midnight to midnight on the owner's clock. Two midnights, not one plus 24 hours: twice a year the day is 23 or 25."""
    first = date.fromisoformat(day)
    return datetime.combine(first, time(), zone), datetime.combine(first + timedelta(days=1), time(), zone)


def main():
    req = json.loads(sys.stdin.read())
    # config comes from the manifest's four config layers, input from the envelope payload.
    # v2 passed everything through input because cycle() assembled it by hand; layer 2 now hands the
    # worker both, and the distinction is worth keeping: config is how this deployment is set up,
    # input is what this particular tick asked for.
    cfg = req.get("config", {})
    inp = req.get("input", {})
    zone = ZoneInfo(cfg.get("timezone") or "UTC")  # the organism's clock, config/organism.json

    # The offline path. Not a mock inside the code — a file this deployment points at, read through
    # the same protocol, so the suite exercises the real stdin/stdout contract without an account.
    # A cell that can only be run by whoever owns the credentials is a cell nobody else can maintain.
    fixture = cfg.get("fixture")
    if fixture:
        if not os.path.exists(fixture):
            fail(f"config.fixture points at nothing: {fixture}")
        with open(fixture, encoding="utf-8") as fh:
            data = json.load(fh)
        data.setdefault("date", inp.get("date") or datetime.now(zone).date().isoformat())
        data.setdefault("notCovered", [])
        data["counts"] = {"meetings": len(data.get("meetings", [])), "mail": len(data.get("mail", []))}
        answer(ok=True, output=data)

    creds_dir = os.path.expanduser(cfg.get("credentialsDir") or "")
    if not creds_dir:
        fail("config.credentialsDir is missing — it is declared in [health].config, so health should have caught this")

    token_path = os.path.join(creds_dir, cfg.get("tokenFile", "credentials.json"))
    if not os.path.exists(token_path):
        # A missing token is a HUMAN-ONLY input: nothing this worker can do fixes it, and answering
        # "failed" would send the runtime into a pointless retry loop.
        fail(f"no Google token at {token_path} — complete the OAuth flow once, then re-run", needs_human=True)

    try:
        from google.oauth2.credentials import Credentials
        from googleapiclient.discovery import build
    except ImportError as exc:
        fail(f"python client libraries unavailable: {exc}")

    creds = Credentials.from_authorized_user_file(token_path)
    day = inp.get("date") or datetime.now(zone).date().isoformat()
    start, end = day_window(day, zone)

    calendar_items, mail_items, notes = [], [], []

    try:
        cal = build("calendar", "v3", credentials=creds, cache_discovery=False)
        events = (
            cal.events()
            .list(
                calendarId=cfg.get("calendarId", "primary"),
                timeMin=start.isoformat(),
                timeMax=end.isoformat(),
                singleEvents=True,
                orderBy="startTime",
            )
            .execute()
            .get("items", [])
        )
        for ev in events:
            starts = ev.get("start", {})
            calendar_items.append(
                {
                    "start": starts.get("dateTime") or starts.get("date"),
                    "allDay": "date" in starts,
                    "title": ev.get("summary", "(no title)"),
                    "attendees": [a.get("email", "") for a in ev.get("attendees", [])][:8],
                    "location": ev.get("location"),
                }
            )
    except Exception as exc:  # a calendar we cannot read is REPORTED, never silently empty
        notes.append(f"calendar unavailable: {exc}")

    try:
        gmail = build("gmail", "v1", credentials=creds, cache_discovery=False)
        listed = (
            gmail.users()
            .messages()
            .list(userId="me", q=cfg.get("mailQuery", "is:unread"), maxResults=int(cfg.get("maxMail", 15)))
            .execute()
            .get("messages", [])
        )
        for ref in listed:
            msg = (
                gmail.users()
                .messages()
                .get(userId="me", id=ref["id"], format="metadata", metadataHeaders=["From", "Subject", "Date"])
                .execute()
            )
            headers = {h["name"]: h["value"] for h in msg.get("payload", {}).get("headers", [])}
            # headers only: the brief needs who and what about, never the body
            mail_items.append(
                {
                    "from": headers.get("From", "(unknown)"),
                    "subject": headers.get("Subject", "(no subject)"),
                    "date": headers.get("Date"),
                }
            )
    except Exception as exc:
        notes.append(f"mail unavailable: {exc}")

    if notes and not calendar_items and not mail_items:
        fail("; ".join(notes))

    answer(
        ok=True,
        output={
            "date": day,
            "meetings": calendar_items,
            "mail": mail_items,
            "notCovered": notes,
            "counts": {"meetings": len(calendar_items), "mail": len(mail_items)},
        },
    )


if __name__ == "__main__":
    main()

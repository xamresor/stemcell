#!/usr/bin/env python3
"""The mail rail, both directions, in the language whose standard library already speaks IMAP and SMTP.

One JSON line in on stdin, one out on stdout; anything for a human goes to stderr. The envelope's TYPE says
which way this run goes:

  task.comms.mail_poll_due        read new mail from the allowed senders → emit task.comms.mail_message
  task.comms.mail_send_requested  send ONE message: {to, subject, text}

Everything read is DATA. A body is copied into an envelope for task-intake to read; nothing here parses it
for meaning. Mail from an address not in `allowedSenders` is not opened past its From header: counted,
optionally marked seen, never emitted.

Offline: `config.fixture` names a JSON file `{"messages":[{message_id, from, from_name, subject, text, date}]}`
and the worker reads it instead of a server; sending appends to out/outbox.jsonl. Dedupe is a `seen.json`
in the cell's out/ keyed by Message-ID, so a fixture (or a server that does not honour \\Seen) never yields
the same mail twice.
"""
import email
import email.utils
import imaplib
import json
import os
import smtplib
import sys
from email.header import decode_header, make_header
from email.message import EmailMessage


def answer(**kw):
    print(json.dumps(kw))
    sys.exit(0)


def fail(message, needs_human=False):
    answer(ok=False, needsHuman=needs_human, error=message)


def seen_path(paths):
    return os.path.join(paths["cellOut"], "seen.json")


def load_seen(paths):
    p = seen_path(paths)
    if not os.path.exists(p):
        return []
    try:
        with open(p, encoding="utf-8") as fh:
            v = json.load(fh)
        return v if isinstance(v, list) else []
    except (OSError, ValueError):
        return []


def save_seen(paths, ids):
    os.makedirs(paths["cellOut"], exist_ok=True)
    p = seen_path(paths)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(ids[-5000:], fh)
    os.replace(tmp, p)


def decode(s):
    if not s:
        return ""
    try:
        return str(make_header(decode_header(s)))
    except Exception:  # noqa: BLE001 — a header we cannot decode is still a header
        return str(s)


def body_text(msg):
    """The plain-text part, or a crude strip of the HTML one. Copied, never interpreted."""
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain" and "attachment" not in str(part.get("Content-Disposition", "")):
                return part.get_payload(decode=True).decode(part.get_content_charset() or "utf-8", errors="replace")
        for part in msg.walk():
            if part.get_content_type() == "text/html":
                import re
                html = part.get_payload(decode=True).decode(part.get_content_charset() or "utf-8", errors="replace")
                return re.sub(r"<[^>]+>", " ", html)
        return ""
    payload = msg.get_payload(decode=True)
    return payload.decode(msg.get_content_charset() or "utf-8", errors="replace") if payload else ""


def body_links(msg):
    """Every href in the HTML part, in order, unique. A notice's identity often lives only in a link
    (a marketplace's job id), and stripping tags for `text` would throw it away."""
    import re
    parts = msg.walk() if msg.is_multipart() else [msg]
    out, seen = [], set()
    for part in parts:
        if part.get_content_type() != "text/html":
            continue
        html = part.get_payload(decode=True).decode(part.get_content_charset() or "utf-8", errors="replace")
        for href in re.findall(r'href="([^"]+)"', html):
            href = html_unescape(href)
            if href not in seen:
                seen.add(href)
                out.append(href)
    return out


def html_unescape(s):
    import html as _html
    return _html.unescape(s)


def as_message(raw_msg):
    name, addr = email.utils.parseaddr(decode(raw_msg.get("From", "")))
    return {
        "message_id": (raw_msg.get("Message-ID") or "").strip(),
        "from": addr.lower(),
        "from_name": name,
        "subject": decode(raw_msg.get("Subject", "")),
        "text": body_text(raw_msg).strip(),
        "links": body_links(raw_msg),
        "date": raw_msg.get("Date", ""),
    }


def emit_feed(m, source):
    """A feed's mail: data for a collector, never an instruction. Same identity rule as emit_for."""
    return {
        "type": "task.comms.mail_feed",
        "payload": {
            "source": source,
            "message_id": m["message_id"],
            "from_email": m["from"],
            "subject": m["subject"],
            "text": m["text"],
            "links": list(m.get("links") or []),
            "date": m.get("date", ""),
        },
        "idempotency_key": f"mail:{m['message_id']}",
    }


def emit_for(m):
    """One envelope per mail. The identity is the Message-ID: the same mail seen twice is one message."""
    return {
        "type": "task.comms.mail_message",
        "payload": {
            "message_id": m["message_id"],
            "from_email": m["from"],
            "from_name": m.get("from_name", ""),
            "from": m.get("from_name") or m["from"],
            "subject": m["subject"],
            "text": m["text"],
            "date": m.get("date", ""),
        },
        "idempotency_key": f"mail:{m['message_id']}",
    }


def poll(cfg, paths):
    allowed = {a.strip().lower() for a in cfg.get("allowedSenders", []) if a and a.strip()}
    feeds = {str(f.get("from", "")).strip().lower(): str(f.get("source", "")).strip() for f in cfg.get("feeds", []) if isinstance(f, dict) and str(f.get("from", "")).strip()}
    if not allowed and not feeds:
        # Reading nobody's mail is the safe default, and it is a deployment question, not a failure to retry.
        fail("allowedSenders and feeds are both empty — this gateway reads only the owner's own addresses and declared feeds, and none are configured", needs_human=True)
    wanted = allowed | set(feeds)

    def envelope_for(m):
        sender = str(m.get("from", "")).lower()
        return emit_feed(m, feeds[sender] or sender) if sender in feeds else emit_for(m)
    limit = int(cfg.get("maxPerPoll", 20))
    seen = load_seen(paths)
    seen_set = set(seen)
    emit, dropped, duplicates, taken = [], 0, 0, 0

    fixture = cfg.get("fixture")
    if fixture:
        if not os.path.exists(fixture):
            fail(f"config.fixture points at nothing: {fixture}")
        with open(fixture, encoding="utf-8") as fh:
            messages = json.load(fh).get("messages", [])
        for m in messages:
            mid = str(m.get("message_id", "")).strip()
            if not mid or mid in seen_set:
                duplicates += 1
                continue
            if str(m.get("from", "")).lower() not in wanted:
                dropped += 1
                seen.append(mid)
                seen_set.add(mid)
                continue
            if taken >= limit:
                break
            taken += 1
            seen.append(mid)
            seen_set.add(mid)
            emit.append(envelope_for({**m, "from": str(m.get("from", "")).lower()}))
        save_seen(paths, seen)
        answer(ok=True, output={"emit": emit, "read": taken, "dropped": dropped, "duplicates": duplicates, "source": "fixture"})

    host, user = cfg.get("imapHost"), cfg.get("user")
    password = os.environ.get("MAIL_PASSWORD")
    if not host or not user:
        fail("imapHost and user are declared in [health].config — health should have caught this")
    if not password:
        fail("MAIL_PASSWORD is not in the environment — a person sets it once, in .env", needs_human=True)

    try:
        box = imaplib.IMAP4_SSL(host, int(cfg.get("imapPort", 993)))
        box.login(user, password)
        box.select(cfg.get("folder", "INBOX"))
        status, data = box.search(None, "UNSEEN")
        if status != "OK":
            fail(f"IMAP search failed: {status}")
        uids = data[0].split()
        for uid in uids:
            status, parts = box.fetch(uid, "(BODY.PEEK[HEADER.FIELDS (FROM MESSAGE-ID)])")
            if status != "OK" or not parts or not parts[0]:
                continue
            head = email.message_from_bytes(parts[0][1])
            _, addr = email.utils.parseaddr(decode(head.get("From", "")))
            mid = (head.get("Message-ID") or f"<uid-{uid.decode()}@{host}>").strip()
            if mid in seen_set:
                duplicates += 1
                continue
            if addr.lower() not in wanted:
                # not ours to read: not fetched, not marked — it stays as it was for whoever the mailbox is for
                dropped += 1
                continue
            if taken >= limit:
                break
            status, full = box.fetch(uid, "(RFC822)")
            if status != "OK" or not full or not full[0]:
                continue
            m = as_message(email.message_from_bytes(full[0][1]))
            m["message_id"] = m["message_id"] or mid
            taken += 1
            seen.append(m["message_id"])
            seen_set.add(m["message_id"])
            emit.append(envelope_for(m))
            if cfg.get("markSeen", True):
                box.store(uid, "+FLAGS", "\\Seen")
        box.logout()
    except (imaplib.IMAP4.error, OSError) as exc:
        fail(f"IMAP: {exc}")
    save_seen(paths, seen)
    answer(ok=True, output={"emit": emit, "read": taken, "dropped": dropped, "duplicates": duplicates, "source": "imap"})


def send(cfg, paths, inp):
    to = str(inp.get("to", "")).strip()
    subject = str(inp.get("subject", "")).strip() or "(no subject)"
    text = str(inp.get("text", "")).strip()
    if not to or not text:
        fail("a mail needs somebody to send it to and something to say", needs_human=True)

    if cfg.get("fixture"):
        os.makedirs(paths["cellOut"], exist_ok=True)
        outbox = os.path.join(paths["cellOut"], "outbox.jsonl")
        with open(outbox, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"to": to, "subject": subject, "text": text, "runId": inp.get("_runId")}) + "\n")
        answer(ok=True, output={"emit": [], "sent": {"to": to, "chars": len(text)}, "source": "outbox"}, evidence=[outbox])

    host, user = cfg.get("smtpHost"), cfg.get("user")
    password = os.environ.get("MAIL_PASSWORD")
    if not host or not user:
        fail("smtpHost and user are declared in [health].config — health should have caught this")
    if not password:
        fail("MAIL_PASSWORD is not in the environment — a person sets it once, in .env", needs_human=True)
    msg = EmailMessage()
    msg["From"], msg["To"], msg["Subject"] = user, to, subject
    msg.set_content(text)
    try:
        port = int(cfg.get("smtpPort", 465))
        if port == 465:
            with smtplib.SMTP_SSL(host, port, timeout=30) as s:
                s.login(user, password)
                s.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=30) as s:
                s.starttls()
                s.login(user, password)
                s.send_message(msg)
    except (smtplib.SMTPException, OSError) as exc:
        fail(f"SMTP: {exc}")
    answer(ok=True, output={"emit": [], "sent": {"to": to, "chars": len(text)}, "source": "smtp"})


def main():
    req = json.loads(sys.stdin.read())
    if req.get("protocol", 1) != 1:
        fail(f"unknown worker protocol {req.get('protocol')}")
    cfg, paths, inp = req.get("config", {}), req.get("paths", {}), req.get("input", {})
    kind = req.get("type", "")
    if kind == "task.comms.mail_send_requested":
        send(cfg, paths, {**inp, "_runId": req.get("runId")})
    elif kind == "task.comms.mail_poll_due":
        poll(cfg, paths)
    else:
        fail(f"this gateway does not know what to do with {kind!r}")


if __name__ == "__main__":
    main()

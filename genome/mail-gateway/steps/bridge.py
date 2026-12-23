#!/usr/bin/env python3
"""The mail rail, both directions, in the language whose standard library already speaks IMAP and SMTP.

One JSON line in on stdin, one out on stdout; anything for a human goes to stderr. The envelope's TYPE says
which way this run goes:

  task.comms.mail_poll_due        read new mail from the allowed senders → emit task.comms.mail_message
  task.comms.mail_send_requested  send ONE message: {to, subject, text}

Everything read is DATA. A body is copied into an envelope for task-intake to read; nothing here parses it
for meaning. Mail from an address not in `allowedSenders` is not opened past its headers: counted, never
emitted, and left unread as it was.

WHAT THE SENDER LIST PROVES. The From header is text the sender typed, so the list keeps strangers and noise
out and does not stop somebody who forges the owner's address. `config.authServer` adds a second check: the
name the mailbox's own server signs its Authentication-Results header with (Google: mx.google.com). Then a
mail passes only if that server wrote dmarc=pass. It is worth as much as that server's word: it says the mail
came from the domain in From, not who was at the keyboard, and it is useless with a name the server does not
use, because then a sender could write the header himself.

ONE BAD MAIL COSTS ITSELF ONLY. A body in an unknown charset is decoded as far as it goes; a mail that cannot
be parsed is still announced, saying so. If the connection drops half way, what was read is announced and the
rest waits unread for the next poll. Mail is fetched with PEEK and flagged \\Seen only after that.
Not covered: seen.json is written before the engine puts the envelopes on the wire. A machine that dies in
that moment loses the batch from the wire; the mails are still in the mailbox.

A MAIL IS SENT ONCE. The manifest says so (`once`), and this is the half only the worker can do: tell "it did not
go" from "nobody knows". What the server said no to did not go, and is tried again. When the connection dies while
the mail is handed over, it may have arrived, so a person looks. The Message-ID is made from the message's own key:
a second copy, should there ever be one, is recognisable as the same mail.

Offline: `config.fixture` names a JSON file `{"messages":[{message_id, from, from_name, subject, text, date}]}`
and the worker reads it instead of a server; sending appends to out/outbox.jsonl. Dedupe is a `seen.json`
in the cell's out/ keyed by Message-ID, so a fixture (or a server that does not honour \\Seen) never yields
the same mail twice.
"""
import email
import email.utils
import hashlib
import html
import imaplib
import json
import os
import re
import smtplib
import sys
from email.header import decode_header, make_header
from email.message import EmailMessage


# A server that accepts the connection and never answers must fail the run, not hold the worker for ever.
NETWORK_TIMEOUT_S = 30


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


def part_text(part):
    """One part's text. A charset nobody has heard of costs the odd characters, never the mail."""
    payload = part.get_payload(decode=True)
    if not payload:
        return ""
    try:
        return payload.decode(part.get_content_charset() or "utf-8", errors="replace")
    except LookupError:
        return payload.decode("utf-8", errors="replace")


def body_text(msg):
    """The plain-text part, or a crude strip of the HTML one. Copied, never interpreted."""
    if not msg.is_multipart():
        return part_text(msg)
    for part in msg.walk():
        if part.get_content_type() == "text/plain" and "attachment" not in str(part.get("Content-Disposition", "")):
            return part_text(part)
    for part in msg.walk():
        if part.get_content_type() == "text/html":
            return re.sub(r"<[^>]+>", " ", part_text(part))
    return ""


def body_links(msg):
    """Every href in the HTML part, in order, unique. A notice's identity often lives only in a link
    (a marketplace's job id), and stripping tags for `text` would throw it away."""
    links = []
    for part in msg.walk():
        if part.get_content_type() == "text/html":
            links += [html.unescape(href) for href in re.findall(r'href="([^"]+)"', part_text(part))]
    return list(dict.fromkeys(links))


def vouched(head, server):
    """Did the mailbox's own server write dmarc=pass? Only its header counts: a sender can add any other."""
    for value in head.get_all("Authentication-Results", []):
        name, _, results = str(value).partition(";")
        if name.split()[:1] == [server]:
            return re.search(r"\bdmarc\s*=\s*pass\b", results, re.IGNORECASE) is not None
    return False


def one_line(s):
    """A header holds one line. A long subject arrives folded, and one with a line break cannot be sent."""
    return " ".join(str(s).split())


def as_message(raw_msg):
    name, addr = email.utils.parseaddr(decode(raw_msg.get("From", "")))
    return {
        "message_id": (raw_msg.get("Message-ID") or "").strip(),
        "from": addr.lower(),
        "from_name": name,
        "subject": one_line(decode(raw_msg.get("Subject", ""))),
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

    auth_server = str(cfg.get("authServer", "")).strip()
    to_flag, unreadable, unverified, interrupted = [], [], [], ""
    try:
        box = imaplib.IMAP4_SSL(host, int(cfg.get("imapPort", 993)), timeout=NETWORK_TIMEOUT_S)
        box.login(user, password)
        box.select(cfg.get("folder", "INBOX"))
        status, data = box.search(None, "UNSEEN")
        if status != "OK":
            fail(f"IMAP search failed: {status}")
        uids = data[0].split()
    except (imaplib.IMAP4.error, OSError) as exc:
        fail(f"IMAP: {exc}")

    try:
        for uid in uids:
            status, parts = box.fetch(uid, "(BODY.PEEK[HEADER.FIELDS (FROM MESSAGE-ID AUTHENTICATION-RESULTS)])")
            if status != "OK" or not parts or not isinstance(parts[0], tuple):
                continue
            head = email.message_from_bytes(parts[0][1])
            name, addr = email.utils.parseaddr(decode(head.get("From", "")))
            addr = addr.lower()
            mid = (head.get("Message-ID") or f"<uid-{uid.decode()}@{host}>").strip()
            if mid in seen_set:
                duplicates += 1
                to_flag.append(uid)  # read before, and the flag did not stick
                continue
            if addr not in wanted:
                # not ours to read: not fetched, not marked — it stays as it was for whoever the mailbox is for
                dropped += 1
                continue
            if auth_server and not vouched(head, auth_server):
                unverified.append(mid)
                continue
            if taken >= limit:
                break
            status, full = box.fetch(uid, "(BODY.PEEK[])")
            if status != "OK" or not full or not isinstance(full[0], tuple):
                continue
            try:
                m = as_message(email.message_from_bytes(full[0][1]))
            except Exception as exc:  # noqa: BLE001 — whatever is wrong with this mail, the others are fine
                unreadable.append(mid)
                m = {"from": addr, "from_name": name, "subject": "(unreadable mail)", "text": f"[this mail could not be read: {exc}]"}
            m["message_id"] = mid
            taken += 1
            seen.append(mid)
            seen_set.add(mid)
            to_flag.append(uid)
            emit.append(envelope_for(m))
    except (imaplib.IMAP4.error, OSError) as exc:
        if not emit:
            fail(f"IMAP: {exc}")
        interrupted = str(exc) or type(exc).__name__

    if unverified and not emit:
        # Said once per mail, and only when no real mail travels in this run: a run that ends in a question
        # announces nothing. The mail itself stays unread in the mailbox.
        save_seen(paths, seen + unverified)
        fail(f"{len(unverified)} mail(s) carry an allowed sender's address but {auth_server} did not confirm them (no dmarc=pass): {', '.join(unverified[:5])}. Forged, or `authServer` names the wrong server; they were not read and stay in the mailbox", needs_human=True)

    save_seen(paths, seen)
    if not interrupted:
        try:
            if cfg.get("markSeen", True):
                for uid in to_flag:
                    box.store(uid, "+FLAGS", "\\Seen")
            box.logout()
        except (imaplib.IMAP4.error, OSError) as exc:
            interrupted = f"the mail was read but not flagged: {exc}"
    answer(ok=True, output={
        "emit": emit, "read": taken, "dropped": dropped, "duplicates": duplicates, "source": "imap",
        **({"unreadable": unreadable} if unreadable else {}),
        **({"unverified": unverified} if unverified else {}),
        **({"interrupted": interrupted} if interrupted else {}),
    })


def send(cfg, paths, inp):
    to = str(inp.get("to", "")).strip()
    subject = one_line(inp.get("subject", "")) or "(no subject)"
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
    try:
        msg["From"], msg["To"], msg["Subject"] = user, to, subject
    except ValueError as exc:
        fail(f"{to!r} is not an address a mail can be sent to: {exc}", needs_human=True)
    if inp.get("_messageKey"):
        name = hashlib.sha256(str(inp["_messageKey"]).encode()).hexdigest()[:32]
        msg["Message-ID"] = f"<{name}@{user.rpartition('@')[2] or host}>"
    msg.set_content(text)
    port = int(cfg.get("smtpPort", 465))
    stage = "connecting"
    try:
        with (smtplib.SMTP_SSL if port == 465 else smtplib.SMTP)(host, port, timeout=NETWORK_TIMEOUT_S) as s:
            if port != 465:
                s.starttls()
            s.login(user, password)
            stage = "handing over"
            s.send_message(msg)
            stage = "sent"
    except (smtplib.SMTPException, OSError) as exc:
        # SMTPServerDisconnected is an SMTPException and still no answer; a plain OSError is a timeout or a reset
        no_answer = isinstance(exc, smtplib.SMTPServerDisconnected) or not isinstance(exc, smtplib.SMTPException)
        if stage == "handing over" and no_answer:
            fail(f"the connection broke while the mail to {to} was handed over ({exc}), so it may have arrived: look in the sent mail, or ask", needs_human=True)
        if stage != "sent":  # after that only the goodbye went wrong
            fail(f"SMTP: {exc}")
    answer(ok=True, output={"emit": [], "sent": {"to": to, "chars": len(text)}, "source": "smtp"})


def main():
    req = json.loads(sys.stdin.read())
    if req.get("protocol", 1) != 1:
        fail(f"unknown worker protocol {req.get('protocol')}")
    cfg, paths, inp = req.get("config", {}), req.get("paths", {}), req.get("input", {})
    kind = req.get("type", "")
    if kind == "task.comms.mail_send_requested":
        send(cfg, paths, {**inp, "_runId": req.get("runId"), "_messageKey": req.get("messageKey")})
    elif kind == "task.comms.mail_poll_due":
        poll(cfg, paths)
    else:
        fail(f"this gateway does not know what to do with {kind!r}")


if __name__ == "__main__":
    main()

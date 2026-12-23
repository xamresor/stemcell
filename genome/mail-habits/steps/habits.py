#!/usr/bin/env python3
"""What the owner does with the letters of a mailbox, and the same thing done for the owner once that was allowed.

One JSON line in on stdin, one out on stdout. The message's TYPE says which of the two this run is:

  task.comms.mail_look_due    look where each letter lies now → emit task.habits.seen
  task.habits.do_requested    move the named letters out of the inbox

LOOKING changes nothing: the folders are opened read-only (EXAMINE), and only the heads of the letters are read, never
the text of one. A head says who wrote, about what and when; where the letter lies says what the owner did with it. That
is all that leaves this worker, and it leaves for another worker of the same machine.

A letter that has left the inbox and lies nowhere was deleted. One that this worker has moved is told apart from those
the owner has moved, and when it comes back to the inbox that is told as well: the owner did not want it moved.

MOVING takes a letter out of the inbox and nothing else. It is looked at once more before that: a star or an answer
means that the owner is at it, and it stays. A letter that has been moved already is not there any more, so doing the
same message twice does no harm. Right after it comes a look, so whoever asked hears at once what has become of them.
"""
import base64
import contextlib
import email
import email.utils
import hashlib
import imaplib
import json
import os
import re
import ssl
import sys
import time
from datetime import datetime, timedelta, timezone
from email.header import decode_header, make_header

NETWORK_TIMEOUT_S = 60
AT_ONCE = 200  # heads in one question to the server
IN_ONE_MESSAGE = 500
HEAD = "BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID LIST-ID LIST-UNSUBSCRIBE AUTO-SUBMITTED PRECEDENCE)]"

# What a folder is for. A server that follows RFC 6154 says so; for the others its name has to do.
SPECIAL = {"\\trash": "trash", "\\junk": "junk", "\\sent": "sent", "\\drafts": "none", "\\all": "archive", "\\archive": "archive", "\\flagged": "none", "\\important": "none", "\\noselect": "none", "\\nonexistent": "none"}
NAMED = {
    "trash": ["trash", "bin", "deleted", "deleted items", "deleted messages", "корзина", "удаленные", "удалённые", "miskaste", "atkritne", "dzēstie"],
    "junk": ["junk", "junk e-mail", "junk email", "spam", "bulk mail", "спам", "нежелательная почта", "mēstules", "surogātpasts"],
    "sent": ["sent", "sent items", "sent messages", "sent mail", "отправленные", "nosūtītie", "nosūtītās"],
    "archive": ["archive", "archives", "архив", "arhīvs"],
    "none": ["drafts", "черновики", "melnraksti", "outbox", "templates", "notes"],
}


def answer(**kw):
    print(json.dumps(kw, ensure_ascii=False))
    sys.exit(0)


def fail(message, needs_human=False):
    answer(ok=False, needsHuman=needs_human, error=message)


# ── what a letter is ────────────────────────────────────────────────────────────

def decoded(value):
    try:
        text = str(make_header(decode_header(str(value or ""))))
    except Exception:  # noqa: BLE001 — a head that cannot be decoded is still a head
        text = str(value or "")
    return " ".join("".join(c if c.isprintable() else " " for c in text).split())


def name_of(message_id):
    """The same letter has another number in every folder, and one Message-ID."""
    return hashlib.sha256(message_id.strip().encode()).hexdigest()[:20]


def home_of(domain):
    """news.shop.example and mail.shop.example are one sender: shop.example."""
    parts = domain.split(".")
    keep = 3 if len(parts) > 2 and len(parts[-1]) == 2 and parts[-2] in ("co", "com", "org", "net", "gov", "ac", "edu") else 2
    return ".".join(parts[-keep:])


def shape_of(subject):
    """The part of a subject that stays the same from letter to letter: its first words, with a # for every number."""
    subject = re.sub(r"^((re|fwd?|aw|ответ|на)\s*(\[\d+\])?:\s*)+", "", subject, flags=re.IGNORECASE)
    return " ".join(re.sub(r"\d[\d.,:/-]*", "#", subject).split()[:4])


def kinds_of(head):
    """The kinds that a letter belongs to, the narrowest first. Only what machines send is also taken by its whole domain:
    two people who write from the same mail service have nothing in common, and a new customer is one of them."""
    sender = email.utils.parseaddr(decoded(head.get("From")))[1].lower() or "?"
    mailbox, _, domain = sender.partition("@")
    listed = re.search(r"<([^<>]+)>\s*$", decoded(head.get("List-Id")))
    by_machine = (
        listed is not None
        or head.get("List-Unsubscribe") is not None
        or decoded(head.get("Auto-Submitted") or "no").lower() != "no"
        or decoded(head.get("Precedence")).lower() in ("bulk", "list", "junk")
        or re.search(r"(no|not|do-?not)[-_.]?reply|notif|mailer-daemon", mailbox) is not None
    )
    shape = shape_of(decoded(head.get("Subject")))
    kinds = [f"{sender} · {shape}"] if shape else []
    if listed and listed[1].lower() != sender:
        kinds.append(f"{sender} · <{listed[1].lower()}>")
    return kinds + [sender] + ([f"@{home_of(domain)}"] if by_machine and domain else [])


def as_letter(raw, at, flags):
    head = email.message_from_bytes(raw)
    subject = decoded(head.get("Subject"))
    ident = head.get("Message-ID") or "\n".join([decoded(head.get("From")), decoded(head.get("Date")), subject])
    return name_of(ident), {"at": at, "kinds": kinds_of(head), "title": subject[:100], "read": "\\seen" in flags, "answered": "\\answered" in flags}


# ── the mailbox ─────────────────────────────────────────────────────────────────

def shown(name):
    """A folder's name as the owner sees it. IMAP sends everything but plain letters in a UTF-7 of its own (RFC 3501)."""
    def back(m):
        coded = m[1].replace(",", "/")
        return base64.b64decode(coded + "=" * (-len(coded) % 4)).decode("utf-16-be", "replace") if coded else "&"
    return re.sub(r"&([^-]*)-", back, name)


def quoted(name):
    return '"' + name.replace("\\", "\\\\").replace('"', '\\"') + '"'


def folders_of(box):
    """[(name for the server, place)]: inbox, trash, junk, sent, archive, or folder:<name as the owner sees it>."""
    status, rows = box.list()
    if status != "OK":
        raise imaplib.IMAP4.error(f"it does not list its folders: {status}")
    found = []
    for row in rows:
        line, literal = (row[0], row[1]) if isinstance(row, tuple) else (row, None)
        m = re.match(rb'\(([^)]*)\) (?:NIL|"((?:[^"\\]|\\.)*)") ?(.*)$', line or b"", re.DOTALL)
        if not m:
            continue
        name = (literal if literal is not None else m[3]).decode("utf-8", "replace")
        if literal is None and name.startswith('"'):
            name = re.sub(r"\\(.)", r"\1", name[1:-1])
        found.append((name, (m[2] or b"").decode(), [a.lower() for a in m[1].decode().split()]))
    told = {SPECIAL[a] for _, _, marks in found for a in marks if a in SPECIAL}
    out = []
    for name, sep, marks in found:
        last = shown(name).split(sep)[-1].lower() if sep else shown(name).lower()
        role = next((SPECIAL[a] for a in marks if a in SPECIAL), None)
        role = role or next((r for r, names in NAMED.items() if last in names and (r == "none" or r not in told)), None)
        out.append((name, "inbox" if name.upper() == "INBOX" else role or f"folder:{shown(name)}"))
    return [(name, place) for name, place in out if place != "none"]


def ask(box, *command):
    status, data = box.uid(*command)
    if status != "OK":
        raise imaplib.IMAP4.error(f"{command[0]}: {status} {data!r}"[:200])
    return data


def heads(box, uids, what):
    """uid → (flags, when it came, head). A server may write the flags before the head or after it."""
    out = {}
    for i in range(0, len(uids), AT_ONCE):
        before, head = b"", b""
        for piece in ask(box, "FETCH", ",".join(uids[i : i + AT_ONCE]), what):
            if isinstance(piece, tuple):
                before, head = before + piece[0], piece[1]
                continue
            line, raw = before + (piece or b""), head
            before, head = b"", b""
            uid = re.search(rb"\bUID (\d+)", line)
            if not uid:
                continue
            flags = re.search(rb"\bFLAGS \(([^)]*)\)", line)
            came = re.search(rb'INTERNALDATE "([^"]+)"', line)
            at = datetime.strptime(came[1].decode().strip(), "%d-%b-%Y %H:%M:%S %z").astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if came else ""
            out[uid[1].decode()] = (flags[1].decode().lower().split() if flags else [], at, raw)
    return out


def connect(cfg):
    host, user, password = cfg.get("imapHost"), cfg.get("user"), os.environ.get("MAIL_WATCH_PASSWORD")
    if not host or not user:
        fail("imapHost and user are declared in [health].config — health should have caught this")
    if not password:
        fail("MAIL_WATCH_PASSWORD is not in the environment — a person sets it once, in .env", needs_human=True)
    try:
        # imaplib checks no certificate unless it is told to, and the password would go to whoever answers
        box = imaplib.IMAP4_SSL(host, int(cfg.get("imapPort", 993)), ssl_context=ssl.create_default_context(), timeout=NETWORK_TIMEOUT_S)
    except ssl.SSLCertVerificationError as exc:
        fail(f"{host} did not prove that it is {host} ({exc.verify_message}), so the password was not sent", needs_human=True)
    except OSError as exc:
        fail(f"the mailbox does not answer: {exc}")
    try:
        box.login(user, password)
    except imaplib.IMAP4.error as exc:
        fail(f"the mailbox does not let us in: {exc}", needs_human=True)
    return box


def leave(box):
    with contextlib.suppress(imaplib.IMAP4.error, OSError):  # a courtesy: everything has been said by now
        box.logout()


def opened(box, name, write=False):
    """Opens a folder and says which numbering it has: when that changes, every number in it means another letter."""
    status, data = box.select(quoted(name), readonly=not write)
    if status != "OK":
        raise imaplib.IMAP4.error(f"it does not open {shown(name)}: {data!r}"[:200])
    return ((box.response("UIDVALIDITY")[1] or [None])[0] or b"?").decode()


# ── what is remembered between two looks ────────────────────────────────────────

def memory(paths):
    try:
        with open(os.path.join(paths["cellOut"], "box.json"), encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return {"folders": {}, "letters": {}, "replied": []}


def remember(paths, m):
    os.makedirs(paths["cellOut"], exist_ok=True)
    p = os.path.join(paths["cellOut"], "box.json")
    with open(p + ".tmp", "w", encoding="utf-8") as fh:
        json.dump(m, fh, ensure_ascii=False)
    os.replace(p + ".tmp", p)


# ── looking ─────────────────────────────────────────────────────────────────────

def read_folder(box, name, place, m, since, room):
    """Brings one folder up to date. Returns how many heads were read and how many are left for another time."""
    validity = opened(box, name)
    old = m["folders"].get(name)
    known = old["uids"] if old and old["validity"] == validity else {}
    there = [u.decode() for u in (ask(box, "SEARCH", None, "SINCE", since)[0] or b"").split()]
    new = [u for u in there if u not in known]
    now = sorted(new, key=int, reverse=True)[:room]
    uids = {u: known[u] for u in there if u in known}
    if place == "sent":
        for uid, (_, _, raw) in heads(box, now, "(UID BODY.PEEK[HEADER.FIELDS (IN-REPLY-TO REFERENCES)])").items():
            head = email.message_from_bytes(raw)
            uids[uid] = ""
            m["replied"] += [name_of(i) for i in re.findall(r"<[^<>\s]+>", f"{head.get('In-Reply-To', '')} {head.get('References', '')}")]
    else:
        for uid, (flags, at, raw) in heads(box, now, f"(UID FLAGS INTERNALDATE {HEAD})").items():
            ident, letter = as_letter(raw, at, flags)
            uids[uid] = ident
            before = m["letters"].get(ident, {})
            m["letters"][ident] = {**letter, **before, "read": letter["read"] or before.get("read", False), "answered": letter["answered"] or before.get("answered", False)}
        if place == "inbox":  # these are still on the desk, and the owner may have read one since
            for uid, (flags, _, _) in heads(box, [u for u in uids if u in known], "(UID FLAGS)").items():
                letter = m["letters"].get(uids.get(uid, ""))
                if letter:
                    letter.update(read="\\seen" in flags, answered=letter["answered"] or "\\answered" in flags, starred="\\flagged" in flags)
    m["folders"][name] = {"validity": validity, "place": place, "uids": uids}
    return len(now), len(new) - len(now)


def settle(m, complete):
    """Where every letter lies now. In Gmail one letter lies in several folders at once, and the inbox goes before all."""
    lies = {}
    for folder in m["folders"].values():
        for ident in folder["uids"].values():
            lies.setdefault(ident, set()).add(folder["place"])
    replied = set(m["replied"])
    for ident, letter in m["letters"].items():
        places = lies.get(ident, set())
        own = sorted(p for p in places if p.startswith("folder:"))
        place = next((p for p in ("inbox", "trash", "junk", *own, "archive") if p in places), None)
        if place is None:
            place = "trash" if complete and letter.get("place") == "inbox" else letter.get("place")
        ours = letter.get("ours")
        if ours and (place == "inbox" or place != ours.setdefault("lies", place)):
            letter.pop("ours")
            if ours["done"] or place != "inbox":  # or else it was asked for and never went
                letter["undone"] = True
        letter.update(place=place, answered=letter["answered"] or ident in replied)


def same_again(m, key):
    """The same message once more: what it found, or has done, may not have been written down by whoever called."""
    if m.get("last", {}).get("key") == key:
        answer(ok=True, **m["last"]["said"])


def last_word(m, paths, key, **said):
    m["last"] = {"key": key, "said": said}
    remember(paths, m)
    answer(ok=True, **said)


def news(box, cfg, m, key):
    """Brings all of it up to date, and says what is new since it was told the last time."""
    days = int(cfg.get("days", 365))
    now = datetime.now(timezone.utc)
    since = now - timedelta(days=days)
    skip = {str(f).lower() for f in cfg.get("skipFolders", [])}
    room = most = int(cfg.get("maxPerLook", 3000))
    left = 0
    folders = [(n, p) for n, p in folders_of(box) if shown(n).lower() not in skip]
    # the inbox first and the big archive last, so that a first look cut short has seen what matters
    folders.sort(key=lambda f: ("inbox", "sent", "trash", "junk", "folder", "archive").index(f[1].partition(":")[0]))
    for name, place in folders:
        took, rest = read_folder(box, name, place, m, imaplib.Time2Internaldate(since)[1:12].strip(), room)
        room, left = room - took, left + rest
    m["folders"] = {n: f for n, f in m["folders"].items() if n in dict(folders)}
    m["replied"] = list(dict.fromkeys(m["replied"]))[-20000:]
    settle(m, complete=left == 0)
    edge = since.strftime("%Y-%m-%dT%H:%M:%SZ")
    m["letters"] = {i: letter for i, letter in m["letters"].items() if letter["at"] >= edge}

    items = []
    for ident, letter in m["letters"].items():
        now_is = [letter["place"], *(bool(letter.get(k)) for k in ("read", "answered", "starred", "ours", "undone"))]
        if letter["place"] and letter.get("told") != now_is:
            letter["told"] = now_is
            marks = {k: True for k in ("read", "answered", "starred", "ours", "undone") if letter.get(k)}
            items.append({"id": ident, **{k: letter[k] for k in ("at", "kinds", "title", "place")}, **marks})
    items.sort(key=lambda i: i["at"])
    parts = [items[i : i + IN_ONE_MESSAGE] for i in range(0, len(items), IN_ONE_MESSAGE)] or [[]]
    emit = [
        {"type": "task.habits.seen", "payload": {"source": "mail", "at": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "items": part, "more": left > 0 or n + 1 < len(parts)}, "idempotency_key": f"seen:{key}:{n}"}
        for n, part in enumerate(parts)
    ]
    if left:
        emit.append({"type": "task.comms.mail_look_due", "payload": {"why": "the rest of the letters"}, "idempotency_key": f"more:{key}", "after_ms": 1000})
    return {"emit": emit, "letters": len(m["letters"]), "read": most - room, "changed": len(items), "left": left}


def look(cfg, paths, key):
    m = memory(paths)
    same_again(m, key)
    box = connect(cfg)
    try:
        output = news(box, cfg, m, key)
    except (imaplib.IMAP4.error, OSError) as exc:
        fail(f"the mailbox: {exc}")  # nothing was written down, so the next look begins where this one did
    leave(box)
    last_word(m, paths, key, output=output)


# ── moving ──────────────────────────────────────────────────────────────────────

def move(box, uid, name):
    """Out of the inbox in one step where the server can do that. Never a plain EXPUNGE: it takes along everything that
    somebody else has marked."""
    abilities = {str(c).upper() for c in (box.capability()[1][0] or b"").decode().split()}
    if "MOVE" in abilities or "IMAP4REV2" in abilities:
        ask(box, "MOVE", uid, quoted(name))
    elif "UIDPLUS" in abilities:
        ask(box, "COPY", uid, quoted(name))
        ask(box, "STORE", uid, "+FLAGS.SILENT", "(\\Deleted)")
        ask(box, "EXPUNGE", uid)
    else:
        raise imaplib.IMAP4.error("this server can neither MOVE a letter nor remove a single one")


def do(cfg, paths, key, inp):
    wanted = [i for i in inp.get("items", []) if isinstance(i, dict)]
    if inp.get("source") != "mail":
        answer(ok=True, output={"moved": 0, "note": "these are no letters"})
    m = memory(paths)
    same_again(m, key)
    moved, stayed, output = {}, [], {}
    box = connect(cfg)
    try:
        folders = {place: name for name, place in reversed(folders_of(box))}
        inbox = next((n for n, f in m["folders"].items() if f["place"] == "inbox"), None)
        if inbox is None:
            fail("this mailbox was not looked at yet, so nothing in it can be moved")
        gone = sorted({str(i.get("to", "")).removeprefix("folder:") for i in wanted if i.get("to") not in folders})
        if gone:
            fail(f"the mailbox has no folder {', '.join(json.dumps(g, ensure_ascii=False) for g in gone)} any more, so the letters that belong there stay in the inbox", needs_human=True)
        same = opened(box, inbox, write=True) == m["folders"][inbox]["validity"]
        uid_of = {ident: uid for uid, ident in m["folders"][inbox]["uids"].items()} if same else {}
        found = heads(box, [uid_of[i["id"]] for i in wanted if i.get("id") in uid_of], f"(UID FLAGS INTERNALDATE {HEAD})")
        for item in wanted:
            ident, to = item.get("id"), str(item.get("to", ""))
            flags, at, raw = found.get(uid_of.get(ident, ""), ([], "", b""))
            if not raw or as_letter(raw, at, flags)[0] != ident:
                stayed.append({"id": ident, "why": "it is not in the inbox any more"})
            elif "\\flagged" in flags or "\\answered" in flags:
                stayed.append({"id": ident, "why": "the owner is at it"})
            elif to in ("inbox", "sent"):
                stayed.append({"id": ident, "why": "nothing is put there"})
            else:
                letter = m["letters"][ident]
                letter["ours"] = {"done": False}
                remember(paths, m)  # before it goes, or a crash here would make it look like the owner's doing
                move(box, uid_of[ident], folders[to])
                letter["ours"]["done"] = True
                moved.setdefault(to, []).append({"about": letter["title"], "kind": letter["kinds"][-1], "came": letter["at"]})
        remember(paths, m)
        output = news(box, cfg, m, key)
        leave(box)
    except (imaplib.IMAP4.error, OSError) as exc:
        if not moved:
            fail(f"the mailbox: {exc}")
        stayed.append({"id": "", "why": f"the connection broke: {exc}"})
        m = memory(paths)  # what has gone stands there; a look that was cut short does not count
    did = [{"what": f"letters moved to {to.replace('folder:', '')}", "n": len(letters), "to": cfg.get("user", ""), "content": letters} for to, letters in moved.items()]
    last_word(m, paths, key, output={**output, "moved": sum(len(v) for v in moved.values()), **({"stayed": stayed} if stayed else {})}, did=did)


def main():
    req = json.loads(sys.stdin.read())
    if req.get("protocol", 1) != 1:
        fail(f"unknown worker protocol {req.get('protocol')}")
    cfg, paths, kind = req.get("config", {}), req.get("paths", {}), req.get("type", "")
    key = req.get("messageKey") or req.get("runId") or str(time.time())
    if kind == "task.comms.mail_look_due":
        look(cfg, paths, key)
    elif kind == "task.habits.do_requested":
        do(cfg, paths, key, req.get("input", {}))
    else:
        fail(f"this worker does not know what to do with {kind!r}")


if __name__ == "__main__":
    main()

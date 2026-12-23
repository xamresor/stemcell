"""Runs the REAL worker against a mailbox that lives in this file, with the answers in the shapes that Dovecot gave on
2026-12-23. argv: a JSON scenario and the worker's folder; stdout: one JSON answer for each `look` and `do`.

  folders  {name for the server: "\\\\Marks"}                         INBOX is always there
  letters  [{id, from, subject?, days?, in: [folders], seen?, answered?, head?}]
  acts     [{look: key} | {do: {key?, items}} | {put: {letter: [folders]}} | {mark: {letter: "\\\\Flag"}} | {renumber: folder}]
  config   merged over a working one
  can      what the server says it can do ("MOVE UIDPLUS")
  dieAt    the n-th question about letters breaks the connection, once
"""
import contextlib
import importlib.util
import io
import json
import os
import re
import ssl
import sys
from datetime import datetime, timedelta, timezone

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("habits", os.path.join(HERE, "..", "steps", "habits.py"))
habits = importlib.util.module_from_spec(spec)
spec.loader.exec_module(habits)
os.environ["MAIL_WATCH_PASSWORD"] = "not-a-password"
scenario, cell_out = json.loads(sys.argv[1]), sys.argv[2]


class Mailbox:
    def __init__(self):
        self.letters = {letter["id"]: letter for letter in scenario["letters"]}
        self.marks = {"INBOX": "", **scenario.get("folders", {})}
        self.flags = {i: {f for f, on in (("\\Seen", letter.get("seen")), ("\\Answered", letter.get("answered"))) if on} for i, letter in self.letters.items()}
        self.lies, self.numbering, self.next = {name: {} for name in self.marks}, dict.fromkeys(self.marks, 1), 1
        self.asked, self.wrote, self.open, self.readonly = 0, [], None, True
        for letter in scenario["letters"]:
            for name in letter["in"]:
                self.arrive(name, letter["id"])

    def __call__(self, _host, _port, ssl_context, timeout=None):
        assert ssl_context.verify_mode == ssl.CERT_REQUIRED and timeout
        return self

    def arrive(self, name, ident):
        if ident not in self.lies[name].values():
            self.lies[name][str(self.next)] = ident
            self.next += 1

    def put(self, ident, names):
        for uids in self.lies.values():
            for uid in [u for u, i in uids.items() if i == ident]:
                del uids[uid]
        for name in names:
            self.arrive(name, ident)

    def login(self, *_): return "OK", []
    def logout(self): return "OK", []
    def capability(self): return "OK", [f"IMAP4REV1 {scenario.get('can', 'MOVE')}".encode()]
    def list(self): return "OK", [f'({marks}) "/" "{name}"'.encode() for name, marks in self.marks.items()]
    def response(self, _code): return "UIDVALIDITY", [str(self.numbering[self.open]).encode()]

    def select(self, name, readonly=False):
        self.open, self.readonly = json.loads(name), readonly
        return "OK", [str(len(self.lies[self.open])).encode()]

    def head(self, ident, fields):
        letter = self.letters[ident]
        lines = {"FROM": letter["from"], "SUBJECT": letter.get("subject", "s"), "MESSAGE-ID": f"<{ident}@x>", **{k.upper(): v for k, v in letter.get("head", {}).items()}}
        return "".join(f"{k}: {v}\r\n" for k, v in lines.items() if k in fields).encode() + b"\r\n"

    def came(self, ident):
        return datetime.now(timezone.utc) - timedelta(days=self.letters[ident].get("days", 1))

    def uid(self, command, *args):
        self.asked += 1
        if self.asked == scenario.get("dieAt"):
            raise OSError("connection reset")
        uids = self.lies[self.open]
        if command == "SEARCH":
            since = datetime.strptime(args[-1], "%d-%b-%Y").replace(tzinfo=timezone.utc)
            return "OK", [" ".join(u for u, i in uids.items() if self.came(i) >= since).encode()]
        if command == "FETCH":
            out = []
            for n, uid in enumerate(u for u in args[0].split(",") if u in uids):
                ident = uids[uid]
                flags = f"FLAGS ({' '.join(sorted(self.flags[ident]))})"
                fields = re.search(r"BODY\.PEEK\[HEADER\.FIELDS \(([^)]*)\)\]", args[1])
                if not fields:
                    out.append(f"{n + 1} (UID {uid} {flags})".encode())
                    continue
                head = self.head(ident, fields[1].split())
                body = f"BODY[HEADER.FIELDS ({fields[1]})] {{{len(head)}}}"
                came = f'INTERNALDATE "{self.came(ident):%d-%b-%Y %H:%M:%S +0000}"'
                # some servers write the flags behind the head
                out += [(f"{n + 1} (UID {uid} {flags} {came} {body}".encode(), head), b")"] if n % 2 else [(f"{n + 1} (UID {uid} {came} {body}".encode(), head), f" {flags})".encode()]
            return "OK", out or [None]
        assert not self.readonly, f"{command} in a folder that was opened to look only"
        self.wrote.append(command)
        uid, ident = args[0], uids.get(args[0])
        if command in ("MOVE", "COPY"):
            self.arrive(json.loads(args[1]), ident)
        if command in ("MOVE", "EXPUNGE"):
            del uids[uid]
        return "OK", [None]


box, done = Mailbox(), []
habits.imaplib.IMAP4_SSL = box
config = {"imapHost": "h", "user": "me@firm.example", **scenario.get("config", {})}
for act in scenario["acts"]:
    [(what, how)] = act.items()
    if what == "put":
        for ident, names in how.items():
            box.put(ident, names)
    elif what == "mark":
        for ident, flag in how.items():
            box.flags[ident].add(flag)
    elif what == "renumber":
        box.numbering[how] += 1
        box.lies[how] = {str(box.next + n): i for n, i in enumerate(box.lies[how].values())}
        box.next += len(box.lies[how])
    else:
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.suppress(SystemExit):
            if what == "look":
                habits.look(config, {"cellOut": cell_out}, how)
            else:
                habits.do(config, {"cellOut": cell_out}, how.get("key", f"do{len(done)}"), {"source": "mail", "items": how["items"]})
                done.append(how)
        print(json.dumps({**json.loads(out.getvalue()), "wrote": box.wrote, "lies": {n: sorted(u.values()) for n, u in box.lies.items()}}))
        box.wrote = []

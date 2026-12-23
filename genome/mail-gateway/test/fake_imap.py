"""Runs the REAL poll() against a mailbox that lives in this file. argv: a JSON scenario; stdout: one JSON answer a poll.

  mails   [{id, from?, charset?, auth?, files?}]      unread mail, in order; files: [{name, type, text}]
  config  merged over a working one
  dieAt   the n-th body fetch drops the connection — on the first poll only
  polls   how many polls in a row
"""
import contextlib
import email.message
import email.policy
import importlib.util
import io
import json
import os
import ssl
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("bridge", os.path.join(HERE, "..", "steps", "bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
os.environ["MAIL_PASSWORD"] = "not-a-password"


def raw(m):
    auth = f"Authentication-Results: {m['auth']}\r\n" if m.get("auth") else ""
    head = f"{auth}From: {m.get('from', 'owner@example.org')}\r\nMessage-ID: <{m['id']}@x>\r\nSubject: s\r\n"
    if m.get("files"):
        msg = email.message.EmailMessage()
        msg.set_content(f"hi {m['id']}")
        for f in m["files"]:
            maintype, subtype = f["type"].split("/")
            msg.add_attachment(f["text"].encode(), maintype=maintype, subtype=subtype, filename=f["name"])
        return head.encode() + msg.as_bytes(policy=email.policy.SMTP)
    return (head + f"Content-Type: text/plain; charset={m.get('charset', 'utf-8')}\r\n\r\nhi {m['id']}").encode()


class Mailbox:
    def __init__(self, mails, die_at):
        self.mails = {str(n + 1).encode(): raw(m) for n, m in enumerate(mails)}
        self.flagged, self.die_at, self.bodies, self.timeout = [], die_at, 0, None

    def __call__(self, _host, _port, ssl_context, timeout=None):
        assert ssl_context.verify_mode == ssl.CERT_REQUIRED, "the password goes to a server that has proved who it is"
        self.timeout = timeout
        return self

    def login(self, *_): pass
    def select(self, *_): pass
    def logout(self): pass

    def search(self, *_):
        return "OK", [b" ".join(uid for uid in self.mails if uid not in self.flagged)]

    def fetch(self, uid, what):
        if what == "(BODYSTRUCTURE)":
            parts = [p.get_content_type().upper().split("/") for p in email.message_from_bytes(self.mails[uid]).walk() if not p.is_multipart()]
            return "OK", [f'1 (BODYSTRUCTURE ({"".join(f"({chr(34)}{a}{chr(34)} {chr(34)}{b}{chr(34)} NIL)" for a, b in parts)} "MIXED"))'.encode()]
        if "HEADER.FIELDS" not in what:
            self.bodies += 1
            if self.bodies == self.die_at:
                raise OSError("connection reset")
            if "PEEK" not in what:
                self.flagged.append(uid)  # what a real server does with RFC822
        return "OK", [(b"", self.mails[uid])]

    def store(self, uid, *_):
        self.flagged.append(uid)


scenario, cell_out = json.loads(sys.argv[1]), sys.argv[2]
box = Mailbox(scenario["mails"], scenario.get("dieAt"))
bridge.imaplib.IMAP4_SSL = box
config = {"allowedSenders": ["owner@example.org"], "imapHost": "h", "user": "u", **scenario.get("config", {})}
for _ in range(scenario.get("polls", 1)):
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.suppress(SystemExit):
        bridge.poll(config, {"cellOut": cell_out})
    print(json.dumps({**json.loads(out.getvalue()), "flagged": len(box.flagged), "bodies": box.bodies, "timeout": box.timeout}))
    box.die_at = None

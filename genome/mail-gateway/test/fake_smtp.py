"""Runs the REAL send() against a mail server that lives in this file. argv: a JSON scenario; stdout: one JSON answer.

  breaks  where it goes wrong: connect · login · refused (the server says no) · handing (the connection dies while the
          mail is handed over) · goodbye (after the server took the mail)
  config  merged over a working one
  key     which message this is
"""
import contextlib
import importlib.util
import io
import json
import os
import smtplib
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("bridge", os.path.join(HERE, "..", "steps", "bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
os.environ["MAIL_PASSWORD"] = "not-a-password"

scenario = json.loads(sys.argv[1])
breaks = scenario.get("breaks")
taken = []


class Server:
    def __init__(self, _host, _port, timeout=None):
        if breaks == "connect":
            raise TimeoutError("timed out")

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if breaks == "goodbye":
            raise smtplib.SMTPResponseException(421, b"shutting down")

    def starttls(self): pass

    def login(self, *_):
        if breaks == "login":
            raise smtplib.SMTPAuthenticationError(535, b"bad credentials")

    def send_message(self, msg):
        if breaks == "refused":
            raise smtplib.SMTPRecipientsRefused({msg["To"]: (550, b"no such user")})
        if breaks == "handing":
            raise smtplib.SMTPServerDisconnected("Connection unexpectedly closed")
        if breaks == "silence":
            raise TimeoutError("The read operation timed out")
        taken.append(msg["Message-ID"])


bridge.smtplib.SMTP_SSL = bridge.smtplib.SMTP = Server
config = {"smtpHost": "h", "user": "me@example.org", **scenario.get("config", {})}
out = io.StringIO()
with contextlib.redirect_stdout(out), contextlib.suppress(SystemExit):
    bridge.send(config, {}, {"to": "you@example.org", "subject": "s", "text": "hi", "_messageKey": scenario.get("key", "send:1")})
print(json.dumps({**json.loads(out.getvalue()), "taken": taken}))

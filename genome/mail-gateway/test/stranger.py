"""Somebody else at the mail server's address: TLS with a certificate of their own. argv: the certificate, its key, and the
worker's request with "PORT" where the port goes. stdout: the worker's answer, and what the stranger got to hear."""
import json
import os
import socket
import ssl
import subprocess
import sys
import threading

cert, key, request = sys.argv[1:4]
heard = []
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(cert, key)
door = socket.create_server(("127.0.0.1", 0))


def serve():
    conn, _ = door.accept()
    try:
        with tls.wrap_socket(conn, server_side=True) as s:
            s.sendall(b"* OK hello\r\n")
            heard.append(s.recv(1000).decode("latin-1"))
    except OSError:
        pass  # the worker hung up when it saw the certificate


threading.Thread(target=serve, daemon=True).start()
worker = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "steps", "bridge.py")
r = subprocess.run([sys.executable, worker], input=request.replace('"PORT"', str(door.getsockname()[1])), capture_output=True, text=True, env={**os.environ, "MAIL_PASSWORD": "not-a-password"}, timeout=15)
print(json.dumps({**json.loads(r.stdout), "heard": heard}))

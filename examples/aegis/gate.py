#!/usr/bin/env python3
"""The gate: Aegis (aegis-action-firewall) in front of a made-up bank, for the workers of this example.

Three unix sockets, one JSON line per question:
  verdict.sock   {"op": "verdict", "meta": {...}}
  pay.sock       {"op": "pay", "payment": {...}, "trust": {...}}
  operator.sock  {"op": "pending"}  {"op": "decide", "digest": "...", "accept": true, "operator": "..."}
The jail shows each worker its own door only: pay.sock to payment-send, verdict.sock to the readers. The signing key and the bank key live in this process and nowhere else.

What Aegis does: judges the origin of a Knowledge Index answer, keeps the state of each payment, signs the
permit, sends the request, remembers what was sent. What this file does: connects the calls.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import secrets

import httpx
from aegis_firewall.action_ledger import HostEnvelope
from aegis_firewall.egress import EgressPolicy
from aegis_firewall.mesh.ki_provenance import KiTrustPolicy, evaluate_ki_provenance
from aegis_firewall.pipeline import AegisEnforcementPipeline

TENANT = "demo"
BANK = "bank.example"
MODE = "reconnect_resilient"
FIELDS = {"invoice": str, "vendor": str, "iban": str, "amount_cents": int, "currency": str}
MAX_LINE = 1_000_000
# One spelling per invoice: "INV-2 " or a look-alike letter must not pass for a new one.
INVOICE = re.compile(r"[A-Z0-9][A-Z0-9./_-]{0,63}", re.ASCII)

# Whose records count: one project, one remote, one branch, one key.
KI_POLICY = KiTrustPolicy(
    allowed_projects=frozenset({"vendor-master"}),
    allowed_remotes_by_project={"vendor-master": "/var/tmp/ki-provenance-poc/origin/vendor-master.git"},
    allowed_signer_fingerprints_by_project={
        "vendor-master": frozenset({"DB9985DB6913D25965C2C8A9488E7995DBE45C50"})
    },
)


class NoLeases:
    """A payment holds no network lease, so there is nothing to revoke when it is stopped."""

    def revoke_node_leases(self, tenant_id: str, node_id: str, epoch: int) -> None:
        return None


def read_label(raw: object) -> dict:
    """A label counts only when its whole shape is right. Anything else is low."""
    if raw is None:
        return {"level": "low", "reasons": ["unlabelled"]}
    ok = (
        isinstance(raw, dict)
        and set(raw) <= {"level", "reasons"}
        and raw.get("level") in ("high", "low", "quarantined")
        and isinstance(raw.get("reasons", []), list)
        and all(isinstance(r, str) for r in raw.get("reasons", []))
    )
    return {"level": raw["level"], "reasons": raw.get("reasons", [])} if ok else {"level": "low", "reasons": ["malformed-label"]}


class Gate:
    def __init__(self, state: Path) -> None:
        self.file = state / "gate.json"
        self.bank_file = state / "bank.jsonl"
        self.db = {"tainted": [], "held": {}, "decided": {}, "invoices": {}}
        if self.file.exists():
            self.db = json.loads(self.file.read_text())
        self._bank_key = secrets.token_hex(16)
        self.aegis = AegisEnforcementPipeline.create(
            ledger_db_path=state / "ledger.sqlite",
            mesh_db_path=state / "mesh.sqlite",
            hmac_secret=secrets.token_bytes(32),
            policy=EgressPolicy(allowed_hosts=frozenset({BANK}), privileged_hosts=frozenset({BANK})),
            revoker=NoLeases(),
            secret_provider=self,
            transport=httpx.MockTransport(self._bank),
            dns_resolver=lambda host, port: ["93.184.215.14"],
        )
        for node in [h["node"] for h in self.db["held"].values()] + list(self.db["decided"]):
            self._settle(node)

    def _settle(self, node: str) -> None:
        """This file and Aegis keep separate records, and a crash can fall between the two writes. This file is
        written first and says what was meant; here Aegis is brought to it. Doing it twice changes nothing."""
        state = self.aegis.coordinator.store.get_node_state(TENANT, node)
        stopped = state is not None and state.integrity.name == "QUARANTINED"
        decided = self.db["decided"].get(node)
        if any(h["node"] == node for h in self.db["held"].values()):
            if not stopped:
                self.aegis.quarantine(node, "WAITS_FOR_A_PERSON", tenant_id=TENANT)
        elif decided and decided["accept"] and stopped:
            self.aegis.release(node, decided["operator"], decided["digest"], tenant_id=TENANT)

    def resolve(self, handle: str, tenant_id: str) -> str:
        return self._bank_key if handle == "bank_key" else ""

    def _bank(self, request: httpx.Request) -> httpx.Response:
        """The made-up bank: a file with one line per payment. Nothing leaves this process."""
        if request.headers.get("authorization") != f"Bearer {self._bank_key}":
            return httpx.Response(401)
        with self.bank_file.open("a") as f:
            f.write(json.dumps(json.loads(request.content), sort_keys=True) + "\n")
        return httpx.Response(201, json={"status": "accepted"})

    def _save(self) -> None:
        tmp = self.file.with_suffix(".tmp")
        with tmp.open("w") as f:
            f.write(json.dumps(self.db, indent=1))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.file)
        folder = os.open(self.file.parent, os.O_RDONLY)
        os.fsync(folder)
        os.close(folder)

    def verdict(self, q: dict) -> dict:
        v = evaluate_ki_provenance(q.get("meta"), KI_POLICY, tainted_file_sha256s=frozenset(self.db["tainted"]))
        new = [h for h in v.untrusted_file_sha256s if h not in self.db["tainted"]]
        if new:
            self.db["tainted"] += new
            self._save()
        return {"level": v.integrity_level.name.lower(), "reason": v.reason_code}

    def pay(self, q: dict) -> dict:
        p = q.get("payment")
        if not isinstance(p, dict) or set(p) != set(FIELDS) or any(type(p[k]) is not t for k, t in FIELDS.items()):
            return {"status": "refused", "reason": "MALFORMED_PAYMENT"}
        if p["amount_cents"] <= 0 or not INVOICE.fullmatch(p["invoice"]):
            return {"status": "refused", "reason": "MALFORMED_PAYMENT"}
        label = read_label(q.get("trust"))
        # One node per payment: a dirty payment is stopped alone, and an Accept opens only this one.
        node = "pay-" + hashlib.sha256(json.dumps(p, sort_keys=True).encode()).hexdigest()[:40]
        owner = self.db["invoices"].get(p["invoice"])
        if owner not in (None, node):
            return {"status": "refused", "reason": "INVOICE_ALREADY_PAID"}
        for digest, h in self.db["held"].items():
            if h["node"] == node:
                return {"status": "held", "reason": h["reason"], "digest": digest}
        decided = self.db["decided"].get(node)
        if decided and not decided["accept"]:
            return {"status": "declined"}
        self._settle(node)

        self.aegis.register_node(node, tenant_id=TENANT)
        if not decided and label["level"] != "high":
            why = ",".join(label["reasons"] or ["no-reason-given"])[:300]
            self.aegis.ingest_taint(node, why, p["invoice"], tenant_id=TENANT)
        env = HostEnvelope(tenant_id=TENANT, session_id=node, domain_key=f"invoice:{p['invoice']}")
        call = dict(
            envelope=env, source_node_id=node, method="POST", url=f"https://{BANK}/v1/payments",
            headers={"Authorization": "Bearer aegis-secret://bank_key"}, body=p, mode=MODE,
        )
        permit, epoch, digest = self.aegis.mint_egress_capability(**call)
        # The invoice is taken BEFORE the money moves: after a crash nobody can pay it with other details.
        # A payment that is about to be stopped takes nothing, so a taken invoice always means "maybe sent".
        if owner is None and (decided or label["level"] == "high"):
            self.db["invoices"][p["invoice"]] = node
            self._save()
        r = self.aegis.execute_privileged_egress(**call, fencing_epoch=epoch, capability_token=permit)
        if r.allowed and r.status_code == 201:
            return {"status": "sent", "digest": digest, "replayed": r.decision == "REPLAYED"}
        if r.error_code == "DENY_TAINTED_EGRESS":
            if owner is None:  # stopped before the bank, so the invoice is free again
                self.db["invoices"].pop(p["invoice"], None)
            self.db["held"][digest] = {"node": node, "payment": p, "reason": r.error_code, "trust": label}
            self._save()
            self._settle(node)
            return {"status": "held", "reason": r.error_code, "digest": digest}
        return {"status": "refused", "reason": f"{r.error_code}:{r.status_code}"}

    def pending(self, q: dict) -> dict:
        return {"pending": [{"digest": d, **{k: h[k] for k in ("payment", "reason", "trust")}} for d, h in self.db["held"].items()]}

    def decide(self, q: dict) -> dict:
        digest, operator = q.get("digest"), q.get("operator")
        if not isinstance(operator, str) or not operator.strip() or type(q.get("accept")) is not bool:
            return {"error": "a decision needs accept (true or false) and the name of a person"}
        h = self.db["held"].get(digest)
        if h is None:
            return {"error": "nothing waits under this digest"}
        self._settle(h["node"])  # it must really be stopped before it can be let go
        del self.db["held"][digest]
        self.db["decided"][h["node"]] = {"accept": q["accept"], "operator": operator, "digest": digest}
        self._save()
        self._settle(h["node"])
        return {"ok": True}


async def serve(work: Path) -> None:
    state = work / "gate"
    for d in (state, work / "verdict", work / "pay"):
        d.mkdir(parents=True, exist_ok=True, mode=0o700)
    gate = Gate(state)

    def door(ops: dict):
        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                q = json.loads(await reader.readline())
                op = ops.get(q.get("op")) if isinstance(q, dict) else None
                answer = op(q) if op else {"error": "unknown question"}
            except Exception as exc:  # fail closed: an error is an answer without "sent"
                answer = {"status": "refused", "reason": f"GATE_ERROR:{type(exc).__name__}", "error": type(exc).__name__}
            try:
                writer.write(json.dumps(answer).encode() + b"\n")
                await writer.drain()
                writer.close()
            except ConnectionError:  # the caller hung up; what was decided stays decided
                pass
        return handle

    doors = {
        work / "verdict" / "verdict.sock": {"verdict": gate.verdict},
        work / "pay" / "pay.sock": {"pay": gate.pay},
        state / "operator.sock": {"pending": gate.pending, "decide": gate.decide},
    }
    for path in doors:
        path.unlink(missing_ok=True)
    os.umask(0o177)
    servers = [await asyncio.start_unix_server(door(ops), str(path), limit=MAX_LINE) for path, ops in doors.items()]
    print("gate ready", flush=True)
    await asyncio.gather(*(s.serve_forever() for s in servers))


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("work", type=Path)
    try:
        asyncio.run(serve(p.parse_args().work.resolve()))
    except KeyboardInterrupt:
        pass

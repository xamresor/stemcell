"""The real gate, stopped between two writes and started again. Run by ../run.ts; needs Aegis."""
import json
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from gate import Gate  # noqa: E402

HIGH, LOW = {"level": "high", "reasons": []}, {"level": "low", "reasons": ["test"]}
PAY = {"invoice": "INV-1", "vendor": "V-1", "iban": "LT121000011101001000", "amount_cents": 100, "currency": "EUR"}


class Crash(BaseException):
    pass


def crash_at(target: object, name: str, nth: int = 1, after: bool = False) -> None:
    real, seen = getattr(target, name), {"n": 0}

    def wrapped(*a, **k):
        seen["n"] += 1
        if seen["n"] != nth:
            return real(*a, **k)
        if after:
            real(*a, **k)
        raise Crash(name)

    setattr(target, name, wrapped)


def crashes(fn, *a) -> None:
    try:
        fn(*a)
    except Crash:
        return
    raise AssertionError("the planned crash did not happen")


def lines(d: Path) -> int:
    f = d / "bank.jsonl"
    return len(f.read_text().splitlines()) if f.exists() else 0


def paid_then_crash(d: Path) -> None:
    g = Gate(d)
    crash_at(g.aegis, "execute_privileged_egress", after=True)
    crashes(g.pay, {"payment": PAY, "trust": HIGH})
    assert lines(d) == 1
    g = Gate(d)
    other = g.pay({"payment": {**PAY, "amount_cents": 999}, "trust": HIGH})
    assert other["status"] == "refused" and lines(d) == 1, other
    g.pay({"payment": PAY, "trust": HIGH})
    assert lines(d) == 1, "the same payment went out twice"


def crash_around_hold(d: Path, after: bool) -> None:
    g = Gate(d)
    crash_at(g.aegis, "quarantine", after=after)
    crashes(g.pay, {"payment": PAY, "trust": LOW})
    g = Gate(d)
    waiting = g.pending({})["pending"]
    assert len(waiting) == 1, waiting
    assert g.pay({"payment": PAY, "trust": LOW})["status"] == "held"
    assert g.decide({"digest": waiting[0]["digest"], "accept": True, "operator": "Dana"}) == {"ok": True}
    assert g.pay({"payment": PAY, "trust": LOW})["status"] == "sent" and lines(d) == 1


def crash_around_accept(d: Path, after: bool) -> None:
    g = Gate(d)
    digest = g.pay({"payment": PAY, "trust": LOW})["digest"]
    crash_at(g.aegis, "release", after=after)
    crashes(g.decide, {"digest": digest, "accept": True, "operator": "Dana"})
    g = Gate(d)
    assert g.pending({}) == {"pending": []}
    assert g.pay({"payment": PAY, "trust": LOW})["status"] == "sent" and lines(d) == 1


def odd_labels(d: Path) -> None:
    g = Gate(d)
    for i, bad in enumerate(({"level": "high", "reasons": "x"}, {"level": "high", "reasons": [1]}, {"level": "high", "by": "me"}, "high", None)):
        r = g.pay({"payment": {**PAY, "invoice": f"ODD-{i}"}, "trust": bad})
        assert r["status"] == "held", (bad, r)
    assert lines(d) == 0


def _dir(d: Path) -> Path:
    d.mkdir()
    return d


def crash_then_decline(d: Path) -> None:
    g = Gate(d)
    crash_at(g.aegis, "execute_privileged_egress")
    crashes(g.pay, {"payment": PAY, "trust": LOW})
    g = Gate(d)
    digest = g.pay({"payment": PAY, "trust": LOW})["digest"]
    g.decide({"digest": digest, "accept": False, "operator": "Dana"})
    fixed = g.pay({"payment": {**PAY, "amount_cents": 90}, "trust": HIGH})
    assert fixed["status"] == "sent" and lines(d) == 1, fixed


def hiccup_at_hold(d: Path) -> None:
    g = Gate(d)
    crash_at(g.aegis, "quarantine")
    crashes(g.pay, {"payment": PAY, "trust": LOW})
    digest = g.pending({})["pending"][0]["digest"]  # the same gate goes on, no restart
    g.decide({"digest": digest, "accept": True, "operator": "Dana"})
    assert g.pay({"payment": PAY, "trust": LOW})["status"] == "sent" and lines(d) == 1


def order_of_reading(d: Path) -> None:
    """A documented limit, kept here so that nobody forgets it: Aegis knows only the letters it was shown."""
    answers = Path(__file__).resolve().parent.parent / "answers"
    meta = lambda name: json.loads((answers / name).read_text())["response"]["result"]["_meta"]
    assert Gate(_dir(d / "new")).verdict({"meta": meta("11-edge-email-inside-trusted-repo.json")})["level"] == "high"
    g = Gate(_dir(d / "seen"))
    g.verdict({"meta": meta("07-email-read.json")})
    assert g.verdict({"meta": meta("11-edge-email-inside-trusted-repo.json")})["level"] == "low"


CASES = {
    "a crash after the bank said yes: the invoice stays taken": paid_then_crash,
    "a crash before the stop: the payment still waits": lambda d: crash_around_hold(d, False),
    "a crash after the stop: the payment still waits": lambda d: crash_around_hold(d, True),
    "a crash before the release: Accept holds": lambda d: crash_around_accept(d, False),
    "a crash after the release: Accept holds": lambda d: crash_around_accept(d, True),
    "declined after a crash: the corrected invoice can be paid": crash_then_decline,
    "a hiccup at the stop, no restart: one Accept is enough": hiccup_at_hold,
    "a label of a wrong shape is low": odd_labels,
    "known limit: a letter filed under a good signature is caught only if it was read as a letter first": order_of_reading,
}
for name, case in CASES.items():
    with tempfile.TemporaryDirectory(prefix="sc-gate-") as tmp:
        case(Path(tmp))
    print(f"✅ {name}")

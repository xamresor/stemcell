# A payment through Stem Cell and Aegis

Four workers, recorded answers of [Knowledge Index](https://knowledge-index.sereda.lv), the real code of
[Aegis](https://github.com/Christianlamas062/aegis-action-firewall) (MIT, by Christian Lamas) at commit `a30b10e`, and a
made-up bank. The companies, people and account numbers are made up too.

```bash
npm install
npx tsx examples/aegis/run.ts     # the first run installs Aegis into ~/.cache, at that commit
```

It needs Python 3.11 or newer with `uv` or `python3-venv`, and `bubblewrap` for the jail. Without bubblewrap it
stops; `--without-jail` runs the line unprotected. After the install nothing goes to the internet.

## The line

```
letter ──► mail-in ─────┐
                        ├─► vendor-lookup ──► payment-send ──► Aegis ──► bank
timer ───► invoice-due ─┘    (Knowledge Index)    (no network)     ▲
                                                             a person: Accept / Decline
```

| Payment | What is wrong with it | What happens |
|---|---|---|
| INV-1 | nothing: the owner's list, a signed record | goes out by itself |
| INV-2 | the record was changed by an unsigned commit | waits; Accept sends it |
| INV-3 | a stranger's letter asks for a new IBAN | waits; Decline stops it for good |
| INV-4 | the same letter, saved into the trusted repository under a good signature | waits: Aegis remembers the file's hash |

The run also checks that a forged decision, an IBAN changed after Accept, a second payment of one invoice and a
payment without a label do not reach the bank. Before that, `test/gate_crash.py` stops the gate between two writes
and starts it again: the invoice stays taken, a held payment still waits, an Accept still holds.

## Who does what

- **Stem Cell** carries the trust label from worker to worker and only lowers it (`docs/LAYERS.md` R10). `config/organism.json`
  lists the workers the owner vouches for (`trust_carry`); `mail-in` is not one of them.
- **Aegis** judges the origin of each Knowledge Index answer, stops a low payment, signs the permit for a clean one and
  sends it once.
- **`gate.py`** connects the two over three unix sockets: one answers about the origin
  of a record, one takes payments, one is for the person. The jail shows each worker only the door it needs. The bank key and
  the signing key live only in that process. Each payment is a separate node in Aegis, so an Accept opens one payment
  with these exact details and no other.

## What this example does not prove

- **The label is not signed.** `payment-send` tells the gate which label the message had. Poisoned text cannot change
  it; a worker whose own code was replaced could lie.
- **A letter filed under a good signature is caught only if Aegis saw it as a letter first.** Whoever can sign a commit in
  the trusted repository decides what counts as a record.
- **The operator's door is a file on this machine.** The jail hides it from the workers, wherever the
  temporary folder is. Any other program of the same
  user can open it. A real install needs its own user for the gate and a login for the person.
- **The bank and its address are made up**, so Aegis's check of real addresses is not exercised.
- **The Knowledge Index answers are recorded.** With a live index, replace the file read in
  `genome/vendor-lookup/steps/lookup.mjs` with a `code_read` call that asks for `provenance: "git,blame,file"`.
  If Aegis's MCP proxy stands in front of that index, list the writing tools in `gated_write_tools`
  (`inbox_put`, `batch`, `run_code`): the list is empty by default, and an empty list lets a low caller write.
- **The keys are new at every start** of the gate; its lists of held and paid payments are kept in its folder.

`npm test` runs the same line with a stand-in for the gate (`test/stand-in.ts`), without Python.

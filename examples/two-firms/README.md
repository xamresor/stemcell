# A bakery and a mill, and nobody types an invoice

Two machines on one computer, each with its own workers, its own key and its own address book. The bakery's worker sees
that the flour runs out and orders. The mill's worker holds the order against the price list and sends the invoice. The
bakery's worker holds the invoice against the order. No person and no market place stands between them. The firms are
made up.

```bash
npm install
npx tsx examples/two-firms/run.ts     # about half a minute; it prints every command it types
```

```
bakery                                          mill
flour-order ─► courier ─► partner-gateway ═══► door ─► partner-gateway ─► order-invoice
                                                                                │
invoice-check ◄─ partner-gateway ◄─ door ◄═══ partner-gateway ◄─ courier ◄──────┘
```

The three workers in `genome/` are what each firm writes itself, about twenty lines each. The rest ships with Stem Cell.

## What it shows

- **It works without a person.** The order leaves, the invoice comes back and agrees with it, and both inboxes are empty.
- **Both hold the same two papers.** Each is signed by one firm and signed for by the other, so neither can say later
  that there was no order or that it said something else (`out/cells/partner-gateway/parcels/`).
- **A broken line loses nothing.** With the mill's door shut the order waits, goes again by itself, and counts once.
- **A person is asked when something is wrong**: a second invoice for the same order, a price that was not agreed, or a
  kind of message that the owner has not allowed yet.
- **A stranger gets nowhere.** An order signed with an unknown key is refused at the door.

## How two real firms do it

```bash
stem-cell partner card --name "Rye Bakery Ltd" --mail        # your card: send it to the mill in any way you like
stem-cell partner add mill <their card>                      # shows the letters of their key: compare them by telephone
stem-cell partner try mill                                   # a line there and a signature back
stem-cell partner takes mill invoice                         # what goes to your workers without asking you
```

`--mail` needs no server of your own: the parcels travel as attachments of ordinary letters, which a person can read as
well. With `--url https://…` they go straight to the door of the other machine (`stem-cell partner door`). A new partner
is asked about before each letter until you say otherwise. The format is in [docs/PARTNERS.md](../../docs/PARTNERS.md).

## What this example does not prove

- **A signature says who wrote it, not that it is true.** So the mill holds the order against its own prices, and the
  bakery holds the invoice against its own order. Workers without such a check would believe whatever a partner sends.
- **Nobody pays here.** The invoice ends on a list in `invoice-check`. A payment that a changed letter cannot redirect is
  the subject of [the other example](../aegis/README.md).
- **`--yes` replaces the telephone call** in which two people compare the key. Whoever skips it in real life trusts the
  mail that brought the card.

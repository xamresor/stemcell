# Firm talks to firm

What two machines say to each other, exactly enough to write the other side without Stem Cell. How to use it is
in [examples/two-firms](../examples/two-firms/README.md); why it is built this way is in `genome/partner-gateway`.

A worker here says "order this from the mill". This machine signs the order and carries it to the mill's machine, over
HTTP or as an attachment of an ordinary mail. The mill's machine signs for it. Later the invoice comes the same way in
the other direction. Nobody stands between the two firms, and each keeps both signatures.

## A parcel

Everything that travels is a **parcel**: a JWS in its short form ([RFC 7515](https://www.rfc-editor.org/rfc/rfc7515)),
signed with Ed25519. Its media type is `application/jose`. It has at most 60 000 characters.

The header is always these very characters: `{"alg":"EdDSA","typ":"stem-cell-parcel"}`. Anything else is refused, so
nobody can talk a reader into another way of signing.

The signed part is JSON:

| Field | What it is |
|---|---|
| `v` | `1` |
| `id` | the name of the parcel, 32 small hexadecimal digits. A parcel that comes twice under one name counts once |
| `from` | the public key it is signed with: 43 characters of base64url |
| `to` | the public key of whom it is for, or `"*"` on a card |
| `at` | when it was written, UTC: `2026-12-23T12:00:00.000Z` |
| `kind` | one word of small letters, digits and `_`: `order`, `invoice`, `price_list`. Not `to`, `text`, `subject`, `address`, `partner`, `kind`, `id`, `at` or `answers` |
| `body` | a table. What stands in it is between the two firms |
| `answers` | the `id` of the parcel it is an answer to, when there is one |

Three kinds belong to the format, and every other one belongs to you.

- **`card`** says who a firm is: `{name, mail?, url?}`, with at least one of the two addresses. `to` is `"*"`.
- **`receipt`** says "it is here": `{sha256}` of the text of the parcel, which stands in `answers`. It does not say that
  anybody agrees with the order. For that send a kind of your own, such as `order_confirmed`.
- **`hello`** is a trial, `{text}`. It is signed for, and nobody does anything with it.

## Who may send something

The two exchange cards in any way they like and compare the keys by telephone. What they read out is the first sixteen
hexadecimal digits of the SHA-256 of the key's 32 bytes, in four groups: `21fe-31df-a154-a261`.

A parcel is taken when its signature is right, its `from` is the key of a partner, its `to` is the own key, and no other
parcel has come under the same `id`. A kind that the owner has not allowed for this partner is shown to a person first,
and so is a parcel that is older than thirty days.

## By mail

One parcel in one mail, as an attachment of the type `application/jose`. The subject and the text are for a person and
count for nothing. The receipt comes back as a mail with an attachment of the same kind. Stem Cell reads only the letters
of a partner that have such an attachment, and leaves the others in the mailbox as they were.

## Over HTTP

The door speaks [A2A](https://a2a-protocol.org) 1.0 in its form for HTTP and JSON, as far as one message with one answer
goes. There are no tasks to ask about later, so this is no complete A2A server.

```
POST <url>/message:send
content-type: application/a2a+json
a2a-version: 1.0

{"message": {"messageId": "<id>", "role": "ROLE_USER",
             "parts": [{"text": "<the parcel>", "mediaType": "application/jose"}]}}
```

The answer to a parcel that was taken is `200` and the same with `"role": "ROLE_AGENT"` and the receipt as its part.
Check that the receipt is signed with the key of whom you wrote to. Any other answer is an error in the form of A2A,
`{"error": {"code", "status", "message"}}`:

| Status | What it means | What the sender does |
|---|---|---|
| 400, 403, 404, 409, 413 | not taken, and it will not be taken the next time either | shows it to a person |
| 408, 425, 429, 500 and above, or no answer | not now | sends the same parcel again: after 1, 4 and 16 minutes, then once an hour for a day |

`GET <url>/card` gives the card to everybody, and `GET <url>/.well-known/agent-card.json` says the same to a program
of A2A. The door answers on its own machine only. A server with https stands in front of it; https is needed because
a parcel is signed and not encrypted.

## An example to check yours against

The keys are the published ones of RFC 8032, so never use them. The bakery's key is
`11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo`, and the mill's is `PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw`. The bakery
orders with `{"number":"B-17","item":"rye flour","kg":500}`:

```
eyJhbGciOiJFZERTQSIsInR5cCI6InN0ZW0tY2VsbC1wYXJjZWwifQ.eyJ2IjoxLCJpZCI6IjUwZDg1OGUwOTg1ZWNjN2Y2MDQxO
GFhZjBjYzVhYjU4IiwidG8iOiJQVUFYdy1oRGlWcVN0d3FuVFJ0LXZKeVlMTTh1eEphTXdNMVY4U3IwWmd3IiwiYXQiOiIyMDI2L
TEyLTIzVDEyOjAwOjAwLjAwMFoiLCJraW5kIjoib3JkZXIiLCJib2R5Ijp7Im51bWJlciI6IkItMTciLCJpdGVtIjoicnllIGZsb
3VyIiwia2ciOjUwMH0sImZyb20iOiIxMXFZQVlLeENyZlZTXzdUeVdRSE9nN2hjdlBhcGlNbHJ3SWFhUGNIVVJvIn0.Sb9vvqv54
ywiNgt2czc4b31B51RMPjeNonlc73mWzoXsmUr_ymMQIcSzDB4MYFKchRIpOoP_SqPEd4THYIR3DA
```

The mill signs for it:

```
eyJhbGciOiJFZERTQSIsInR5cCI6InN0ZW0tY2VsbC1wYXJjZWwifQ.eyJ2IjoxLCJpZCI6IjFhMGE1OGNmYWJhN2Q4Y2NkMGIzN
jhhZGI1Y2NhMzJiIiwidG8iOiIxMXFZQVlLeENyZlZTXzdUeVdRSE9nN2hjdlBhcGlNbHJ3SWFhUGNIVVJvIiwiYXQiOiIyMDI2L
TEyLTIzVDEyOjAwOjAwLjAwMFoiLCJraW5kIjoicmVjZWlwdCIsImJvZHkiOnsic2hhMjU2IjoiMDY0NjMxODFkZDU2ZTY5NTExM
jYwNzk0MDgxNjQxODI1NDlkYWU5ZTkyZTU5ZGM5Yzg0YjAwZjU3Y2ZhMWMyNyJ9LCJhbnN3ZXJzIjoiNTBkODU4ZTA5ODVlY2M3Z
jYwNDE4YWFmMGNjNWFiNTgiLCJmcm9tIjoiUFVBWHctaERpVnFTdHdxblRSdC12SnlZTE04dXhKYU13TTFWOFNyMFpndyJ9.wfHc
jKEYi6RBp5rZOHCuA15ifXKlRhedD8CB7XaOUM0w9Ch-Yry1czuoGpKMn95a07SZFOmxlESdY6qDWNCPBQ
```

(One line each; broken here so that they fit.)

## What it does not do

- **It says who wrote something, not that it is true.** A worker has to hold an order against its own prices, and an
  invoice against its own order.
- **It hides nothing.** By mail a parcel can be read by the mail servers on the way, like any letter.
- **It does not say what an order looks like.** The fields of `body` are agreed between the two firms. For invoices that
  a tax office must read there are standards (Peppol, EN 16931), and this is none of them.
- **A lost key is a new firm.** There is no office that takes keys back. The partner removes the old card and adds the new
  one, after a telephone call.

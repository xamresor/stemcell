// The eyes and the hands of the apprentice, against a mailbox in memory. The same worker was tried on a real Dovecot
// server on 2026-12-23, and the fake answers the way that one did.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManifest } from "@stem-cell/cell";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const skip = spawnSync("python3", ["--version"]).status === 0 ? false : "no python3 on this machine";

interface Seen { id: string; at: string; kinds: string[]; title: string; place: string; [mark: string]: unknown }
interface Answer {
  ok: boolean;
  needsHuman?: boolean;
  error?: string;
  output?: { emit?: { type: string; payload: { items?: Seen[]; more?: boolean }; idempotency_key: string; after_ms?: number }[]; moved?: number; stayed?: { why: string }[]; left?: number };
  did?: { what: string; n: number; to: string; content: { about: string }[] }[];
  wrote: string[];
  lies: Record<string, string[]>;
}
interface Letter { id: string; from: string; subject?: string; days?: number; in: string[]; seen?: boolean; answered?: boolean; head?: Record<string, string> }

function run(t: { after(f: () => void): void }, scenario: { letters: Letter[]; acts: Record<string, unknown>[]; [more: string]: unknown }): Answer[] {
  const out = mkdtempSync(join(tmpdir(), "habits-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const p = spawnSync("python3", [join(HERE, "test", "fake_box.py"), JSON.stringify(scenario), out], { encoding: "utf8", timeout: 20_000 });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.trim().split("\n").map((l) => JSON.parse(l) as Answer);
}
const named = (id: string): string => createHash("sha256").update(`<${id}@x>`).digest("hex").slice(0, 20);
const seen = (a: Answer): Seen[] => (a.output?.emit ?? []).flatMap((e) => e.payload.items ?? []);
const told = (a: Answer): unknown[] => seen(a).map((s) => [s.title, s.place, s["ours"] === true, s["undone"] === true]).sort();
const places = (a: Answer): Record<string, string> => Object.fromEntries(seen(a).map((s) => [s.title, s.place]));
const FOLDERS = { Trash: "\\HasNoChildren \\Trash", Junk: "\\Junk", Sent: "\\Sent", Drafts: "\\Drafts", Archive: "", "&BCEERwQ1BEIEMA-": "" };
const letter = (id: string, folder: string, more: Partial<Letter> = {}): Letter => ({ id, from: "anna@firm.example", subject: id, in: [folder], ...more });

test("where a letter lies says what became of it, and looking changes nothing", { skip }, (t) => {
  const letters = [letter("a", "INBOX"), letter("b", "Trash"), letter("c", "Archive"), letter("d", "&BCEERwQ1BEIEMA-", { seen: true }), letter("e", "Junk"), letter("f", "Drafts"), letter("old", "Archive", { days: 400 })];
  const [first, again, next] = run(t, { folders: FOLDERS, letters, acts: [{ look: "k1" }, { look: "k1" }, { look: "k2" }] });
  assert.deepEqual(places(first!), { a: "inbox", b: "trash", c: "archive", d: "folder:Счета", e: "junk" });
  assert.equal(seen(first!).find((s) => s.title === "d")!["read"], true);
  assert.deepEqual(first!.wrote, []);
  assert.deepEqual(again!.output, first!.output, "the same message again gives the same: what it said may not have left");
  assert.deepEqual([seen(next!), next!.output!.emit!.length], [[], 1], "and a look at which nothing is new says that, too");
});

test("what the owner does between two looks is told, and only that", { skip }, (t) => {
  const letters = ["a", "b", "c", "d"].map((id) => letter(id, "INBOX"));
  const reply = letter("reply", "Sent", { head: { "In-Reply-To": "<c@x>" } });
  const acts = [{ look: "k1" }, { put: { a: ["Trash"], b: [] } }, { mark: { d: "\\Seen" } }, { look: "k2" }];
  const [, second] = run(t, { folders: FOLDERS, letters: [...letters, { ...reply, in: ["Sent"] }], acts });
  assert.deepEqual(places(second!), { a: "trash", b: "trash", d: "inbox" }, "b lies nowhere any more: it was deleted at once");
  assert.equal(seen(second!).find((s) => s.title === "d")!["read"], true);
  const [first] = run(t, { folders: FOLDERS, letters: [...letters, reply], acts: [{ look: "k1" }] });
  assert.equal(seen(first!).find((s) => s.title === "c")!["answered"], true, "an answer lies among the sent letters");
});

test("in Gmail a letter lies in several folders at once, and the views of it are no places", { skip }, (t) => {
  const folders = { "[Gmail]": "\\Noselect", "[Gmail]/All Mail": "\\All", "[Gmail]/Trash": "\\Trash", "[Gmail]/Starred": "\\Flagged", "[Gmail]/Important": "\\Important", Bills: "" };
  const all = "[Gmail]/All Mail";
  const letters = [
    letter("open", "INBOX", { in: ["INBOX", all, "[Gmail]/Important"] }),
    letter("archived", all, { in: [all, "[Gmail]/Starred"] }),
    letter("filed", all, { in: [all, "Bills"] }),
    letter("labelled", all, { in: ["INBOX", all, "Bills"] }),
  ];
  const acts = [{ look: "k1" }, { do: { items: [{ id: named("open"), to: "archive" }, { id: named("labelled"), to: "archive" }] } }, { look: "k2" }];
  const [first, done, next] = run(t, { folders, letters, acts });
  assert.deepEqual(places(first!), { open: "inbox", archived: "archive", filed: "folder:Bills", labelled: "inbox" });
  assert.deepEqual([done!.output!.moved, done!.lies["INBOX"]], [2, []]);
  assert.deepEqual(seen(done!).map((s) => [s.title, s.place, s["ours"]]).sort(), [["labelled", "folder:Bills", true], ["open", "archive", true]], "its label is where it lies, and that is no doing of the owner's");
  assert.deepEqual(seen(next!), []);
});

test("it moves what it was told and nothing else, and leaves what the owner is at", { skip }, (t) => {
  const letters = ["a", "b", "star", "answered", "other"].map((id) => letter(id, "INBOX"));
  const items = [{ id: named("a"), to: "trash" }, { id: named("b"), to: "folder:Счета" }, { id: named("star"), to: "trash" }, { id: named("answered"), to: "trash" }, { id: "nobody", to: "trash" }];
  const acts = [{ look: "k1" }, { mark: { star: "\\Flagged", answered: "\\Answered" } }, { do: { key: "d1", items } }, { do: { key: "d1", items } }, { do: { key: "d2", items } }];
  const [, done, again, other] = run(t, { folders: FOLDERS, letters, acts });
  assert.deepEqual([done!.lies["INBOX"], done!.lies["Trash"], done!.lies["&BCEERwQ1BEIEMA-"], done!.wrote], [["answered", "other", "star"], ["a"], ["b"], ["MOVE", "MOVE"]]);
  assert.deepEqual(done!.did!.map((d) => [d.what, d.n, d.to, d.content.map((c) => c.about)]), [["letters moved to trash", 1, "me@firm.example", ["a"]], ["letters moved to Счета", 1, "me@firm.example", ["b"]]]);
  assert.deepEqual(seen(done!).filter((s) => s["ours"]).map((s) => s.title).sort(), ["a", "b"], "whoever asked hears at once where they lie now");
  assert.deepEqual([again!.wrote, again!.did, again!.output], [[], done!.did, done!.output], "the same message twice does no harm, and its receipt is not lost");
  assert.deepEqual([other!.output!.moved, other!.wrote, other!.did], [0, [], []]);
});

test("what the owner has put back, or somewhere else, is told as undone", { skip }, (t) => {
  const letters = ["back", "at once", "elsewhere", "fine"].map((id) => letter(id, "INBOX"));
  const items = letters.map((l) => ({ id: named(l.id), to: "archive" }));
  const acts = [{ look: "k1" }, { do: { items } }, { put: { "at once": ["INBOX"] } }, { look: "k2" }, { put: { back: ["INBOX"], elsewhere: ["Trash"] } }, { look: "k3" }];
  const [, , soon, later] = run(t, { folders: FOLDERS, letters, acts });
  assert.deepEqual(told(soon!), [["at once", "inbox", false, true]]);
  assert.deepEqual(told(later!), [["back", "inbox", false, true], ["elsewhere", "trash", false, true]]);
});

test("the connection breaks while it moves: what has gone is known, and what has not is no doing of anybody's", { skip }, (t) => {
  const letters = ["a", "b"].map((id) => letter(id, "INBOX"));
  const items = letters.map((l) => ({ id: named(l.id), to: "archive" }));
  // seven questions for the first look, one for the heads, one for each move, and then the look that follows
  const acts = [{ look: "k1" }, { do: { items } }, { put: { a: ["INBOX"] } }, { look: "k2" }];
  const [, half, , ] = run(t, { folders: FOLDERS, letters, acts, dieAt: 10 });
  assert.deepEqual([half!.output!.moved, half!.lies["INBOX"], seen(half!)], [1, ["b"], []]);
  assert.match(half!.output!.stayed![0]!.why, /the connection broke/);
  assert.deepEqual(told(run(t, { folders: FOLDERS, letters, acts, dieAt: 10 })[2]!), [["a", "inbox", false, true]], "b was asked for and never went");
  assert.deepEqual(told(run(t, { folders: FOLDERS, letters, acts, dieAt: 11 })[2]!), [["a", "inbox", false, true], ["b", "archive", true, false]]);
});

test("a server that cannot move copies and removes that one letter; one that can do neither is not made to", { skip }, (t) => {
  const acts = [{ look: "k1" }, { do: { items: [{ id: named("a"), to: "trash" }] } }];
  const [, can] = run(t, { folders: FOLDERS, letters: [letter("a", "INBOX")], acts, can: "UIDPLUS" });
  assert.deepEqual([can!.output!.moved, can!.wrote], [1, ["COPY", "STORE", "EXPUNGE"]]);
  const [, cannot] = run(t, { folders: FOLDERS, letters: [letter("a", "INBOX")], acts, can: "IDLE" });
  assert.deepEqual([cannot!.ok, cannot!.wrote, cannot!.lies["INBOX"]], [false, [], ["a"]]);
  assert.match(cannot!.error!, /neither MOVE a letter nor remove a single one/);
});

test("a folder that is gone stops its letters, and a person hears of it", { skip }, (t) => {
  const acts = [{ look: "k1" }, { do: { items: [{ id: named("a"), to: "folder:Bills" }] } }];
  const [, a] = run(t, { folders: FOLDERS, letters: [letter("a", "INBOX")], acts });
  assert.deepEqual([a!.ok, a!.needsHuman, a!.wrote], [false, true, []]);
  assert.match(a!.error!, /has no folder "Bills" any more/);
});

test("a long past is read in parts, the inbox first, and nothing is taken for deleted meanwhile", { skip }, (t) => {
  const letters = [...["a", "b"].map((id) => letter(id, "INBOX")), ...["c", "d", "e"].map((id) => letter(id, "Archive"))];
  const acts = [{ look: "k1" }, { put: { a: ["Archive"] } }, { look: "k2" }, { look: "k3" }];
  const [first, second, third] = run(t, { folders: FOLDERS, letters, acts, config: { maxPerLook: 3 } });
  assert.deepEqual([Object.values(places(first!)).filter((p) => p === "inbox").length, first!.output!.left], [2, 2]);
  assert.equal(first!.output!.emit![0]!.payload.more, true);
  assert.deepEqual(first!.output!.emit!.at(-1), { type: "task.comms.mail_look_due", payload: { why: "the rest of the letters" }, idempotency_key: "more:k1", after_ms: 1000 });
  assert.equal(second!.output!.left, 0);
  assert.equal(places(second!)["a"], "archive");
  assert.deepEqual([seen(third!), third!.output!.emit!.length, third!.output!.emit![0]!.payload.more], [[], 1, false]);
});

test("the connection breaks: nothing is written down, and the next look sees it all", { skip }, (t) => {
  const letters = [letter("a", "INBOX"), letter("b", "Trash")];
  const [broken, next] = run(t, { folders: FOLDERS, letters, acts: [{ look: "k1" }, { look: "k1" }], dieAt: 4 });
  assert.deepEqual([broken!.ok, broken!.needsHuman], [false, false]);
  assert.deepEqual(places(next!), { a: "inbox", b: "trash" });
});

test("a folder that was numbered anew is read anew, and no letter is taken for another one", { skip }, (t) => {
  const letters = [letter("a", "INBOX"), letter("b", "INBOX")];
  const acts = [{ look: "k1" }, { renumber: "INBOX" }, { do: { items: [{ id: named("a"), to: "trash" }] } }, { look: "k2" }, { do: { items: [{ id: named("a"), to: "trash" }] } }];
  const [, blind, look, done] = run(t, { folders: FOLDERS, letters, acts });
  assert.deepEqual([blind!.output!.moved, blind!.wrote], [0, []]);
  assert.deepEqual(seen(look!), [], "they are the same letters in the same place");
  assert.deepEqual(done!.lies["Trash"], ["a"]);
});

test("the kinds of a letter: the narrowest first, and a whole domain only for what machines send", { skip }, (t) => {
  const letters = [
    letter("1", "INBOX", { from: "Shop <News@mail.shop.example>", subject: "=?utf-8?B?0KHRh9GR0YIg4oSWIDEyMw==?=", head: { "List-Unsubscribe": "<mailto:x>", "List-Id": "Offers <offers.shop.example>" } }),
    letter("2", "INBOX", { from: "Anna <anna@gmail.com>", subject: "Re: Fwd: offer 12/2026 for the new shop" }),
    letter("3", "INBOX", { from: "no-reply@bank.co.uk", subject: "Your statement for 11.2026 is ready" }),
    letter("4", "INBOX", { from: "alerts@tracker.example", subject: "", head: { "Auto-Submitted": "auto-generated" } }),
  ];
  const [a] = run(t, { letters, acts: [{ look: "k1" }] });
  const kinds = Object.fromEntries(seen(a!).map((s) => [s.kinds.find((k) => !k.includes("·")), s.kinds]));
  assert.deepEqual(kinds["news@mail.shop.example"], ["news@mail.shop.example · Счёт № #", "news@mail.shop.example · <offers.shop.example>", "news@mail.shop.example", "@shop.example"]);
  assert.deepEqual(kinds["anna@gmail.com"], ["anna@gmail.com · offer # for the", "anna@gmail.com"]);
  assert.deepEqual(kinds["no-reply@bank.co.uk"], ["no-reply@bank.co.uk · Your statement for #", "no-reply@bank.co.uk", "@bank.co.uk"]);
  assert.deepEqual(kinds["alerts@tracker.example"], ["alerts@tracker.example", "@tracker.example"]);
});

test("the manifest: it may move letters and send none, its password is its own, and no model is asked", () => {
  const m = parseManifest(readFileSync(join(HERE, "cell.toml"), "utf8"));
  assert.deepEqual([m.effects, m.health?.env, m.needs.includes("model")], [["territory.write"], ["MAIL_WATCH_PASSWORD"], false]);
});

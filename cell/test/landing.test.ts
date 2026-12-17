import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LANDING_CONTRACT,
  canonicalJson,
  checkPin,
  hashFile,
  keyFingerprint,
  manifestDigest,
  signManifest,
  unsafePath,
  verifyPackage,
  verifySignature,
  writePin,
  type LandingManifest,
} from "../src/landing.js";

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function packaged(files: Record<string, string> = { "a.txt": "hello", "b/c.txt": "world" }) {
  const root = mkdtempSync(join(tmpdir(), "sc3-pkg-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  const manifest: LandingManifest = {
    landing_contract: LANDING_CONTRACT,
    id: "stem-cell-organism",
    version: "3.0.0",
    built_at: "2026-08-01T06:00:00.000Z",
    commands: { health: "npx tsx scripts/stem-cell.ts health" },
    requires: { runtime: { node: ">=22" } },
    contents: Object.keys(files)
      .sort()
      .map((rel) => ({ path: rel, ...hashFile(join(root, rel)) })),
  };
  return { root, manifest, files: Object.keys(files).sort(), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("canonical JSON does not depend on key order — otherwise the signature would", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
});

test("a signed manifest verifies, and a changed one does not", () => {
  const { privateKeyPem, publicKeyPem } = keys();
  const { manifest, cleanup } = packaged();
  const signed = signManifest(manifest, privateKeyPem, keyFingerprint(publicKeyPem));
  assert.equal(verifySignature(signed, publicKeyPem), true);
  assert.equal(verifySignature({ ...signed, version: "3.0.1" }, publicKeyPem), false);
  cleanup();
});

test("a signature from another key is refused", () => {
  const mine = keys();
  const theirs = keys();
  const { manifest, cleanup } = packaged();
  const signed = signManifest(manifest, theirs.privateKeyPem);
  assert.equal(verifySignature(signed, mine.publicKeyPem), false);
  cleanup();
});

test("the digest ignores the signature field, so signing is not circular", () => {
  const { privateKeyPem } = keys();
  const { manifest, cleanup } = packaged();
  const signed = signManifest(manifest, privateKeyPem);
  const { signature: _dropped, ...unsigned } = signed;
  assert.equal(manifestDigest(signed), manifestDigest(unsigned));
  cleanup();
});

test("an intact signed package passes the whole gate", () => {
  const { privateKeyPem, publicKeyPem } = keys();
  const { root, manifest, files, cleanup } = packaged();
  const signed = signManifest(manifest, privateKeyPem, keyFingerprint(publicKeyPem));
  const verdict = verifyPackage(root, signed, files, { publicKeyPem });
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.signatureChecked, true);
  cleanup();
});

test("a modified file is caught even when the signature is valid", () => {
  const { privateKeyPem, publicKeyPem } = keys();
  const { root, manifest, files, cleanup } = packaged();
  const signed = signManifest(manifest, privateKeyPem);
  writeFileSync(join(root, "a.txt"), "tampered");
  const verdict = verifyPackage(root, signed, files, { publicKeyPem });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.problems[0]?.problem, "modified");
  cleanup();
});

// A package that grew a file in transit is not the package that was signed. This is also the check
// that makes forging a cell into a live release impossible — an unlisted file is refused.
test("a file that was added is refused, not ignored", () => {
  const { privateKeyPem, publicKeyPem } = keys();
  const { root, manifest, files, cleanup } = packaged();
  const signed = signManifest(manifest, privateKeyPem);
  writeFileSync(join(root, "extra.txt"), "surprise");
  const verdict = verifyPackage(root, signed, [...files, "extra.txt"], { publicKeyPem });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.problems.some((p) => p.problem === "unlisted"));
  cleanup();
});

test("a traversing path never gets read, let alone written", () => {
  assert.equal(unsafePath("../../etc/passwd"), true);
  assert.equal(unsafePath("/etc/passwd"), true);
  assert.equal(unsafePath("a\\b"), true);
  assert.equal(unsafePath("genome/day-brief/cell.toml"), false);
});

test("an unsigned package is refused by a target that requires a signature", () => {
  const { root, manifest, files, cleanup } = packaged();
  assert.equal(verifyPackage(root, manifest, files).ok, false);
  assert.equal(verifyPackage(root, manifest, files, { requireSignature: false }).ok, true, "development is allowed to opt out, deliberately and visibly");
  cleanup();
});

test("a package with no health command cannot land — nothing could decide switch versus rollback", () => {
  const { root, manifest, files, cleanup } = packaged();
  const crippled = { ...manifest, commands: { health: "" } };
  assert.match(verifyPackage(root, crippled, files, { requireSignature: false }).reasons.join(" "), /no health command/);
  cleanup();
});

test("a newer package shape is refused rather than half-understood", () => {
  const { root, manifest, files, cleanup } = packaged();
  const future = { ...manifest, landing_contract: 99 };
  assert.match(verifyPackage(root, future, files, { requireSignature: false }).reasons.join(" "), /landing_contract 99/);
  cleanup();
});

// The pin. What actually happens to a landed release is not an attack: somebody connects, edits a
// file to fix something, and leaves — and nobody knows, including them.
test("the pin catches an edit made after landing", () => {
  const { root, cleanup } = packaged();
  const instance = mkdtempSync(join(tmpdir(), "sc3-inst-"));
  writePin(instance, root, "3.0.0", ["a.txt", "b/c.txt"]);
  assert.deepEqual(checkPin(instance, root).drift, [], "nothing changed yet");

  writeFileSync(join(root, "a.txt"), "quick fix over ssh");
  const after = checkPin(instance, root);
  assert.equal(after.version, "3.0.0");
  assert.deepEqual(after.drift, [{ path: "a.txt", problem: "modified" }]);

  rmSync(join(root, "b/c.txt"));
  assert.equal(checkPin(instance, root).drift.length, 2);
  rmSync(instance, { recursive: true, force: true });
  cleanup();
});

test("an unpinned instance says so rather than reporting everything is fine", () => {
  const { root, cleanup } = packaged();
  const instance = mkdtempSync(join(tmpdir(), "sc3-inst-"));
  const res = checkPin(instance, root);
  assert.equal(res.pinned, false);
  assert.deepEqual(res.drift, [], "and an empty drift list on an unpinned instance must not read as green");
  rmSync(instance, { recursive: true, force: true });
  cleanup();
});

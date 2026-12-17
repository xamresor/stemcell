// The organism as a deliverable: a self-describing, signed package.
//
// Without this, "deploy" means "copy the repo and hope". A landing package answers the four questions
// a stranger's server asks before running our code: what is this (id, version, contract), is it intact
// (a sha256 per file), is it ours (one signature over the manifest digest), and how do I run, check
// and stop it (declared commands). Everything the target must decide is in one file.
//
// The chain of trust is deliberately short: the manifest lists a hash for every file, and the
// signature covers the manifest's digest. Verify the signature, then verify the files — one public key
// on the target protects every byte.
//
// And a signature is a LABEL, not a lock (docs/LAYERS.md R6). It says where this came from and that
// nothing changed on the way. It does not, and cannot, control what the owner of the machine does
// afterwards — any check we write, they can switch off. Pretending otherwise would be selling a
// protection that does not exist.
//
// `landing_contract` versions the SHAPE of the package, independently of the organism inside it. A
// target that understands contract 1 can install a newer organism; a package that changes the shape
// bumps this and says so out loud.
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { loadJson, saveJson } from "@stem-cell/medium";

export const LANDING_CONTRACT = 1;

export interface LandingFile {
  /** relative to the package root — forward slashes, no "..", no leading "/" */
  path: string;
  sha256: string;
  bytes: number;
}

export interface LandingCommands {
  /** prepare the unpacked release in place (deps, build). Runs BEFORE health. */
  install?: string;
  start?: string;
  /** must exit 0 on a healthy release — the gate that decides switch versus rollback */
  health: string;
  /** stop what start began; must be safe to run when nothing is running */
  stop?: string;
}

export interface LandingRequirements {
  /** advisory strings the target checks and reports, never guesses around */
  runtime?: Record<string, string>;
  /** ENV KEY NAMES the release needs — names only. A value here would be a leaked secret. */
  env?: string[];
  ports?: number[];
  /** effect classes the release will exercise, mirroring the cells' declarations */
  effects?: string[];
}

export interface LandingManifest {
  landing_contract: number;
  id: string;
  version: string;
  built_at: string;
  /** informational; the signature is what proves origin */
  builder?: string;
  commands: LandingCommands;
  requires: LandingRequirements;
  contents: LandingFile[];
  /** base64 ed25519 signature over the canonical digest of this manifest without `signature` */
  signature?: string;
  key_id?: string;
}

/** Canonical JSON: keys sorted at every level, no insignificant whitespace — otherwise the signature
 *  would depend on the order somebody's JSON serializer happened to use. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

export function hashFile(path: string): { sha256: string; bytes: number } {
  return { sha256: sha256(readFileSync(path)), bytes: statSync(path).size };
}

/** The bytes a signature covers: the manifest minus `signature`, canonicalised, then hashed. */
export function manifestDigest(m: LandingManifest): string {
  const { signature: _drop, ...rest } = m;
  return sha256(canonicalJson(rest));
}

export function signManifest(m: LandingManifest, privateKeyPem: string, keyId?: string): LandingManifest {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`landing: a signing key must be ed25519, got ${key.asymmetricKeyType}`);
  const withId: LandingManifest = { ...m, ...(keyId ? { key_id: keyId } : {}) };
  return { ...withId, signature: cryptoSign(null, Buffer.from(manifestDigest(withId), "utf8"), key).toString("base64") };
}

/** Fingerprint of a public key — sha256 of its DER, first 16 hex chars. Used as `key_id`. */
export function keyFingerprint(publicKeyPem: string): string {
  return sha256(createPublicKey(publicKeyPem).export({ type: "spki", format: "der" }) as Buffer).slice(0, 16);
}

export function verifySignature(m: LandingManifest, publicKeyPem: string): boolean {
  if (!m.signature) return false;
  return cryptoVerify(null, Buffer.from(manifestDigest(m), "utf8"), createPublicKey(publicKeyPem), Buffer.from(m.signature, "base64"));
}

export interface VerifyProblem {
  path: string;
  problem: "missing" | "modified" | "unlisted" | "unsafe-path";
  detail?: string;
}

/** A path is safe when it stays inside the package: relative, forward slashes, no traversal. */
export function unsafePath(p: string): boolean {
  return p.startsWith("/") || p.includes("\\") || p.split("/").some((seg) => seg === ".." || seg === "");
}

/**
 * Check an unpacked package against its manifest. Anything present but UNLISTED is reported too: a
 * package that grew a file in transit is not the package that was signed.
 */
export function verifyContents(root: string, m: LandingManifest, actualFiles: string[]): VerifyProblem[] {
  const problems: VerifyProblem[] = [];
  const listed = new Set<string>();
  for (const f of m.contents) {
    listed.add(f.path);
    if (unsafePath(f.path)) {
      problems.push({ path: f.path, problem: "unsafe-path" });
      continue;
    }
    let actual: { sha256: string; bytes: number };
    try {
      actual = hashFile(join(root, f.path));
    } catch {
      problems.push({ path: f.path, problem: "missing" });
      continue;
    }
    if (actual.sha256 !== f.sha256) {
      problems.push({ path: f.path, problem: "modified", detail: `expected ${f.sha256.slice(0, 12)}…, found ${actual.sha256.slice(0, 12)}…` });
    }
  }
  for (const p of actualFiles) if (!listed.has(p)) problems.push({ path: p, problem: "unlisted" });
  return problems;
}

export interface VerifyOptions {
  /** PEM of the public key this target trusts. Omitted = origin not checked (development only). */
  publicKeyPem?: string;
  requireSignature?: boolean;
}

export interface VerifyVerdict {
  ok: boolean;
  reasons: string[];
  problems: VerifyProblem[];
  signatureChecked: boolean;
}

/** The whole gate in one call: contract → signature → contents. */
export function verifyPackage(root: string, m: LandingManifest, actualFiles: string[], opts: VerifyOptions = {}): VerifyVerdict {
  const reasons: string[] = [];
  const requireSignature = opts.requireSignature ?? true;
  if (m.landing_contract !== LANDING_CONTRACT) {
    reasons.push(`landing_contract ${m.landing_contract} is not supported by this target (expects ${LANDING_CONTRACT})`);
  }
  if (!m.commands?.health) reasons.push("the manifest declares no health command — nothing could decide switch versus rollback");

  let signatureChecked = false;
  if (opts.publicKeyPem) {
    signatureChecked = true;
    if (!verifySignature(m, opts.publicKeyPem)) reasons.push("the signature does not match the configured public key");
  } else if (requireSignature && !m.signature) {
    reasons.push("the package is unsigned and this target requires a signature");
  } else if (requireSignature && m.signature) {
    reasons.push("the package is signed but no public key is configured here — origin cannot be verified");
  }

  const problems = verifyContents(root, m, actualFiles);
  if (problems.length) {
    reasons.push(
      `${problems.length} file problem(s): ${problems.slice(0, 3).map((p) => `${p.path} ${p.problem}`).join(", ")}${problems.length > 3 ? " …" : ""}`,
    );
  }
  return { ok: reasons.length === 0, reasons, problems, signatureChecked };
}

// ── the pin: what protects a landed release from a well-meant edit ─────────────
//
// The manifest's hashes are checked once, at landing. After that the release sits on a machine people
// have shell access to, and the thing that actually happens is not an attack: someone connects, edits
// a file to fix something quickly, and leaves. The organism is now not the one we shipped, and nobody
// knows — including the person who edited it.
//
// So the hashes are ALSO written into the instance's settings and rechecked at boot. Say plainly what
// this is: protection against accident, not against an adversary. On a machine whose owner is not us,
// there is no protection against the owner, and a check they can switch off is not a lock.

export const PIN_FILE = join("out", "pin.json");

export interface Pin {
  /** the release this pin describes */
  version: string;
  /** the release DIRECTORY it describes. Since 4.0.0 a directory is `<version>+<signature>`, so two
   *  landings of one version with different content are two directories and cannot be confused. */
  release?: string;
  pinned_at: string;
  /** path → sha256, for the open layers a person is tempted to edit in place */
  files: Record<string, string>;
}

/** A file that appeared after the landing, and who — if anyone — vouched for it. */
export interface Appearance {
  path: string;
  /** the instance's own signature over this file, when a local forge left one */
  signedBy?: string;
}

export interface Drift {
  path: string;
  /** `appeared` = a file nobody listed and nobody vouched for. It was invisible to the pin until now. */
  problem: "missing" | "modified" | "appeared";
}

export function writePin(instanceRoot: string, releaseRoot: string, version: string, files: string[], nowMs = Date.now()): Pin {
  const pin: Pin = { version, release: basename(releaseRoot), pinned_at: new Date(nowMs).toISOString(), files: {} };
  for (const rel of files.sort()) pin.files[rel] = hashFile(join(releaseRoot, rel)).sha256;
  saveJson(join(instanceRoot, PIN_FILE), pin);
  return pin;
}

export function readPin(instanceRoot: string): Pin | undefined {
  const pin = loadJson<Pin | null>(join(instanceRoot, PIN_FILE), null);
  return pin ?? undefined;
}

/** What changed since the release was pinned. An empty list is the whole point. */
/**
 * Has anything changed since the landing?
 *
 * Three answers, and the third one had to be added: `modified`, `missing`, and **appeared**. The pin used
 * to walk only the files it had listed, which means a file that was never in the release was invisible to
 * it — a smuggled script is caught at landing by `verifyContents`, but one written afterwards was not
 * caught by anything at all. Measured 2026-08-02: `checkPin` reported an intact pin over a tree with a new
 * file in it.
 *
 * An appearance is not automatically wrong. A cell forged on this machine is a legitimate new file, and the
 * organism is supposed to be able to grow one. The difference is provenance: a locally forged cell carries
 * the INSTANCE's signature, so `appeared` splits into "vouched for by this instance" and "nobody vouched
 * for this", and only the second is drift. That is `docs/LAYERS.md` R6 doing its actual job — a signature
 * says where something came from; it never stops the owner of the machine from putting a file there.
 */
/** What a release calls itself, so a pin can be told whether it is even about this tree. */
export function releaseVersion(releaseRoot: string): string | undefined {
  for (const [file, read] of [
    ["package.json", (t: string) => (JSON.parse(t) as { version?: string }).version],
    ["VERSION", (t: string) => t.trim()],
  ] as const) {
    try {
      const v = read(readFileSync(join(releaseRoot, file), "utf8"));
      if (v) return v;
    } catch {
      // a release that does not say its version is not a reason to fail a check about hashes
    }
  }
  return undefined;
}

/**
 * A pin is a statement about ONE release, and it must say so.
 *
 * Found by landing (2026-08-18): the health check that runs INSIDE a new release, before anything is
 * switched, compared that release's files against the pin of the release still live — and reported every
 * genuinely-new file as drift. Landing a new version was therefore blocked by the previous version's pin,
 * which is not a safety property, it is a stuck door. Worse, it had been invisible: the one landing where
 * it should have fired was a recovery in which the pin file had been deleted by hand.
 *
 * So: when the tree being checked is a different release than the pin was written for, the answer is not
 * "drift", it is "this pin does not describe this tree".
 */
export function checkPin(instanceRoot: string, releaseRoot: string, opts: { walk?: (root: string) => string[]; localKeyId?: string } = {}): { pinned: boolean; version?: string; forVersion?: string; otherRelease?: boolean; drift: Drift[]; appeared: Appearance[] } {
  const pin = readPin(instanceRoot);
  if (!pin) return { pinned: false, drift: [], appeared: [] };
  // A pin describes ONE release. Since 4.0.0 that is a directory name carrying the content's signature,
  // which is exact; for pins written by an older release the version is all there is, and it still catches
  // the case this exists for — a health check running inside a release the pin was not written for.
  const hereDir = basename(releaseRoot);
  const hereVersion = releaseVersion(releaseRoot);
  const differentRelease = pin.release ? pin.release !== hereDir : Boolean(pin.version && hereVersion && pin.version !== hereVersion);
  if (differentRelease) {
    return { pinned: false, version: hereVersion ?? hereDir, forVersion: pin.release ?? pin.version, otherRelease: true, drift: [], appeared: [] };
  }
  const drift: Drift[] = [];
  for (const [rel, expected] of Object.entries(pin.files)) {
    try {
      if (hashFile(join(releaseRoot, rel)).sha256 !== expected) drift.push({ path: rel, problem: "modified" });
    } catch {
      drift.push({ path: rel, problem: "missing" });
    }
  }

  const appeared: Appearance[] = [];
  const actual = (opts.walk ?? walkRelease)(releaseRoot);
  const local = readLocalSignatures(instanceRoot);
  for (const rel of actual) {
    if (rel in pin.files) continue;
    const signature = local[rel];
    if (signature !== undefined) {
      appeared.push({ path: rel, signedBy: signature });
      continue;
    }
    // Nobody vouched for it, so it is drift with a name — exactly like a modified file.
    drift.push({ path: rel, problem: "appeared" });
    appeared.push({ path: rel });
  }
  return { pinned: true, version: pin.version, drift, appeared };
}

/** Everything in the release, minus what belongs to the machine rather than to the artifact. */
export function walkRelease(root: string, dir = root, acc: string[] = []): string[] {
  let entries: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    // node_modules is installed, out/ and runs/ are the instance's, and a symlink is the state link
    if (e.name === "node_modules" || e.name === "out" || e.name === "runs" || e.name === ".git" || e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkRelease(root, full, acc);
    else acc.push(relative(root, full).split("\\").join("/"));
  }
  return acc;
}

/**
 * The INSTANCE's signatures over files it forged itself.
 *
 * Ours carry our release key; a cell written on this machine cannot, and signing it with ours would be a
 * lie about where it came from. So a local forge records `out/forged.json` — path → signature by the
 * instance's own key — and provenance becomes visible from the file itself (LAYERS R6).
 */
export const FORGED_FILE = join("out", "forged.json");

export function readLocalSignatures(instanceRoot: string): Record<string, string> {
  const raw = loadJson<{ files?: Record<string, string> }>(join(instanceRoot, FORGED_FILE), {});
  return raw.files ?? {};
}

/** Vouch for files this instance forged, with the instance's own key. Additive: a second forge adds. */
export function recordForged(instanceRoot: string, releaseRoot: string, files: string[], privateKeyPem: string): Record<string, string> {
  const current = readLocalSignatures(instanceRoot);
  for (const rel of files) {
    const { sha256: digest } = hashFile(join(releaseRoot, rel));
    // the same primitive the release signature uses: ed25519 signs the digest itself, and there is no
    // second way to sign in this file for somebody to pick the weaker one by accident
    current[rel] = cryptoSign(null, Buffer.from(digest), createPrivateKey(privateKeyPem)).toString("base64");
  }
  saveJson(join(instanceRoot, FORGED_FILE), { files: current, updated_at: new Date().toISOString() });
  return current;
}

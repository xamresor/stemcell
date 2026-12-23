// The layer rule, asked of trees that break it in every spelling we know.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { layerViolations } from "../lint-layers.js";

const NOTHING = { values: new Map<string, string>(), untested: new Map<string, string>() };

function broken(t: { after(fn: () => void): void }, files: Record<string, string>, allowed = NOTHING): string[] {
  const root = mkdtempSync(join(tmpdir(), "sc-lint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return layerViolations(root, allowed).map((v) => `${v.rule[0]} ${v.file}`);
}

test("the medium and the cell reach upward in no spelling: path, package, dynamic, require, re-export, type", (t) => {
  assert.deepEqual(
    broken(t, {
      "medium/src/a.ts": 'import { Cell } from "@stem-cell/cell";\nimport type { X } from "../../cell/src/x.js";\n',
      "medium/src/b.mts": 'export const y = () => import("../../genome/a/steps/x.js");\n',
      "medium/src/c.cjs": 'require("../../cell/src/x.js");\n',
      "cell/src/d.ts": 'export * from "../../genome/a/steps/x.js";\nimport "@stem-cell/crm-view";\n',
      "cell/src/fine.ts": '// from "../../genome/a"\nimport { z } from "@stem-cell/medium";\nexport const s = "/genome/";\n',
    }),
    ["2 cell/src/d.ts:1", "2 cell/src/d.ts:2", "3 medium/src/a.ts:1", "3 medium/src/a.ts:2", "3 medium/src/b.mts:1", "3 medium/src/c.cjs:1"],
  );
});

const tested = { "genome/a/cell.toml": "", "genome/a/test/a.test.ts": 'import { loadManifest } from "@stem-cell/cell";\n' };

test("a step takes types from the shared part and nothing else; its tests may use all of it", (t) => {
  const files = {
    ...tested,
    "genome/a/steps/types.ts": 'import type { StepContext } from "@stem-cell/cell";\nimport { type StepResult } from "@stem-cell/cell";\n',
    "genome/a/steps/value.ts": 'import { loadManifest, type StepResult } from "@stem-cell/cell";\n',
    "genome/a/steps/late.mjs": 'const { loadJson } = await import("@stem-cell/medium");\n',
  };
  assert.deepEqual(broken(t, files), ["4 genome/a/steps/late.mjs:1", "4 genome/a/steps/value.ts:1"]);
  const known = { ...NOTHING, values: new Map([["genome/a/steps/value.ts", "why"], ["genome/a/steps/late.mjs", "why"]]) };
  assert.deepEqual(broken(t, files, known), []);
  assert.deepEqual(broken(t, tested, known), ["6 genome/a/steps/value.ts", "6 genome/a/steps/late.mjs"], "an exception nobody needs is named too");
});

test("a connection to whoever answers is named, in the spellings that look right as well", (t) => {
  const mail = `import imaplib, smtplib, ssl
a = imaplib.IMAP4_SSL(host, int(cfg.get("port", 993)), timeout=60)
b = imaplib.IMAP4_SSL(
    host, int(cfg.get("port", 993)),
    ssl_context=ssl.create_default_context(),
)
with smtplib.SMTP(host) as s:
    s.starttls()
    s.starttls(context=tls)
c = ssl._create_unverified_context()
`;
  const files = { ...tested, "genome/a/steps/mail.py": mail, "genome/a/steps/web.ts": 'export const o = { rejectUnauthorized: false };\n', "genome/a/test/fake.py": "imaplib.IMAP4_SSL(host)\n" };
  assert.deepEqual(broken(t, files), ["7 genome/a/steps/mail.py:10", "7 genome/a/steps/mail.py:2", "7 genome/a/steps/mail.py:8", "7 genome/a/steps/web.ts:1"]);
});

test("code outside steps/ and a worker with no tests are named", (t) => {
  assert.deepEqual(broken(t, { ...tested, "genome/a/run.mts": "", "genome/b/cell.toml": "", "genome/b/test/seed.ts": "" }), ["1 genome/a/run.mts", "5 genome/b"]);
});

#!/usr/bin/env tsx
// The gate that makes the layers real.
//
// In v2 the boundary between "machinery" and "what this cell does" was written in prose, and
// fourteen cells quietly crossed it: about 1600 lines of plumbing ended up inside cells, most of it
// declarations wearing TypeScript's clothes (`probes:` in fourteen cells, `needs:` in fourteen).
// Nobody did anything wrong — a rule that only a human can check is a rule that drifts.
//
// So it is checked here, and it is part of `npm run check`:
//
//   1. a cell contains no code outside its genome — no cell.ts, no plumbing (invariant 2)
//   2. layer 2 does not import a gene — machinery that knows one cell by name is not machinery
//   3. the medium imports neither, because the layer below must not know what stands on it
//   4. a worker's steps import the shared part as TYPES only: a step is handed what it needs
//   5. a worker that ships is born with tests. `node --test` over an empty folder is green, so nothing else asks
//   6. an exception from these that nobody needs any more is taken off the list
//   7. a password goes only to a server that has proved who it is
//
// Imports are read with the TypeScript parser. The first version matched `from ".../genome/"` line by line, and
// `import("…")` or `from "@stem-cell/cell"` walked straight past it (2026-12-22).
//
// Exit 1 with the file and the reason. No auto-fix: the fix is a decision about where code belongs.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { trustsAnybody } from "../cell/src/genomes.js";

export interface Violation {
  file: string;
  rule: string;
  why: string;
}

type Layer = "medium" | "cell" | "genome";

/**
 * Steps that call the shared part today. Each is a known debt with its reason; the list may only get shorter.
 * A new line here is a decision about the design, not a way to make this check quiet.
 */
const VALUE_IMPORTS_ALLOWED = new Map([
  ["genome/cell-smith/steps/survey.ts", "the smith reads other workers' manifests, and there must be one parser"],
  ["genome/cell-smith/steps/verify.ts", "the smith asks a draft the same health questions the landing will ask"],
  ["genome/revision-audit/steps/gather-step.ts", "the audit reads every worker's manifest and layered settings"],
]);

/** Shipped workers with no test yet. Same terms: it may only get shorter. */
const UNTESTED_ALLOWED = new Map<string, string>();

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "out") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const CODE = /\.([cm]?[jt]s|[jt]sx|py|sh)$/;
const SCRIPT = /\.([cm]?[jt]s|[jt]sx)$/;

interface Import {
  what: string;
  line: number;
  typeOnly: boolean;
}

/** `import type …`, and `import { type A, type B }` — nothing of the module is left when the program runs. */
function isTypeOnly(clause: ts.ImportClause | undefined): boolean {
  if (!clause) return false; // `import "x"` runs x
  if (clause.isTypeOnly) return true;
  const named = clause.namedBindings;
  return !clause.name && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
}

function importsOf(file: string): Import[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: Import[] = [];
  const add = (node: ts.Node, what: ts.Node | undefined, typeOnly: boolean): void => {
    if (what && ts.isStringLiteralLike(what)) found.push({ what: what.text, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, typeOnly });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) add(node, node.moduleSpecifier, isTypeOnly(node.importClause));
    else if (ts.isExportDeclaration(node)) add(node, node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node, node.argument.literal, true);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")) add(node, node.arguments[0], false);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Which layer an import lands in, whether it is spelled as a path or as a package name. */
function layerOf(root: string, file: string, what: string): Layer | undefined {
  const pkg = /^@stem-cell\/([^/]+)/.exec(what)?.[1];
  if (pkg) return pkg === "cell" || pkg === "medium" ? pkg : "genome";
  if (!what.startsWith(".")) return undefined;
  const top = relative(root, resolve(dirname(file), what)).split("/")[0];
  return top === "cell" || top === "medium" || top === "genome" ? top : undefined;
}

// Allowed inside genome/<name>/: cell.toml, config.json, steps/**, test/**, prompts, docs.
// Anything executable anywhere else is machinery that leaked downward.
function codeOutsideSteps(root: string): Violation[] {
  const genome = join(root, "genome");
  return walk(genome)
    .filter((file) => CODE.test(file) && !["steps", "test"].includes(relative(genome, file).split("/")[1] ?? ""))
    .map((file) => ({
      file: relative(root, file),
      rule: "1 · a cell contains no code outside its genome",
      why: "this is machinery, not a gene — move it into cell/ and declare what you needed in cell.toml",
    }));
}

const UPWARD: { from: Layer; forbidden: Layer[]; rule: string; why: string }[] = [
  {
    from: "cell",
    forbidden: ["genome"],
    rule: "2 · layer 2 does not import a gene",
    why: "machinery that knows one cell by name is not machinery — take it as data or as a port",
  },
  {
    from: "medium",
    forbidden: ["cell", "genome"],
    rule: "3 · the medium imports neither layer above it",
    why: "the medium can be anything only if it does not know what stands on it",
  },
];

function reachingUpward(root: string): Violation[] {
  return UPWARD.flatMap(({ from, forbidden, rule, why }) =>
    walk(join(root, from))
      .filter((file) => SCRIPT.test(file))
      .flatMap((file) =>
        importsOf(file)
          .filter((i) => forbidden.includes(layerOf(root, file, i.what)!))
          .map((i) => ({ file: `${relative(root, file)}:${i.line}`, rule, why })),
      ),
  );
}

function stepsCallingTheEngine(root: string, allowed: ReadonlyMap<string, string>): Violation[] {
  const genome = join(root, "genome");
  return walk(genome)
    .filter((file) => SCRIPT.test(file) && relative(genome, file).split("/")[1] === "steps" && !allowed.has(relative(root, file)))
    .flatMap((file) =>
      importsOf(file)
        .filter((i) => !i.typeOnly && ["cell", "medium"].includes(layerOf(root, file, i.what) ?? ""))
        .map((i) => ({
          file: `${relative(root, file)}:${i.line}`,
          rule: "4 · a step imports the shared part as types only",
          why: `write \`import type\`, or take what ${i.what} gave you from the step's context`,
        })),
    );
}

function untested(root: string, allowed: ReadonlyMap<string, string>): Violation[] {
  const genome = join(root, "genome");
  if (!existsSync(genome)) return [];
  return readdirSync(genome)
    .filter((name) => existsSync(join(genome, name, "cell.toml")) && !allowed.has(name))
    .filter((name) => !walk(join(genome, name, "test")).some((f) => /\.test\.(ts|mjs|js)$/.test(f)))
    .map((name) => ({ file: `genome/${name}`, rule: "5 · a worker is born with tests", why: "its `npm test` finds no file and is green for that reason — write one test in test/" }));
}

function trusting(root: string): Violation[] {
  const genome = join(root, "genome");
  if (!existsSync(genome)) return [];
  return readdirSync(genome).flatMap((name) =>
    trustsAnybody(join(genome, name)).map((at) => ({ file: `genome/${name}/${at}`, rule: "7 · the other side proves who it is", why: "this connection checks no certificate, so a password goes to whoever answers. In Python: context=ssl.create_default_context()" })),
  );
}

export interface Exceptions {
  values: ReadonlyMap<string, string>;
  untested: ReadonlyMap<string, string>;
}

const NONE: ReadonlyMap<string, string> = new Map();

/** An exception nobody needs any more would quietly cover the next mistake in the same place. */
function staleExceptions(root: string, allowed: Exceptions): Violation[] {
  const values = new Set(stepsCallingTheEngine(root, NONE).map((v) => v.file.replace(/:\d+$/, "")));
  const names = new Set(untested(root, NONE).map((v) => v.file.replace("genome/", "")));
  const stale = [...[...allowed.values.keys()].filter((k) => !values.has(k)), ...[...allowed.untested.keys()].filter((k) => !names.has(k))];
  return stale.map((file) => ({ file, rule: "6 · the exception list only gets shorter", why: "this one is no longer needed — delete its line in scripts/lint-layers.ts" }));
}

export function layerViolations(root: string, allowed: Exceptions = { values: VALUE_IMPORTS_ALLOWED, untested: UNTESTED_ALLOWED }): Violation[] {
  return [
    ...codeOutsideSteps(root),
    ...reachingUpward(root),
    ...stepsCallingTheEngine(root, allowed.values),
    ...untested(root, allowed.untested),
    ...trusting(root),
    ...staleExceptions(root, allowed),
  ];
}

function main(): number {
  const violations = layerViolations(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  if (!violations.length) {
    console.log("✅ layers hold — medium → cell → genome, and nothing reaches upward");
    return 0;
  }
  console.error(`❌ ${violations.length} layer violation(s)\n`);
  for (const v of violations) {
    console.error(`  ${v.file}`);
    console.error(`    broke: ${v.rule}`);
    console.error(`    fix:   ${v.why}\n`);
  }
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());

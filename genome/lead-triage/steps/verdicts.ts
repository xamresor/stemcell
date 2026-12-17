// The pure half: the model's answer plus the list that was sent, in — verdicts out, with every way the
// answer can be wrong named rather than smoothed over.
export interface Verdict {
  id: string;
  fit: "keep" | "drop";
  why: string;
  pay: string;
  role: string;
}
export interface Judged {
  verdicts: Verdict[];
  problems: string[];
}

/** JSON-per-line, tolerant of a stray fence or a blank line, intolerant of anything else. */
export function parseVerdicts(answer: string, sentIds: string[]): Judged {
  const problems: string[] = [];
  const allowed = new Set(sentIds);
  const seen = new Set<string>();
  const verdicts: Verdict[] = [];

  const lines = answer
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("```"));

  for (const line of lines) {
    if (!line.startsWith("{")) {
      problems.push(`a line that is not a verdict: ${line.slice(0, 60)}`);
      continue;
    }
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      problems.push(`unparseable line: ${line.slice(0, 60)}`);
      continue;
    }
    const id = String(o["id"] ?? "").trim();
    const fit = String(o["fit"] ?? "").trim().toLowerCase();
    const why = String(o["why"] ?? "").trim();
    if (!allowed.has(id)) {
      // The failure this whole function exists for: a verdict about a listing nobody sent.
      problems.push(`verdict for an id that was never sent: ${id || "(empty)"}`);
      continue;
    }
    if (seen.has(id)) {
      problems.push(`two verdicts for ${id} — the second is ignored`);
      continue;
    }
    if (fit !== "keep" && fit !== "drop") {
      problems.push(`${id}: fit is "${fit}", which is neither keep nor drop`);
      continue;
    }
    if (why.length < 3) {
      problems.push(`${id}: kept or dropped without a reason`);
      continue;
    }
    seen.add(id);
    verdicts.push({
      id,
      fit,
      why: why.slice(0, 200),
      pay: String(o["pay"] ?? "unknown").trim().slice(0, 80) || "unknown",
      role: String(o["role"] ?? "").trim().slice(0, 60),
    });
  }

  for (const id of sentIds) if (!seen.has(id)) problems.push(`no verdict came back for ${id}`);
  return { verdicts, problems };
}

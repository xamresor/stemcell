// Redaction on INGEST — the pure half.
//
// `looksLikeSecret` in layer 2 works on config KEYS. Free text has no keys, so this recognises secrets by
// SHAPE: known token prefixes, bot tokens, long hex/base64 runs, and "password: xxx" / "token = xxx" pairs. A
// match becomes [REDACTED:<kind>] — the kind survives so the sentence still reads, the value is gone before
// the text touches a disk or a model. False positives cost a word in a sentence; a false negative costs a
// secret in a run record. The trade-off is chosen accordingly.
export interface Redaction { kind: string; count: number }

const RULES: { kind: string; re: RegExp }[] = [
  { kind: "OPENAI_KEY", re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { kind: "ANTHROPIC_KEY", re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { kind: "GITHUB_TOKEN", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { kind: "SLACK_TOKEN", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "TELEGRAM_BOT_TOKEN", re: /\b\d{8,11}:[A-Za-z0-9_-]{30,}\b/g },
  { kind: "AWS_KEY", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: "PRIVATE_KEY", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  // "password: hunter2", "пароль = hunter2", "token: abc…" — the label stays, the value goes
  { kind: "PASSWORD", re: /((?:password|passwd|pwd|пароль|parole|secret|api[_ -]?key|token|токен)\s*[:=]\s*)(["']?)[^\s"']{4,}\2/gi },
  { kind: "HEX_SECRET", re: /\b[a-f0-9]{40,}\b/gi },
];

export function redactText(text: string): { text: string; redactions: Redaction[] } {
  let out = text;
  const counts = new Map<string, number>();
  for (const { kind, re } of RULES) {
    out = out.replace(re, (whole: string, label?: string) => {
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      return kind === "PASSWORD" && typeof label === "string" ? `${label}[REDACTED:${kind}]` : `[REDACTED:${kind}]`;
    });
  }
  return { text: out, redactions: [...counts.entries()].map(([kind, count]) => ({ kind, count })) };
}

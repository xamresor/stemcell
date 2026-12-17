// The pure half: does this letter claim anything nobody authorised?
//
// FIRST VERSION WAS WRONG, and its own test caught it (2026-08-18). It tried to DETECT technology by shape
// — a capitalised ASCII word — and in a Latvian letter "Redzēju" and "Strādāju" became "Redz" and "Str",
// so a perfectly honest letter was refused for claiming three inventions that do not exist. A detector that
// guesses what a technology looks like cannot work in a mixed-language corpus.
//
// So it is inverted: we do not detect technologies, we RECOGNISE them from a lexicon. A word is only ever
// flagged if it is a known technology, brand or certification AND it appears neither in the applicant's own
// facts nor in the listing being answered. The trade-off is stated plainly: an invented technology missing
// from the lexicon slips through, while natural language never trips it. For a check whose whole purpose is
// to stop a job application from inventing experience, a false negative costs a review; a false positive
// costs every honest letter.
//
// The years claim is checked the same mechanical way: a letter may not claim more years than the deployment
// says the applicant has.

/** Known technologies, brands and certifications. Flagged only when unauthorised — never used to praise. */
export const TECH_LEXICON = [
  "aws", "azure", "gcp", "google cloud", "kubernetes", "k8s", "openshift", "terraform", "ansible", "puppet", "chef",
  "jenkins", "circleci", "travis", "argocd", "helm", "istio", "prometheus", "grafana", "datadog", "splunk",
  "java", "kotlin", "swift", "objective-c", "c#", ".net", "asp.net", "golang", "rust", "scala", "perl", "ruby", "rails",
  "django", "flask", "fastapi", "symfony", "yii", "codeigniter", "zend", "cakephp", "spring", "hibernate",
  "wordpress", "drupal", "joomla", "magento", "shopify", "woocommerce", "prestashop", "bitrix", "1c", "sap", "salesforce",
  "dynamics", "netsuite", "odoo", "hubspot", "zoho", "servicenow", "sharepoint",
  "react", "angular", "svelte", "ember", "backbone", "jquery", "next.js", "nuxt", "flutter", "react native", "ionic",
  "swiftui", "xamarin", "unity", "unreal", "godot",
  "mongodb", "cassandra", "dynamodb", "couchbase", "neo4j", "clickhouse", "snowflake", "bigquery", "databricks",
  "hadoop", "spark", "kafka", "pulsar", "airflow", "dbt", "tableau", "powerbi", "power bi", "looker", "qlik",
  "tensorflow", "pytorch", "keras", "scikit-learn", "huggingface", "langchain", "llamaindex", "vertex", "sagemaker",
  "solidity", "ethereum", "blockchain", "hyperledger",
  "salesforce certified", "aws certified", "azure certified", "cissp", "pmp", "scrum master", "safe", "itil", "ceh",
  "oracle certified", "cka", "ckad", "gcp certified", "prince2", "six sigma", "toefl", "ielts",
] as const;

export interface ClaimCheck { unauthorised: string[]; checked: number }

function allowedVocabulary(vocabulary: string[], listingText: string, listingTitle: string): Set<string> {
  const allowed = new Set<string>(vocabulary.map((v) => v.toLowerCase()));
  for (const w of `${listingText} ${listingTitle}`.toLowerCase().split(/[^\p{L}\p{N}+#._-]+/u)) {
    if (w.length > 1) allowed.add(w);
  }
  // multi-word phrases from the listing, so "power bi" in an advert authorises discussing it
  const flat = `${listingText} ${listingTitle}`.toLowerCase();
  for (const t of TECH_LEXICON) if (t.includes(" ") && flat.includes(t)) allowed.add(t);
  return allowed;
}

export function checkClaims(letter: string, vocabulary: string[], listingText: string, listingTitle: string): ClaimCheck {
  const allowed = allowedVocabulary(vocabulary, listingText, listingTitle);
  const found = new Set<string>();
  let checked = 0;
  for (const term of TECH_LEXICON) {
    const pattern = term.includes(" ") || /[.#+]/.test(term)
      ? term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      : `\\b${term}\\b`;
    // matched against the letter as WRITTEN, so the report names what a person would search for
    const hit = new RegExp(pattern, "iu").exec(letter);
    if (!hit) continue;
    checked++;
    if (!allowed.has(term)) found.add(hit[0]);
  }
  return { unauthorised: [...found], checked };
}

/** «12 gadus», «15 years», «20 лет» — a letter may not grow the applicant's career. */
export function checkYears(letter: string, maxYears: number): string[] {
  const problems: string[] = [];
  for (const m of letter.matchAll(/(\d{1,2})\s*(?:\+\s*)?(?:years?|gadus?|gadi|лет|года?)\b/giu)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > maxYears) problems.push(`claims ${n} years of experience; the facts say at most ${maxYears}`);
  }
  return problems;
}

export function checkLetter(
  o: { id: string; subject: string; letter: string },
  listing: { text: string; title: string },
  rules: { vocabulary: string[]; minChars: number; maxChars: number; floorEurPerHour: number; maxYears?: number },
): string[] {
  const problems: string[] = [];
  const letter = o.letter ?? "";
  if (letter.length < rules.minChars) problems.push(`too short (${letter.length} characters)`);
  if (letter.length > rules.maxChars) problems.push(`too long (${letter.length} characters)`);
  if (!o.subject || o.subject.length < 3) problems.push("no subject line");
  for (const stub of [/\bTODO\b/i, /\bTBD\b/i, /\{\{/, /\[insert/i, /lorem ipsum/i, /XXX/]) {
    if (stub.test(letter) || stub.test(o.subject ?? "")) problems.push(`unfilled stub ${stub}`);
  }
  for (const m of letter.matchAll(/(\d{1,3})\s*(?:€|eur|euro)\s*(?:\/|per|stundā|в час|an hour|hour)/gi)) {
    const rate = Number(m[1]);
    if (Number.isFinite(rate) && rate < rules.floorEurPerHour) problems.push(`names ${rate} EUR/hour, below the floor of ${rules.floorEurPerHour}`);
  }
  problems.push(...checkYears(letter, rules.maxYears ?? 13));
  const claims = checkClaims(letter, rules.vocabulary, listing.text, listing.title);
  if (claims.unauthorised.length) problems.push(`claims nobody authorised: ${claims.unauthorised.slice(0, 8).join(", ")}`);
  return problems;
}

/**
 * Pull JSON objects out of a model's answer, however it decided to format it.
 *
 * The strict version required one object per line, and a real run (2026-08-19) broke it in the two ways a
 * model actually deviates: it pretty-printed the object across several lines, and it appended a sentence of
 * commentary. Both were refused, a $0.10 draft was thrown away, and the reason read like a fabrication
 * check firing — which it was not.
 *
 * The line drawn here matters: tolerance about FORMAT, strictness about CONTENT. This function will accept
 * an object wrapped, indented or surrounded by prose; what an object may CLAIM is still decided downstream,
 * where an id nobody sent or a technology nobody authorised is still refused.
 */
export function extractObjects(answer: string): { objects: Record<string, unknown>[]; problems: string[] } {
  const objects: Record<string, unknown>[] = [];
  const problems: string[] = [];
  const text = answer.replace(/```[a-z]*\n?/gi, "");
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") { if (depth === 0) start = i; depth++; continue; }
    if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        try {
          const o = JSON.parse(slice) as Record<string, unknown>;
          objects.push(o);
        } catch {
          problems.push(`an object that would not parse: ${slice.slice(0, 60)}`);
        }
        start = -1;
      }
      if (depth < 0) depth = 0;
      continue;
    }
  }
  return { objects, problems };
}

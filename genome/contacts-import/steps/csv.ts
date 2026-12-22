// The pure half: CSV text → rows → the fields a card needs. No disk.
//
// A small RFC-4180 reader (quotes, doubled quotes, newlines inside quotes, CRLF), and a header table that
// maps the names spreadsheets actually use onto ours. LinkedIn's export puts three lines of notes ABOVE the
// header; they are skipped by looking for the first line that contains a known column.

export interface Row { first_name: string; last_name: string; emails: string[]; organisation?: string; title?: string; linkedin_url?: string; last_contact?: string; tags: string[] }

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      rows.push(row); // empty lines are kept, so a row index IS a line number (rowsFrom skips them as data)
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

/** header aliases, lowercased, without punctuation */
const HEADERS: Record<string, keyof Row | "name"> = {
  "first name": "first_name", firstname: "first_name", "given name": "first_name", vorname: "first_name", "имя": "first_name", "vārds": "first_name",
  "last name": "last_name", lastname: "last_name", surname: "last_name", "family name": "last_name", nachname: "last_name", "фамилия": "last_name", "uzvārds": "last_name",
  name: "name", "full name": "name", "display name": "name",
  email: "emails", "e mail": "emails", "email address": "emails", "e mail address": "emails", "email 1 value": "emails", "primary email": "emails",
  company: "organisation", organisation: "organisation", organization: "organisation", "organization name": "organisation", employer: "organisation", "компания": "organisation",
  position: "title", title: "title", "job title": "title", role: "title", "organization title": "title",
  url: "linkedin_url", linkedin: "linkedin_url", "linkedin url": "linkedin_url", "profile url": "linkedin_url",
  "connected on": "last_contact", "last contact": "last_contact", "last contacted": "last_contact", "date": "last_contact",
  tags: "tags", labels: "tags", "group membership": "tags",
};
const normHeader = (h: string): string => h.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
/** How a file writes 03/04/2024: day first (Europe) or month first (USA). The two look the same, so a person says which. */
export type DateOrder = "dmy" | "mdy";

/** The date as ISO, or undefined when the calendar has no such day: a 31 February is a misread date, not a date. */
function isoOf(year: string, month: string | undefined, day: string): string | undefined {
  if (!month) return undefined;
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(iso) ? iso : undefined;
}

/** "12 Mar 2024", "2024-03-12", "March 12, 2024", "12.03.2024", "12/03/2024" (by `order`), a time after it ignored → ISO, else undefined */
export function toIsoDate(v: string, order: DateOrder = "dmy"): string | undefined {
  const s = v.trim().replace(/\s+\d{1,2}:\d{2}(:\d{2})?(\s*[AP]M)?$/i, "");
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(s);
  if (m) return isoOf(m[1]!, m[2], m[3]!);
  m = /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/.exec(s);
  if (m) return isoOf(m[3]!, MONTHS[m[2]!.toLowerCase()], m[1]!);
  m = /^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})$/.exec(s);
  if (m) return isoOf(m[3]!, MONTHS[m[1]!.toLowerCase()], m[2]!);
  m = /^(\d{1,2})([./])(\d{1,2})\2(\d{4})$/.exec(s);
  if (!m) return undefined;
  // dots are the European form: nobody writes 03.25.2024
  const monthFirst = m[2] === "/" && order === "mdy";
  return monthFirst ? isoOf(m[4]!, m[1], m[3]!) : isoOf(m[4]!, m[3], m[1]!);
}

export interface Parsed { rows: Row[]; skipped: { line: number; why: string }[]; columns: string[]; headerLine: number }

export function rowsFrom(text: string, order: DateOrder = "dmy"): Parsed | { error: string } {
  const table = parseCsv(text);
  const headerIdx = table.findIndex((r) => r.some((c) => HEADERS[normHeader(c)] !== undefined));
  if (headerIdx < 0) return { error: `no header row found — a column called one of: ${Object.keys(HEADERS).slice(0, 12).join(", ")}, …` };
  const header = table[headerIdx]!.map((h) => HEADERS[normHeader(h)]);
  const has = (k: keyof Row | "name") => header.includes(k);
  if (!has("first_name") && !has("name")) return { error: "no name column (first name / last name / name)" };

  const rows: Row[] = [];
  const skipped: Parsed["skipped"] = [];
  for (let i = headerIdx + 1; i < table.length; i++) {
    const cells = table[i]!;
    if (!cells.some((c) => c.trim() !== "")) continue; // a blank line is not a person
    const get = (k: keyof Row | "name"): string => { const j = header.indexOf(k); return j >= 0 ? (cells[j] ?? "").trim() : ""; };
    let first = get("first_name");
    let last = get("last_name");
    if (!first && !last) {
      const full = get("name").trim().split(/\s+/);
      first = full.slice(0, -1).join(" ") || full[0] || "";
      last = full.length > 1 ? full.at(-1)! : "";
    }
    if (!first && !last) { skipped.push({ line: i + 1, why: "no name" }); continue; }
    const emails = get("emails").split(/[;,\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    const written = get("last_contact");
    const last_contact = toIsoDate(written, order);
    if (!last_contact && /\d/.test(written)) {
      const other = order === "dmy" ? "mdy" : "dmy";
      // One impossible date shows the whole file is written the other way round, and the rows before it were
      // misread without a sign. So nothing is imported: a matched card is never overwritten by a second try.
      if (toIsoDate(written, other)) return { error: `line ${i + 1}: "${written}" is no date read ${order}. The file looks like ${other}: set \`dateOrder\` to "${other}" in out/config/cells/contacts-import.json and import again. Nothing was written` };
      skipped.push({ line: i + 1, why: `unreadable date "${written}"` });
      continue;
    }
    const row: Row = {
      first_name: first,
      last_name: last,
      emails,
      tags: get("tags").split(/[;,]/).map((t) => t.trim()).filter(Boolean),
      ...(get("organisation") ? { organisation: get("organisation") } : {}),
      ...(get("title") ? { title: get("title") } : {}),
      ...(get("linkedin_url") ? { linkedin_url: get("linkedin_url") } : {}),
      ...(last_contact ? { last_contact } : {}),
    };
    rows.push(row);
  }
  return { rows, skipped, columns: header.filter((h): h is keyof Row | "name" => h !== undefined), headerLine: headerIdx + 1 };
}

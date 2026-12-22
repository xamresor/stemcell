// The job's own page, read for the text the notice clipped. Measured on getapro.lv/job/details/459821
// (2026-09-10, anonymous GET, 200): the description sits in `<div class="tab-intro">…</div>`, the title in
// `<span class="od-title-service">`, the facts in a `<dl>` (Pakalpojums · Uzsākt · Darba vieta), the view
// count as «Skatījumi: N» and the status as `cat-badge <Status>`. A page without `tab-intro` is not a job
// page any more — the layout changed or the job is gone — and that is said, not smoothed over.

export class PageUnreadable extends Error {}

export interface JobPage {
  title: string;
  text: string;
  service: string;
  startDate: string;
  city: string;
  views: number | undefined;
  status: string;
  /** the notice printed «Vietne - vizītkarte…» style sub-type at the end of the description, when the form asked for one */
  subtype: string;
}

export function textOf(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(Number(d)))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** the inner html of the first element whose opening tag matches, with div nesting respected */
function innerOf(html: string, open: RegExp): string | null {
  const m = open.exec(html);
  if (!m) return null;
  let depth = 1;
  const tag = /<\/?div\b[^>]*>/gi;
  tag.lastIndex = m.index + m[0].length;
  for (let t = tag.exec(html); t; t = tag.exec(html)) {
    depth += t[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return html.slice(m.index + m[0].length, t.index);
  }
  return html.slice(m.index + m[0].length);
}

function ddAfter(html: string, label: string): string {
  const re = new RegExp(`<dt>\\s*${label}[^<]*</dt>\\s*<dd[^>]*>([\\s\\S]*?)</dd>`, "i");
  const m = re.exec(html);
  return m ? textOf(m[1]!) : "";
}

export function extractJob(html: string): JobPage {
  if (!html || html.length < 500) throw new PageUnreadable(`page too short (${html?.length ?? 0} bytes)`);
  const intro = innerOf(html, /<div[^>]*class="tab-intro"[^>]*>/i);
  if (intro === null) throw new PageUnreadable("no .tab-intro on the page — the job layout changed or the job is gone");
  const text = textOf(intro);
  if (text.length < 20) throw new PageUnreadable(`.tab-intro held ${text.length} characters of text`);
  const title = textOf(/od-title-service">([\s\S]*?)<\/span>/i.exec(html)?.[1] ?? "");
  const views = /Skatījumi:\s*(\d+)/.exec(html)?.[1];
  // the form's sub-type is printed as the last line of the description («Vietne - vizītkarte (līdz 5 lappusēm)»)
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  const subtype = lines.length > 1 && last.length < 80 && !/[.!?]$/.test(last) ? last : "";
  return {
    title,
    text,
    service: ddAfter(html, "Pakalpojums"),
    startDate: ddAfter(html, "Uzsākt"),
    city: ddAfter(html, "Darba vieta"),
    views: views ? Number(views) : undefined,
    status: /cat-badge (\w+)/.exec(html)?.[1] ?? "",
    subtype,
  };
}

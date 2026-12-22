// The pure half of reading one ss.lv listing page. Text in, text out.
//
// Measured 2026-08-18, and the first version got it wrong: the advert's text lives in
// `<div id="msg_div_msg">`, but that div CONTAINS another one (`content_sys_div_msg`, the gallery block),
// so a lazy `[\s\S]*?</div>` stops at the inner close and returns 78 characters of nothing. The tags are
// therefore balanced properly, and the gallery block is dropped before the text is taken.
//
// ss.lv also sprinkles spaces INSIDE words in this text ("Sho pify") as an anti-copy measure. Harmless
// for a model asked to summarise, and the reason nothing downstream may match exact words against it.
import { textOf } from "./rss.js";

export class PageUnreadable extends Error {}

/** the inner html of the first element with this id, with div nesting respected */
export function innerHtmlById(html: string, id: string): string | null {
  const open = new RegExp(`<div[^>]*id="${id}"[^>]*>`, "i").exec(html);
  if (!open) return null;
  const start = open.index + open[0].length;
  let depth = 1;
  const tag = /<\/?div\b[^>]*>/gi;
  tag.lastIndex = start;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    depth += m[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index);
  }
  return html.slice(start); // unterminated: give what there is rather than nothing
}

export function extractBody(html: string): string {
  if (!html || html.length < 200) throw new PageUnreadable(`page too short (${html?.length ?? 0} bytes)`);
  const inner = innerHtmlById(html, "msg_div_msg");
  if (inner === null) throw new PageUnreadable("no #msg_div_msg on the page — the listing layout changed");
  const gallery = innerHtmlById(inner, "content_sys_div_msg");
  const cleaned = gallery !== null ? inner.replace(gallery, " ") : inner;
  const text = textOf(cleaned);
  if (text.length < 40) throw new PageUnreadable(`#msg_div_msg held ${text.length} characters of text`);
  return text;
}

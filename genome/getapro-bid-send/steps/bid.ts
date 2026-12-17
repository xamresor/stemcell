// The bid view, read as data. Measured on getapro.lv/job/getdetailsactionview/<id> (2026-10-28, XHR with the
// tradesman's session cookie):
//
//   - no bid yet:   `<form action="/bid/create" id="bid-form">` with its own `__RequestVerificationToken`,
//                   fields IsMoreDetailsRequired · CostFrom · CostTo · Cost · UpfrontPaymentPart · AvailableDates
//                   (dd/mm/yyyy) · Message (≤ 2000) · JobId
//   - already bid:  «Tu iesniedzi piedāvājumu ar numuru N. Kopā šim pasūtījumam ir iesniegti M piedāvājumi»
//   - no session:   ~200 bytes, a «Nosūtīt piedāvājumu» button that opens `#loginRegisterModal`
//
// POST /bid/create answers 302 → `/job/details/<id>?posted=True` when the bid is taken.

export type View =
  | { kind: "form"; token: string }
  | { kind: "placed"; position: number; total: number }
  | { kind: "logged-out" }
  | { kind: "unknown"; bytes: number };

export function readView(html: string): View {
  const placed = /piedāvājumu ar numuru (\d+)\.\s*Kopā šim pasūtījumam ir iesniegti (\d+)/.exec(html);
  if (placed) return { kind: "placed", position: Number(placed[1]), total: Number(placed[2]) };
  const at = html.indexOf('id="bid-form"');
  if (at >= 0) {
    const token = /name="__RequestVerificationToken" type="hidden" value="([^"]+)"/.exec(html.slice(at))?.[1];
    if (token) return { kind: "form", token };
  }
  if (html.includes("#loginRegisterModal")) return { kind: "logged-out" };
  return { kind: "unknown", bytes: html.length };
}

/** dd/mm/yyyy of the day after `nowMs`, in the given zone — the form's «Gatavs uzsākt no» */
export function tomorrow(nowMs: number, timeZone = "Europe/Riga"): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(nowMs + 24 * 3600_000);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")}/${get("month")}/${get("year")}`;
}

/**
 * The form as GetaPro's own page fills it. A fixed price is `Cost`. A range is the checkbox «Nepieciešams vairāk
 * informācijas» (`IsMoreDetailsRequired=true`), which hides «Cena» and shows «Cenu diapazons» `CostFrom`–`CostTo`
 * (read from the form 2026-11-03). `Cost` then carries the low end, so the bid is never priced at zero
 * whichever field the server reads.
 */
export function formOf(jobId: string, token: string, cost: number, message: string, availableDate: string, costTo?: number): URLSearchParams {
  const range = costTo !== undefined && costTo > cost;
  return new URLSearchParams({
    __RequestVerificationToken: token,
    IsMoreDetailsRequired: range ? "true" : "false",
    CostFrom: range ? String(cost) : "0",
    CostTo: range ? String(costTo) : "0",
    Cost: String(cost),
    UpfrontPaymentPart: "0",
    AvailableDates: availableDate,
    Message: message,
    JobId: jobId,
  });
}

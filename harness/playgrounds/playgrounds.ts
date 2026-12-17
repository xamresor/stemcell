// The playgrounds — the same seed, four different businesses.
//
// One seed brief, one organism, four unrelated jobs. That is the claim being tested: a cartridge
// factory is not a bespoke build per client. Three playgrounds are fixed (they are the businesses we
// actually expect), and the fourth is GENERATED — because a suite made only of tasks we imagined
// tests our imagination, not the seed. A random task is allowed to be awkward; the interesting
// signal is whether the seed says "this needs a cell that does not exist and here is why" instead
// of quietly producing something plausible.
export interface Playground {
  slug: string;
  /** the business, in the words a client would use — no organism vocabulary */
  business: string;
  task: string;
  /** what a correct answer must contain, checked by a human or a later acceptance step */
  mustCover: string[];
  /** the honest bit: what this playground does NOT have, so the seed must notice */
  absent: string[];
  /** the envelope types the business needs, so a machine can check the seed covered them.
   *  We cannot check business quality automatically. We CAN check that a cell exists, parses,
   *  passes its own tests, is healthy, and speaks the types the task requires. */
  contract: { consumes: string[]; produces: string[] };
}

export const FIXED: Playground[] = [
  {
    slug: "recruiting-intake",
    business: "A solo executive-search consultant keeps candidates in her head and her mailbox.",
    task:
      "Record candidates and what was agreed with each, from ordinary sentences she writes by mail. " +
      "Remind her when someone has gone quiet for two weeks or a promise is overdue. Weekly summary of who is stuck.",
    mustCover: ["intake from free text", "a stage per candidate-and-mandate pair", "an overdue reminder", "a weekly digest"],
    absent: ["no mail credentials", "no existing records to import"],
    contract: { consumes: ["task.crm.record_requested", "task.crm.review_due"], produces: ["task.crm.recorded", "task.crm.stalled_found"] },
  },
  {
    slug: "seo-content-ops",
    business: "A small SEO shop generates and rewrites hundreds of product descriptions a week.",
    task:
      "Classify incoming product rows, generate a description for each, and keep the cost per row falling as patterns repeat. " +
      "Nothing may be published automatically — a human approves a batch.",
    mustCover: ["bulk classification", "a generation step", "cost per row measured", "an approval gate before publishing"],
    absent: ["no shop API credentials", "no publishing rights"],
    contract: { consumes: ["task.content.row_received"], produces: ["task.content.drafted", "task.content.approval_requested"] },
  },
  {
    slug: "ticket-triage",
    business: "A two-person dev shop drowns in tickets that arrive as one-line complaints.",
    task:
      "Turn each ticket into a written spec grounded in the actual repository, flag the ones that are unclear, " +
      "and never write anything back to the tracker automatically.",
    mustCover: ["read-only tracker access", "grounding in a code territory", "a needs-human path for unclear tickets"],
    absent: ["no tracker token", "no repository on this machine"],
    contract: { consumes: ["task.triage.ticket_received"], produces: ["task.triage.spec_drafted"] },
  },
];

/** The pieces a random business is assembled from. Deliberately mundane: exotic tasks are easy to
 *  refuse, and the failure worth catching is a plausible-looking task the seed answers badly. */
const SUBJECTS = ["invoices", "warranty claims", "rental bookings", "gym memberships", "vet appointments", "parking fines", "grant applications", "tenant complaints"];
const ARRIVALS = ["by e-mail", "as a spreadsheet dropped in a folder", "typed into a chat by one person", "as PDFs scanned at a desk"];
const WANTS = ["a record per case with its current stage", "a reminder when nothing moved for a week", "a weekly summary for the owner", "a monthly count by outcome"];
const REFUSALS = ["nothing may be sent to a customer automatically", "money may never be moved by the system", "personal data must not leave the machine", "no changes to the source system"];

/** Deterministic given a seed number, so a failing random playground can be replayed exactly. */
export function randomPlayground(seedNumber: number): Playground {
  const pick = <T,>(arr: T[], salt: number): T => arr[(seedNumber * 2654435761 + salt * 40503) % arr.length]!;
  const subject = pick(SUBJECTS, 1);
  const arrival = pick(ARRIVALS, 2);
  const want1 = pick(WANTS, 3);
  const want2 = pick(WANTS, 5);
  const refusal = pick(REFUSALS, 7);
  return {
    slug: `random-${seedNumber}`,
    business: `A small business handles ${subject}; they arrive ${arrival}.`,
    task: `Keep ${want1}. Also produce ${want2}. Hard rule: ${refusal}.`,
    mustCover: [want1, want2, refusal],
    absent: ["nobody wrote a cell for this domain", "no credentials of any kind"],
    contract: {
      consumes: [`task.random${seedNumber}.case_received`, `task.random${seedNumber}.tick`],
      produces: [`task.random${seedNumber}.recorded`, `task.random${seedNumber}.summary_ready`],
    },
  };
}

export const all = (randomSeeds: number[] = [1]): Playground[] => [...FIXED, ...randomSeeds.map(randomPlayground)];

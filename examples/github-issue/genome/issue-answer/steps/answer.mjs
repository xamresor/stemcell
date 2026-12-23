// The model's answer, checked and put into words. What this returns is a letter for the courier: `to` is a place of this
// machine, and the fields that the place needs (which repository, which issue) come from GitHub and never from the model.
const texts = (v, most) => (Array.isArray(v) && v.length <= most && v.every((x) => typeof x === "string" && x.trim() && x.length <= 300) ? v.map(calm) : undefined);
/** An "@name" out of the model's mouth would call somebody, and "#12" would mark another issue. */
const calm = (s) => s.trim().replace(/([@#])(?=\w)/g, "$1 ");

export default function answer(ctx) {
  const { owner, repo, issue_number, title } = ctx.state.read;
  const said = String(ctx.state.think?.text ?? ctx.state.think);
  let a = {};
  try {
    a = JSON.parse(said.slice(said.indexOf("{"), said.lastIndexOf("}") + 1));
  } catch {
    // the check below says it
  }
  const [what, done, questions] = [texts([a.what], 1)?.[0], texts(a.done_when, 4), texts(a.questions ?? [], 4)];
  if (!what || !done?.length || !questions) return { needsHuman: `the model gave no usable answer to issue ${issue_number} of ${owner}/${repo}` };
  const list = (name, all) => (all.length ? [`**${name}**\n${all.map((x) => `- ${x}`).join("\n")}`] : []);
  const text = [what, ...list("Done when", done), ...list("Questions", questions), "_A program wrote this from the text of the issue, and a person has let it through._"].join("\n\n");
  return { output: { to: ctx.config.place, subject: `${owner}/${repo} #${issue_number}: ${title}`, text, owner, repo, issue_number } };
}

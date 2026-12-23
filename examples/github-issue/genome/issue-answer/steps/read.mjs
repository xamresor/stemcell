// What GitHub sends about an issue (docs.github.com, webhook events, "issues"), cut down to what an answer needs.
export default function read(ctx) {
  const { action, issue, repository } = ctx.input;
  if (action !== "opened" || !issue || issue.user?.type === "Bot") return { output: {} };
  const [owner, repo] = repository.full_name.split("/");
  return { output: { owner, repo, issue_number: issue.number, title: issue.title, text: `${issue.title}\n\n${issue.body ?? ""}`.trim().slice(0, 8000) } };
}

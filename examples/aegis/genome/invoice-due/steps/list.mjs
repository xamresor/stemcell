export default async (ctx) => ({
  output: { emit: ctx.config.invoices.map((i) => ({ type: "task.pay.requested", payload: i, idempotency_key: `requested:${i.invoice}` })) },
});

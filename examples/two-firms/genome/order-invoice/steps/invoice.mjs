// The signature says who has written the order, and not that it makes sense. So it is held against our own list.
export default async ({ input: { partner, order, id, at }, config }) => {
  const price = Object.hasOwn(config.prices, order.item) ? config.prices[order.item] : undefined;
  const stop = (why) => ({ needsHuman: `the order ${order.number} from ${partner}: ${why}` });
  if (price === undefined) return stop(`there is no price for "${order.item}"`);
  if (!(order.kg > 0 && order.kg <= config.most_kg)) return stop(`${order.kg} kg is not what one order may be`);
  if (order.price_per_kg !== price || order.currency !== config.currency) return stop(`it says ${order.price_per_kg} ${order.currency} for a kilogram, and our price is ${price} ${config.currency}`);
  const due = new Date(Date.parse(at) + config.days_to_pay * 86_400_000).toISOString().slice(0, 10);
  const invoice = { number: `M-${order.number}`, order: order.number, item: order.item, kg: order.kg, total: Math.round(order.kg * price * 100) / 100, currency: config.currency, due };
  return { output: { to: partner, kind: "invoice", invoice, answers: id } };
};

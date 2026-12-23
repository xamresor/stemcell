// The order is called by the day of the count, so a count that is typed twice is one order.
export default async ({ input, config }) => {
  const { from, item, minimum_kg, order_kg, price_per_kg } = config;
  if (input.kg >= minimum_kg) return { output: { emit: [], note: `${input.kg} kg are enough` } };
  const order = { number: `B-${input.day}`, item, kg: order_kg, price_per_kg, currency: "EUR" };
  return {
    output: {
      emit: [
        // "mill" is a name in the courier's address book, and what may be written there is decided there
        { type: "task.comms.send_requested", payload: { to: from, kind: "order", order }, idempotency_key: `order:${order.number}` },
        { type: "task.bakery.flour_ordered", payload: { from, order }, idempotency_key: `ordered:${order.number}` },
      ],
    },
  };
};

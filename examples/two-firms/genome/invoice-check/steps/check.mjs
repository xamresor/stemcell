import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default async ({ input, paths }) => {
  const file = join(paths.cellOut, "orders.json");
  const orders = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const keep = (number, what) => {
    mkdirSync(paths.cellOut, { recursive: true });
    writeFileSync(`${file}.new`, JSON.stringify({ ...orders, [number]: what }, null, 2));
    renameSync(`${file}.new`, file);
  };
  if (input.order) {
    const { number } = input.order;
    // the note may come twice, and the second time an invoice may stand there already
    if (!Object.hasOwn(orders, number)) keep(number, { from: input.from, order: input.order });
    return { output: { ordered: number } };
  }
  if (!input.invoice) return { output: { note: "neither an order nor an invoice" } };

  const { partner, invoice, id } = input;
  const ours = Object.hasOwn(orders, invoice.order) ? orders[invoice.order] : undefined;
  const stop = (why) => ({ needsHuman: `the invoice ${invoice.number} from ${partner}: ${why}. It is not on the list of what is to be paid` });
  if (ours?.from !== partner) return stop(`nobody here has ordered "${invoice.order}" from them`);
  if (ours.pay && ours.pay.parcel !== id) return stop(`there is an invoice for this order already, ${ours.pay.number}`);
  const { item, kg, price_per_kg, currency } = ours.order;
  const total = Math.round(kg * price_per_kg * 100) / 100;
  if (invoice.item !== item || invoice.kg !== kg || invoice.total !== total || invoice.currency !== currency)
    return stop(`it says ${invoice.kg} kg of ${invoice.item} for ${invoice.total} ${invoice.currency}, and ${kg} kg of ${item} for ${total} ${currency} was agreed`);
  keep(invoice.order, { ...ours, pay: { number: invoice.number, total, currency, due: invoice.due, parcel: id } });
  return { output: { to_pay: `${total} ${currency} to ${partner} until ${invoice.due}` } };
};

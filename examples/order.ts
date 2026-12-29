// One schema, two file formats, the same mistakes in each.
// Run it with: node examples/order.ts
import { readFileSync } from "node:fs";
import { array, attr, type Infer, integer, map, number, object, oneOf, optional, safeParseJson, safeParseXml, string } from "../src/index.ts";

const day = map(string(), (text) => {
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw new Error("expected a real date, written YYYY-MM-DD");
  }
  return date;
});

const Order = object({
  id: attr(string()),
  currency: attr(oneOf("USD", "CAD", "EUR")),
  shipBy: optional(day),
  items: array(
    object({ sku: attr(string()), quantity: integer(), price: number() }),
    { element: "item" },
  ),
});

// The type comes from the schema, so there is no second definition to maintain.
type Order = Infer<typeof Order>;

function total(order: Order): string {
  const sum = order.items.reduce((so, item) => so + item.quantity * item.price, 0);
  return `order ${order.id}: ${order.items.length} item(s), ${sum.toFixed(2)} ${order.currency}`;
}

const folder = new URL("./", import.meta.url);
for (const file of ["good.json", "good.xml", "bad.json", "bad.xml"]) {
  const input = readFileSync(new URL(file, folder), "utf8");
  const parse = file.endsWith(".xml") ? safeParseXml : safeParseJson;
  const result = parse(Order, input, { file });
  console.log(result.ok ? `${file}: ${total(result.value)}` : `\n${result.error.message}`);
}

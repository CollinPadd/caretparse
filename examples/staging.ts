// Sorts an SAP-style order into rows that fit a staging table and rejects.
// Run it with: node examples/staging.ts
import { readFileSync } from "node:fs";
import { compareTable, date, decimal, from, stageXml, table, toInsert, varchar } from "../src/staging.ts";

const orderItem = table("staging.order_item", {
  dialect: "postgres",
  rows: "IDOC/E1EDP01",
  columns: {
    doc_num: from("../EDI_DC40/DOCNUM", varchar(16), { required: true }),
    order_date: from("../E1EDK03[IDDAT=012]/DATUM", date(), { required: true }),
    item_no: from("POSEX", varchar(6), { required: true }),
    material: from("E1EDP19[QUALF=002]/IDTNR", varchar(35, { stripZeros: true }), { required: true }),
    quantity: from("MENGE", decimal(13, 3), { required: true }),
    price: from("VPREI", decimal(11, 2)),
    due_date: from("E1EDP20/EDATU", date()),
  },
  ignore: ["@BEGIN", "@SEGMENT"],
});

// In a real job these rows come from INFORMATION_SCHEMA.COLUMNS.
const text = (column_name: string, character_maximum_length: number) =>
  ({ column_name, data_type: "character varying", character_maximum_length, is_nullable: "NO" });
const actual = [
  text("batch_id", 36), text("source_file", 255), { column_name: "source_line", data_type: "integer", is_nullable: "NO" },
  text("doc_num", 16), text("item_no", 6), text("material", 18),
  { column_name: "order_date", data_type: "date", is_nullable: "NO" },
  { column_name: "quantity", data_type: "numeric", numeric_precision: 13, numeric_scale: 3, is_nullable: "NO" },
  { column_name: "price", data_type: "numeric", numeric_precision: 11, numeric_scale: 2, is_nullable: "YES" },
  { column_name: "due_date", data_type: "date", is_nullable: "YES" },
];
console.log("Before any file arrives:");
for (const problem of compareTable(orderItem, actual, ["batch_id", "source_file", "source_line"])) console.log(`  ${problem}`);

const file = "orders05.xml";
const input = readFileSync(new URL(file, import.meta.url), "utf8");
const { rows, rejects, unmapped, unmatched, report } = stageXml(orderItem, input, { file });

console.log(`\n${rows.length} rows fit:`);
for (const { line, values } of rows) {
  console.log(`  line ${line}: item ${values.item_no}, ${values.quantity} x ${values.material}, due ${values.due_date ?? "not set"}`);
}
console.log(`\n${rejects.length} values rejected:\n\n${report}`);
console.log(`\nIn the file but not in the table: ${unmapped.map(({ path }) => path).join(", ")}`);

console.log(`In the table but never in the file: ${unmatched.join(", ") || "none"}`);

const [statement] = toInsert(orderItem, rows, {
  batch_id: "demo-1",
  source_file: (row) => row.file,
  source_line: (row) => row.line,
});
console.log(`\n${statement!.text}\n(${statement!.values.length} values, passed separately)`);

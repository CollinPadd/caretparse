// Loads the example file into a real Postgres engine that runs inside this process.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { compareTable, date, decimal, flag, from, int, stageJson, stageXml, table, time, toInsert, varchar } from "../src/staging.ts";

const db = new PGlite();
after(() => db.close());

const columnsOf = async (name: string) =>
  (await db.query<object>("SELECT * FROM information_schema.columns WHERE table_name = $1", [name])).rows;

test("an IDoc goes from file to Postgres", async () => {
  await db.exec(`CREATE SCHEMA staging; CREATE TABLE staging.order_item (
    id int GENERATED ALWAYS AS IDENTITY, batch_id text NOT NULL, source_line int NOT NULL,
    doc_num varchar(16) NOT NULL, material varchar(35) NOT NULL, quantity decimal(13,3) NOT NULL, price decimal(11,2), due_date date)`);
  const target = table("staging.order_item", {
    dialect: "postgres", rows: "IDOC/E1EDP01",
    columns: {
      doc_num: from("../EDI_DC40/DOCNUM", varchar(16), { required: true }),
      material: from("E1EDP19[QUALF=002]/IDTNR", varchar(35, { stripZeros: true }), { required: true }),
      quantity: from("MENGE", decimal(13, 3), { required: true }),
      price: from("VPREI", decimal(11, 2)),
      due_date: from("E1EDP20/EDATU", date()),
    },
  });
  assert.deepEqual(compareTable(target, await columnsOf("order_item"), ["batch_id", "source_line"]), []);

  const { rows } = stageXml(target, readFileSync(new URL("../examples/orders05.xml", import.meta.url), "utf8"));
  await db.transaction(async (tx) => {
    for (const { text, values } of toInsert(target, rows, { batch_id: "b1", source_line: (row) => row.line })) await tx.query(text, [...values]);
  });
  const stored = await db.query("SELECT source_line, doc_num, material, quantity::text, price::text, due_date::text FROM staging.order_item ORDER BY id");
  assert.deepEqual(stored.rows, [
    { source_line: 16, doc_num: "0000000000004711", material: "12345", quantity: "25.000", price: "12.50", due_date: "2026-01-20" },
    { source_line: 33, doc_num: "0000000000004711", material: "WIDGET-B", quantity: "-1.000", price: "4.00", due_date: null },
  ]);
  // The reason decimal() refuses extra digits: the database does not.
  assert.deepEqual((await db.query("SELECT 7.125::decimal(11,2)::text AS price")).rows, [{ price: "7.13" }]);
});

test("a load larger than one statement arrives complete", async () => {
  await db.exec("CREATE TABLE big (a varchar(4), d decimal(11,2), i int, dt date, tm time, f boolean NOT NULL, e varchar(9), g varchar(9))");
  const text = (name: string) => from(name, varchar(9));
  const target = table("big", {
    dialect: "postgres", rows: "r",
    columns: { a: from("a", varchar(4)), d: from("d", decimal(11, 2)), i: from("i", int()), dt: from("dt", date()), tm: from("tm", time()), f: from("f", flag()), e: text("e"), g: text("g") },
  });
  const first = { a: "é😀日x", d: "123456789.10-", i: "7-", dt: "20270115", tm: "235959", f: "X", e: "o'x", g: "$1" };
  const input = JSON.stringify({ r: [first, ...Array.from({ length: 9000 }, (_, n) => ({ a: String(n), d: `${n}.50` }))] });
  const statements = toInsert(target, stageJson(target, input).rows);
  assert.equal(statements.length, 2);
  for (const statement of statements) await db.query(statement.text, [...statement.values]);
  assert.deepEqual((await db.query("SELECT count(*)::int AS n, sum(d)::text AS total FROM big")).rows, [{ n: 9001, total: "-82956789.10" }]);
  assert.deepEqual((await db.query("SELECT a, d::text, i, dt::text, tm::text, f, e, g FROM big LIMIT 1")).rows, [
    { a: "é😀日x", d: "-123456789.10", i: -7, dt: "2027-01-15", tm: "23:59:59", f: true, e: "o'x", g: "$1" },
  ]);
});

test("compareTable agrees with what Postgres accepts", async () => {
  await db.exec(`CREATE TABLE kinds (ok_big bigint, ok_num numeric(10,0), ok_free numeric, ok_ts timestamp, ok_text varchar(5),
    small smallint, bits bit(1), made int GENERATED ALWAYS AS (1 + 1) STORED, auto int GENERATED ALWAYS AS IDENTITY, tight numeric(9,0))`);
  const target = table("big", {
    dialect: "postgres", rows: "r",
    columns: {
      ok_big: from("a", decimal(18, 0)), ok_num: from("a", int()), ok_free: from("a", decimal(30, 9)), ok_ts: from("a", date()), ok_text: from("a", flag()),
      small: from("a", int()), bits: from("a", flag()), made: from("a", int()), auto: from("a", int(), { required: true }), tight: from("a", int()),
    },
  });
  assert.deepEqual(compareTable(target, await columnsOf("kinds")).sort(), [
    "auto: the database fills this column itself and refuses a value",
    "bits: flag does not match the table's bit",
    "made: the database fills this column itself and refuses a value",
    "small: int does not fit the table's smallint",
    "tight: int does not fit the table's numeric(9,0)",
  ]);
});

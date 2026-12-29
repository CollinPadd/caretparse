import assert from "node:assert/strict";
import { test } from "node:test";
import { type ColumnType, compareTable, date, decimal, type Dialect, flag, from, int, nvarchar, ParseError, stageJson, stageXml, table, time, toInsert, varchar } from "../src/staging.ts";

/** Loads one value into one column: the stored value, or the complaint. */
function load(type: ColumnType<unknown>, value: unknown, dialect: Dialect = "postgres"): unknown {
  const target = table("t", { dialect, rows: "r", columns: { c: from("v", type) } });
  const { rows, rejects } = stageJson(target, JSON.stringify({ r: [{ v: value }] }));
  assert.equal(rows.length + rejects.length, 1);
  return rejects[0]?.issue.message ?? rows[0]!.values.c;
}

for (const [name, type, input, expected] of [
  ["decimal", decimal(5, 2), "123.45", "123.45"],
  ["trailing minus", decimal(5, 2), "123.45-", "-123.45"],
  ["leading minus", decimal(5, 2), "-1", "-1"],
  ["right-aligned", decimal(5, 2), "   1.5", "1.5"],
  ["padded", decimal(5, 2), "000001.50", "1.50"],
  ["harmless extra zeros", decimal(5, 2), "1.5000", "1.50"],
  ["negative zero", decimal(5, 2), "0.00-", "0.00"],
  ["no whole part", decimal(2, 2), ".25", "0.25"],
  ["blank", decimal(5, 2), "  ", null],
  ["null", decimal(5, 2), null, null],
  ["int", int(), "007", 7],
  ["int with zeros", int(), "25.000-", -25],
  ["int limit", int(), "2147483648-", -2147483648],
  ["SAP date", date(), "20280229", "2028-02-29"],
  ["ISO date", date(), "2027-01-15", "2027-01-15"],
  ["OData date", date(), "/Date(1799971200000)/", "2027-01-15"],
  ["empty SAP date", date(), "00000000", null],
  ["OData timestamp at midnight", date(), "2027-01-15T00:00:00Z", "2027-01-15"],
  ["OData time", time(), "PT08H15M00S", "08:15:00"],
  ["SAP time", time(), "081500", "08:15:00"],
  ["midnight", time(), "000000", "00:00:00"],
  ["flag set", flag(), "X", true],
  ["flag blank", flag(), " ", false],
  ["JSON flag", flag(), false, false],
  ["trailing blanks", varchar(3), "ab   ", "ab"],
  ["leading blanks", varchar(4), "  ab", "  ab"],
  ["zeros kept", varchar(6), "000123", "000123"],
  ["zeros stripped", varchar(6, { stripZeros: true }), "000123", "123"],
  ["mixed key untouched", varchar(6, { stripZeros: true }), "00A123", "00A123"],
  ["all zeros", varchar(6, { stripZeros: true }), "000000", "0"],
] as const) {
  test(`loads ${name}`, () => assert.deepEqual(load(type, input), expected));
}

for (const [name, type, input, pattern] of [
  ["silent rounding", decimal(11, 2), "7.125", /3 decimal places do not fit decimal\(11,2\); the database would round/],
  ["overflow", decimal(5, 2), "1234", /4 digits before the decimal point/],
  ["two signs", decimal(5, 2), "-1-", /expected a number/],
  ["local separators", decimal(9, 2), "1.234,56", /expected a number/],
  ["thousands", decimal(9, 2), "1,234", /expected a number/],
  ["a lone sign", decimal(9, 2), "-", /expected a number/],
  ["a lone dot", decimal(9, 2), ".", /expected a number/],
  ["fractional int", int(), "1.5", /whole number/],
  ["large int", int(), "2147483648", /does not fit int/],
  ["impossible date", date(), "20260231", /real date/],
  ["mixed date", date(), "2026-0131", /real date/],
  ["OData date with a time", date(), "/Date(1799971200001)/", /time of day/],
  ["a timestamp with a time", date(), "2027-01-15T08:00:00", /real date/],
  ["year zero", date(), "00000101", /real date/],
  ["bad time", time(), "240000", /expected a time/],
  ["bad flag", flag(), "Y", /expected "X" or blank/],
  ["long text", varchar(2), "abc", /3 characters do not fit varchar\(2\)/],
  ["NUL", varchar(9), "a\u0000b", /NUL/],
  ["broken Unicode", varchar(9), "a\ud800", /surrogate/],
  ["an object", varchar(9), { a: 1 }, /single value/],
] as const) {
  test(`rejects ${name}`, () => assert.match(String(load(type, input)), pattern));
}

test("length is measured the way each database does", () => {
  assert.equal(load(varchar(2), "é😀"), "é😀");
  assert.match(String(load(varchar(2), "é😀", "sqlserver")), /6 bytes do not fit/);
  assert.match(String(load(nvarchar(2), "é😀", "sqlserver")), /3 characters do not fit/);
  assert.throws(() => table("t", { dialect: "postgres", rows: "r", columns: { a: from("a", nvarchar(1)) } }), /nvarchar/);
});

test("JSON numbers keep every digit", () => {
  const target = table("t", { dialect: "postgres", rows: "value", columns: { n: from("n", decimal(38, 0)), d: from("d", decimal(30, 20)) } });
  const { rows } = stageJson(target, '{"value":[{"n":12345678901234567890123,"d":0.12345678901234567891}]}');
  assert.deepEqual(rows[0]!.values, { n: "12345678901234567890123", d: "0.12345678901234567891" });
});

const IDOCS = `<ORDERS05>
<IDOC><HEAD><NUM>1</NUM></HEAD>
<ITEM><POS>10</POS><ID><Q>A</Q><V>x</V></ID><ID><Q>B</Q><V>y</V></ID></ITEM>
<ITEM><POS>20</POS><ID><Q>A</Q><V>z</V></ID></ITEM></IDOC>
<IDOC><HEAD><NUM>2</NUM></HEAD><ITEM><POS>10</POS></ITEM></IDOC>
</ORDERS05>`;

test("rows read their own parents and qualified children", () => {
  const target = table("t", {
    dialect: "sqlserver", rows: "IDOC/ITEM",
    columns: { num: from("../HEAD/NUM", int(), { required: true }), pos: from("POS", int()), b: from("ID[Q=B]/V", varchar(9)) },
  });
  const { rows, rejects, unmapped } = stageXml(target, IDOCS, { file: "f.xml" });
  assert.deepEqual(rejects, []);
  assert.deepEqual(rows, [
    { values: { num: 1, pos: 10, b: "y" }, file: "f.xml", line: 3 },
    { values: { num: 1, pos: 20, b: null }, file: "f.xml", line: 4 },
    { values: { num: 2, pos: 10, b: null }, file: "f.xml", line: 5 },
  ]);
  assert.deepEqual(unmapped, [{ path: "IDOC/ITEM/ID[Q=A]/V", count: 2, line: 3 }]);
});

test("a value that could come from two places is rejected, not guessed", () => {
  const target = table("t", { dialect: "postgres", rows: "IDOC/ITEM", columns: { v: from("ID/V", varchar(9)) } });
  const { rows, rejects, report } = stageXml(target, IDOCS);
  assert.equal(rows.length, 2);
  assert.equal(rejects.length, 1);
  assert.match(report, /input\.xml:3:\d+ v: 2 values found at "ID\/V"; choose one with \[NAME=value\]/);
});

test("every bad column is reported, and none of that row is loaded", () => {
  const target = table("t", {
    dialect: "postgres", rows: "r",
    columns: { a: from("a", int()), b: from("b", date()), c: from("c", varchar(1), { required: true }), d: from("d", varchar(9)) },
  });
  const { rows, rejects } = stageJson(target, '{"r":[\n{"a":"x","b":"y","d":"fine"},\n{"a":1,"c":"k"}]}');
  assert.deepEqual(rejects.map(({ row, column, value, issue }) => [row, column, value, issue.line, issue.column]), [
    [1, "a", "x", 2, 6], [1, "b", "y", 2, 14], [1, "c", null, 2, 1],
  ]);
  assert.deepEqual(rows.map((row) => row.values), [{ a: 1, b: null, c: "k", d: null }]);
});

test("absent, blank and no-data values mean the same thing", () => {
  const target = table("t", {
    dialect: "postgres", rows: "r",
    columns: { a: from("a", varchar(9), { noData: "/" }), f: from("f", flag(), { required: true }) },
  });
  const { rows, rejects } = stageJson(target, '{"r":[{},{"a":" ","f":""},{"a":"/","f":null}]}');
  assert.deepEqual(rejects, []);
  for (const { values } of rows) assert.deepEqual(values, { a: null, f: false });
  const strict = table("t", { dialect: "postgres", rows: "r", columns: { a: from("a", varchar(9), { required: true, noData: "/" }) } });
  assert.equal(stageJson(strict, '{"r":[{},{"a":" "},{"a":"/"},{"a":null}]}').rejects.length, 4);
});

test("a damaged file, or one with no rows, is refused whole", () => {
  const target = table("t", { dialect: "postgres", rows: "d/results", columns: { a: from("a", int()) } });
  assert.throws(() => stageJson(target, '{"d":{"results":[{"a":1},]}}'), ParseError);
  assert.throws(() => stageJson(target, '{"d":{"results":[{"a":1,"a":2}]}}'), /duplicate key/);
  assert.throws(() => stageJson(target, '{"value":[{"a":1}]}'), /no rows found at "d\/results"/);
  assert.throws(() => stageJson(target, '{"d":{"result":[{"a":1}]},"messages":[]}'), /no rows found/);
  assert.throws(() => stageJson(target, '{"d":{"results":[{"b":1}]}}'), /none of the columns were found/);
  assert.deepEqual(stageJson(target, '{"d":{"results":[]}}').rows, []);
});

test("a JSON list can be the whole document", () => {
  const target = table("t", { dialect: "postgres", rows: ".", columns: { a: from("a", int()) } });
  assert.deepEqual(stageJson(target, '[{"a":1},{"a":2}]').rows.map((row) => row.values.a), [1, 2]);
});

test("paths and tables that cannot work are refused when they are built", () => {
  for (const path of ["", "a//b", "/a", "a/", "a/../b", "a[b]", "a[b=c", "a]b", ".[a=b]", "..[a=b]/c"]) assert.throws(() => from(path, int()), TypeError, path);
  const columns = { a: from("../../x", int()) };
  assert.throws(() => table("t", { dialect: "postgres", rows: "r", columns }), /above the top/);
  assert.throws(() => decimal(2, 3), TypeError);
  assert.throws(() => varchar(0), TypeError);
});

test("inserts keep data out of the SQL and quote every name", () => {
  const evil = '"; DROP TABLE x; --';
  const columns = { [evil]: from("a", varchar(99)) };
  const rows = [{ values: { [evil]: evil }, file: "f", line: 7 }];
  const [pg] = toInsert(table("s.t", { dialect: "postgres", rows: "r", columns }), rows, { line: (row) => row.line, batch: "b" });
  assert.deepEqual(pg, { text: 'INSERT INTO "s"."t" ("""; DROP TABLE x; --", "line", "batch") VALUES\n($1, $2, $3)', values: [evil, 7, "b"] });
  const [ms] = toInsert(table("s.t]", { dialect: "sqlserver", rows: "r", columns: { a: from("a", int()) } }), [{ values: { a: 1 }, file: "f", line: 1 }]);
  assert.deepEqual(ms, { text: "INSERT INTO [s].[t]]] ([a]) VALUES\n(@p1)", values: [1] });
});

test("inserts are split to fit each database's limits", () => {
  const rows = Array.from({ length: 2500 }, (_, i) => ({ values: { a: i, b: i, c: i }, file: "f", line: 1 }));
  const columns = { a: from("a", int()), b: from("b", int()), c: from("c", int()) };
  const sizes = (dialect: Dialect, count: number) => toInsert(table("t", { dialect, rows: "r", columns }), rows.slice(0, count)).map((s) => s.values.length);
  assert.deepEqual(sizes("sqlserver", 700), [1998, 102]);
  assert.deepEqual(sizes("postgres", 2500), [7500]);
  assert.deepEqual(sizes("postgres", 0), []);
  const narrow = table("t", { dialect: "sqlserver", rows: "r", columns: { a: from("a", int()) } });
  assert.deepEqual(toInsert(narrow, rows).map((s) => s.values.length), [1000, 1000, 500]);
});

test("compareTable finds what would fail on load", () => {
  const target = table("t", {
    dialect: "sqlserver", rows: "r",
    columns: {
      name: from("a", nvarchar(40)), price: from("b", decimal(11, 3)), gone: from("c", int()),
      due: from("d", date()), ok: from("e", decimal(5, 2)), any: from("f", varchar(8000)), on: from("g", flag()),
    },
  });
  const column = (COLUMN_NAME: string, DATA_TYPE: string, more: object = {}) => ({ COLUMN_NAME, DATA_TYPE, IS_NULLABLE: "YES", ...more });
  assert.deepEqual(compareTable(target, [
    column("NAME", "varchar", { CHARACTER_MAXIMUM_LENGTH: 40 }),
    column("price", "decimal", { NUMERIC_PRECISION: 11, NUMERIC_SCALE: 2 }),
    column("due", "int", { IS_NULLABLE: "NO" }),
    column("ok", "varchar", { CHARACTER_MAXIMUM_LENGTH: 7 }),
    column("any", "varchar", { CHARACTER_MAXIMUM_LENGTH: -1 }),
    column("on", "bit", { IS_NULLABLE: "NO" }),
    column("id", "int", { IS_NULLABLE: "NO" }),
    column("batch", "int", { IS_NULLABLE: "NO" }),
    column("made", "date", { IS_NULLABLE: "NO", COLUMN_DEFAULT: "(getdate())" }),
  ], ["ID"]), [
    "name: the table's varchar cannot hold every character that nvarchar(40) allows",
    "price: decimal(11,3) does not fit the table's decimal(11,2)",
    "gone: the table has no such column",
    "due: date does not match the table's int",
    "due: the table refuses NULL, but this column is not marked required",
    "batch: the table requires a value, but nothing fills it",
  ]);
});

test("rows that are not records are rejected, and columns never found are listed", () => {
  const target = table("t", { dialect: "postgres", rows: "v", columns: { a: from("a", int()), price: from("PRCIE", int()) } });
  const { rows, rejects, unmatched, unmapped } = stageJson(target, '{"v":[null,7,{"a":1,"PRICE":2}]}');
  assert.equal(rows.length, 1);
  assert.deepEqual(rejects.map(({ row, issue }) => [row, issue.message]).filter((_, i) => i % 2 === 0), [
    [1, "a: expected this row to be an object"], [2, "a: expected this row to be an object"],
  ]);
  assert.deepEqual(unmatched, ["price"]);
  assert.deepEqual(unmapped.map(({ path }) => path), ["v", "v/PRICE"]);
});

test("layout around pretty-printed text is not data", () => {
  const target = table("t", { dialect: "postgres", rows: "R", columns: { v: from("V", varchar(9)) } });
  assert.equal(stageXml(target, "<X><R><V>\r\n    ABC\n  </V></R></X>").rows[0]!.values.v, "ABC");
  assert.equal(stageXml(target, "<X><R><V>  ABC</V></R></X>").rows[0]!.values.v, "  ABC");
});

test("rows staged for one table cannot be inserted into another", () => {
  const a = table("a", { dialect: "postgres", rows: "r", columns: { x: from("x", int()) } });
  const b = table("b", { dialect: "postgres", rows: "r", columns: { y: from("x", int()) } });
  const { rows } = stageJson(a, '{"r":[{"x":1}]}');
  // @ts-expect-error the row types differ
  assert.throws(() => toInsert(b, rows), /has no y/);
});

test("a flag is never null, in the types or at run time", () => {
  const target = table("t", { dialect: "postgres", rows: "r", columns: { a: from("a", int()), f: from("f", flag()) } });
  const value: boolean = stageJson(target, '{"r":[{"a":1}]}').rows[0]!.values.f;
  assert.equal(value, false);
});

test("columns that look up through the parent stay fast in a large file", () => {
  const target = table("t", { dialect: "postgres", rows: "I/R", columns: { n: from("../H/N", int()), m: from("../H/M", int()), v: from("V", int()) } });
  const input = `<X><I><H><N>1</N><M>2</M></H>${"<R><V>1</V></R>".repeat(50_000)}</I></X>`;
  const start = performance.now();
  assert.equal(stageXml(target, input).rows.length, 50_000);
  assert.ok(performance.now() - start < 5000);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { array, attr, bigint, boolean, type Infer, integer, map, nullable, number, object, oneOf, optional, ParseError, parseJson, parseXml, safeParseJson, string, text } from "../src/index.ts";
import { jsonIssues, one, xmlIssues } from "./helpers.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const isTrue = <T extends true>(): T | void => {};

test("types come from the schema", () => {
  const schema = object({
    id: attr(string()),
    kind: oneOf("a", "b"),
    note: optional(string()),
    size: attr(optional(integer())),
    tags: array(string()),
    when: map(string(), (value) => new Date(value)),
    big: nullable(bigint()),
  });
  // Checked by `npm run check`; at run time these do nothing.
  isTrue<Equal<Infer<typeof schema>, {
    id: string; kind: "a" | "b"; tags: string[]; when: Date; big: bigint | null; note?: string; size?: number;
  }>>();
  const value = parseJson(schema, '{"id":"1","kind":"a","tags":[],"when":"2027-01-01","big":null}');
  assert.deepEqual(Object.keys(value), ["id", "kind", "tags", "when", "big"]);
});

test("integers that would lose digits are refused, and bigint keeps them", () => {
  const big = "12345678901234567890";
  for (const schema of [number(), integer()]) {
    one(jsonIssues(schema, big), /^1:1 range: .*use bigint\(\)/);
    one(xmlIssues(schema, `<n>${big}</n>`), /^1:4 range: /);
    assert.equal(parseJson(schema, "9007199254740991"), 9007199254740991);
    one(jsonIssues(schema, "9007199254740992"), /range/);
  }
  assert.equal(parseJson(bigint(), big), 12345678901234567890n);
  assert.equal(parseXml(bigint(), `<n>-${big}</n>`), -12345678901234567890n);
});

test("whole numbers are judged by value, not by spelling", () => {
  assert.equal(parseJson(integer(), "1.50e2"), 150);
  assert.equal(parseJson(integer(), "100e-2"), 1);
  assert.equal(parseJson(bigint(), "1e30"), 10n ** 30n);
  one(jsonIssues(integer(), "1.00000000000000000001"), /expected a whole number/);
  one(jsonIssues(integer(), "5e-1"), /expected a whole number/);
  one(jsonIssues(bigint(), "1e999999999999"), /more than 4096 digits/);
  one(jsonIssues(bigint(), "1e4096"), /more than 4096 digits/);
  assert.equal(parseJson(bigint(), "1e4095"), 10n ** 4095n);
  assert.equal(parseJson(integer(), "0e999999999999"), 0);
  one(jsonIssues(number(), "1e400"), /too large/);
  one(jsonIssues(number(), "1e-400"), /too close to zero/);
  one(jsonIssues(number(), "9007199254740993.0"), /range/);
  assert.equal(parseJson(number(), "0.0e-5"), 0);
  assert.equal(parseJson(number(), "1e23"), 1e23);
});

test("a JSON string is not a number, and XML words are not numbers", () => {
  one(jsonIssues(number(), '"5"'), /expected a number, found the string "5"/);
  for (const word of ["NaN", "INF", "0x10", "1,000", "", "1 2", "\u00a05"]) {
    one(xmlIssues(number(), `<n>${word}</n>`), /expected a number/);
  }
  one(xmlIssues(boolean(), "<b>TRUE</b>"), /expected true or false, found "TRUE"/);
});

test("null needs nullable()", () => {
  one(jsonIssues(object({ a: optional(string()) }), '{"a":null}'), /^1:6 type: expected a string, found null/);
  assert.deepEqual(parseJson(object({ a: nullable(string()) }), '{"a":null}'), { a: null });
});

test("every problem is reported, in order, with a suggestion for a typo", () => {
  const schema = object({ quantity: integer(), price: number(), sku: string() });
  assert.deepEqual(jsonIssues(schema, '{\n  "quantiy": 1,\n  "price": "x"\n}'), [
    '1:1 missing: missing key "quantity"',
    '1:1 missing: missing key "sku"',
    '2:3 unknown: unknown key "quantiy"; did you mean "quantity"?',
    '3:12 type: expected a number, found the string "x"',
  ]);
});

test("issues carry a path and offsets", () => {
  const input = '{"items":[{"n":1},{"n":"two"}]}';
  const result = safeParseJson(object({ items: array(object({ n: integer() })) }), input);
  assert.ok(!result.ok);
  const [issue] = result.error.issues;
  assert.deepEqual(issue!.path, ["items", 1, "n"]);
  assert.equal(input.slice(issue!.start, issue!.end), '"two"');
});

test("schemas that cannot work are refused when they are built", () => {
  assert.throws(() => attr(array(string())), TypeError);
  assert.throws(() => text(object({})), TypeError);
  // @ts-expect-error optional() belongs only on a field
  assert.throws(() => array(optional(string())), TypeError);
  assert.throws(() => array(attr(string())), TypeError);
  // @ts-expect-error
  assert.throws(() => map(optional(string()), String), TypeError);
  assert.throws(() => array(array(string())), TypeError);
  assert.throws(() => object({ a: text(string()), b: text(string()) }), TypeError);
  assert.throws(() => parseXml(array(string()), "<a"), /element/);
  assert.throws(() => parseJson(string(), "1", { unknown: "strict" as "error" }), TypeError);
});

test("the message shows the file, the line and a caret", () => {
  const run = (input: string) => {
    try { parseJson(array(integer()), input, { file: "a.json" }); } catch (error) {
      assert.ok(error instanceof ParseError);
      return error.message;
    }
    return assert.fail("accepted");
  };
  assert.equal(run('[\n\t1, "日本", true]'), [
    'a.json:2:5 expected a whole number, found the string "日本"',
    '2 |   1, "日本", true]',
    "  |      ^^^^^^",
    "",
    "a.json:2:11 expected a whole number, found true",
    '2 |   1, "日本", true]',
    "  |              ^^^^",
  ].join("\n"));
  const minified = run(`[${"1,".repeat(50_000)}true,${"1,".repeat(50_000)}1]`);
  assert.ok(minified.length < 400, "long lines are cropped");
  assert.match(minified, /…1,.*true.*…\n/);
  const hostile = run('["\u001b[2J"]'.replace("\u001b", "\u202e"));
  assert.doesNotMatch(hostile, /[\u001b\u202e]/);
  assert.match(run(`[${"true,".repeat(500)}true]`), /…and 481 more$/);
});

test("hints cover optional fields, and never guess at unrelated short names", () => {
  one(jsonIssues(object({ note: optional(string()) }), '{"noet":"x"}'), /did you mean "note"\?$/);
  one(jsonIssues(object({ y: optional(string()) }), '{"x":"1"}'), /unknown key "x"$/);
  one(xmlIssues(oneOf("A", "B"), "<a/>"), /found nothing$/);
});

test("hostile input cannot make hints expensive", () => {
  const name = (n: number) => "a".repeat(50) + String(n).padStart(6, "0");
  const schema = object(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [name(i), string()])));
  const input = JSON.stringify(Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [name(i + 500), 1])));
  const start = performance.now();
  assert.ok(jsonIssues(schema, input).length > 6000);
  assert.ok(performance.now() - start < 3000);
});

test("an optional field is absent, not undefined, when map() yields undefined", () => {
  const blank = optional(map(string(), (value) => value || undefined));
  assert.deepEqual(Object.keys(parseJson(object({ v: blank }), '{"v":""}')), []);
});

test("carets line up under wide characters", () => {
  for (const [before, width] of [["ｱｲ", 2], ["￥", 2], ["🇨🇦", 2], ["👍🏽", 2], ["❤️", 2], ["e\u0301", 1], ["日", 2]] as const) {
    const result = safeParseJson(array(integer()), `["${before}"]`);
    assert.ok(!result.ok);
    assert.equal(result.error.message.split("^").length - 1, width + 2, before);
  }
});

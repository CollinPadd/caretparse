import assert from "node:assert/strict";
import { test } from "node:test";
import { array, map, number, object, parseJson, string } from "../src/index.ts";
import { readJson } from "../src/json.ts";
import { Source } from "../src/source.ts";
import { type JsonNode, Report } from "../src/tree.ts";
import { jsonIssues, one } from "./helpers.ts";

const s = string();

for (const [input, pattern] of [
  ["", /^1:1 syntax: expected a value, but the text ends here/],
  ["[1,]", /^1:3 syntax: trailing commas/],
  ['{"a":1,}', /^1:7 syntax: trailing commas/],
  ["{'a':1}", /^1:2 syntax: .*double quotes/],
  ["{a:1}", /^1:2 syntax: expected a double-quoted key, found "a"/],
  ['{"a" 1}', /^1:6 syntax: expected ":" after the key/],
  ["[1 2]", /^1:4 syntax: expected "," or "]", found "2"/],
  ["// hi\n1", /^1:1 syntax: comments/],
  ["01", /^1:1 syntax: .*cannot start with 0/],
  ["-", /^1:1 syntax: .*not a valid JSON number/],
  ["1.", /^1:1 syntax: .*not a valid JSON number/],
  ["True", /^1:1 syntax: expected a value, found "True"/],
  ['"a\nb"', /^1:1 syntax: .*before the line ends/],
  ['"abc', /^1:1 syntax: .*never closed/],
  ['"a\tb"', /^1:3 syntax: control characters/],
  ['"\\x41"', /^1:2 syntax: .*valid escape/],
  ['"\\u12G4"', /^1:2 syntax: .*hexadecimal/],
  ["1 1", /^1:3 syntax: expected nothing after/],
  ['{\r\n  "a": tru\r\n}', /^2:8 syntax: .*"tru"/],
] as const) {
  test(`JSON syntax: ${JSON.stringify(input)}`, () => one(jsonIssues(s, input), pattern));
}

test("a duplicate key is an error, even when it is spelled with an escape", () => {
  one(jsonIssues(object({ a: number() }), '{"a":1,\n"\\u0061":2}'), /^2:1 duplicate: duplicate key "a", first used at 1:2/);
});

test("nesting is limited", () => {
  const deep = (n: number) => "[".repeat(n) + "]".repeat(n);
  one(jsonIssues(s, deep(101)), /^1:101 syntax: nested more than 100/);
  one(jsonIssues(s, deep(100)), /type: expected a string, found an array/);
  one(jsonIssues(s, "[".repeat(1_000_000)), /nested more than/);
  assert.throws(() => parseJson(s, '""', { maxDepth: 1e6 }), RangeError);
});

test("a leading byte order mark is skipped and not counted", () => {
  assert.equal(parseJson(s, '\ufeff"x"'), "x");
  one(jsonIssues(s, "\ufeff?"), /^1:1 /);
});

function plain(node: JsonNode): unknown {
  switch (node.kind) {
    case "string": case "boolean": return node.value;
    case "number": return Number(node.raw);
    case "null": return null;
    case "array": return node.items.map(plain);
    case "object": return Object.fromEntries([...node.members].map(([key, member]) => [key, plain(member.value)]));
  }
}

test("agrees with JSON.parse on 30,000 damaged documents", () => {
  const seeds = [
    '{"a":[1,-2.5e+3,0],"b\\n":"\\u00e9\\\\\\"","c":{"d":null,"e":true,"f":false}}',
    '[ "x" , [ ] , { } , 1E400 , -0 , "\\ud83d\\ude00" ]\n',
    '{"__proto__":{"x":1},"constructor":"","":0.10}',
  ];
  const alphabet = '{}[]",:\\/0123456789-+.eEtruefalsn \n\t\u0000\u00e9';
  let state = 12345;
  const random = (n: number) => (state = (state * 1103515245 + 12345) % 2147483648) % n;
  let accepted = 0;
  for (let round = 0; round < 30_000; round++) {
    let text = seeds[round % seeds.length]!;
    for (let edits = random(3); edits >= 0; edits--) {
      const at = random(text.length + 1);
      const char = alphabet[random(alphabet.length)]!;
      text = text.slice(0, at) + (random(3) ? char : "") + text.slice(at + random(3));
    }
    let expected: { value: unknown } | undefined;
    try { expected = { value: JSON.parse(text) }; } catch { /* invalid */ }
    const report = new Report(new Source(text, "fuzz"));
    let actual: { value: unknown } | undefined;
    try { actual = { value: plain(readJson(report, 100)) }; } catch { assert.equal(report.issues.length, 1); }
    // JSON.parse keeps the last duplicate; this parser reports it instead.
    if (report.issues.some((issue) => issue.code === "duplicate")) continue;
    assert.deepEqual(actual, expected, text);
    if (actual) accepted++;
  }
  assert.ok(accepted > 1000, `only ${accepted} documents were valid`);
});

test("__proto__ is data and never changes a prototype", () => {
  const shape = object(Object.fromEntries([["__proto__", string()]]));
  const value = parseJson(shape, '{"__proto__":"x"}');
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.deepEqual(Object.entries(value), [["__proto__", "x"]]);
  one(jsonIssues(object({}), '{"__proto__":{"admin":true}}'), /^1:2 unknown: unknown key "__proto__"/);
  one(jsonIssues(object({ toString: string() }), "{}"), /missing key "toString"/);
});

test("map() reports a thrown error at the value", () => {
  const even = map(number(), (n) => { if (n % 2) throw new Error("must be even"); return n / 2; });
  assert.deepEqual(parseJson(array(even), "[2,4]"), [1, 2]);
  one(jsonIssues(array(even), "[2,\n  3]"), /^2:3 value: must be even/);
});

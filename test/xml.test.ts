import assert from "node:assert/strict";
import { test } from "node:test";
import { array, attr, boolean, integer, map, number, object, oneOf, optional, parseXml, string, text } from "../src/index.ts";
import { one, xmlIssues } from "./helpers.ts";

const s = string();

for (const [input, pattern] of [
  ["", /^1:1 syntax: expected an element, but the text ends/],
  ["hello", /^1:1 syntax: expected an element/],
  ["<a>", /^1:1 syntax: <a> is never closed/],
  ["<a", /^1:1 syntax: the <a> tag is never closed/],
  ["<a>\n</b>", /^2:1 syntax: <\/b> does not match <a>, opened at 1:1/],
  ["<a/><b/>", /^1:5 syntax: only one root/],
  ["<a x=1/>", /^1:6 syntax: .*quotes/],
  ["<a x/>", /^1:4 syntax: attribute "x" needs a value/],
  ['<a x="1"y="2"/>', /^1:9 syntax: expected a space/],
  ['<a x="<"/>', /^1:7 syntax: "<"/],
  ["<a>1 & 2</a>", /^1:6 syntax: "&" must be written/],
  ["<a>&nbsp;</a>", /^1:4 syntax: unknown entity "&nbsp;"/],
  ["<a>&toString;</a>", /unknown entity/],
  ["<a>&#0;</a>", /not a character XML allows/],
  ["<a>&#x110000;</a>", /not a character XML allows/],
  ["<a>\u0001</a>", /^1:4 syntax: this character/],
  ["<a>]]></a>", /^1:4 syntax: "]]>"/],
  ["<a><!-- x -- y --></a>", /^1:11 syntax: "--"/],
  ["<a><!-- x ---></a>", /syntax: a comment cannot end/],
  ["<a><!-- x </a>", /^1:4 syntax: this comment is never closed/],
  ["<a><![CDATA[x</a>", /^1:4 syntax: this CDATA section/],
  [" <?xml version='1.0'?><a/>", /^1:2 syntax: the XML declaration/],
  ["<1a/>", /^1:2 syntax: expected an element name/],
] as const) {
  test(`XML syntax: ${JSON.stringify(input)}`, () => one(xmlIssues(s, input), pattern));
}

test("DOCTYPE is refused, so entities cannot expand or read files", () => {
  const bomb = '<!DOCTYPE a [<!ENTITY x "xxxx"><!ENTITY y "&x;&x;">]><a>&y;</a>';
  one(xmlIssues(s, bomb), /^1:1 syntax: DOCTYPE is not supported/);
  one(xmlIssues(s, '<!DOCTYPE a SYSTEM "file:///etc/passwd"><a/>'), /DOCTYPE/);
});

test("text is joined across CDATA, comments and references, and never trimmed", () => {
  assert.equal(parseXml(s, "<a> x<!-- no -->&lt;<![CDATA[<b>&amp;]]>&#x1F600;<?pi?>\r\n </a>"), " x<<b>&amp;😀\n ");
  assert.equal(parseXml(object({ x: attr(s) }), "<a x='1\n2&#10;3'/>").x, "1 2\n3");
});

test("a string keeps its zeros and a number is converted only when asked", () => {
  const schema = object({ zip: s, count: integer(), open: boolean() });
  assert.deepEqual(parseXml(schema, "<r><zip>00501</zip><count> 007 </count><open>1</open></r>"), { zip: "00501", count: 7, open: true });
});

test("one element and many give the same shape", () => {
  const flat = object({ item: array(integer()) });
  assert.deepEqual(parseXml(flat, "<r/>"), { item: [] });
  assert.deepEqual(parseXml(flat, "<r><item>1</item></r>"), { item: [1] });
  assert.deepEqual(parseXml(flat, "<r><item>1</item><item>2</item></r>"), { item: [1, 2] });
  const wrapped = object({ items: array(integer(), { element: "item" }) });
  assert.deepEqual(parseXml(wrapped, "<r><items><item>1</item></items></r>"), { items: [1] });
  assert.deepEqual(parseXml(wrapped, "<r><items/></r>"), { items: [] });
  one(xmlIssues(wrapped, "<r/>"), /missing element "items" in <r>/);
  assert.deepEqual(parseXml(array(integer(), { element: "n" }), "<r><n>1</n></r>"), [1]);
  assert.deepEqual(parseXml(object({ item: optional(array(s)) }), "<r/>"), {});
});

test("a second copy of a single field is an error at the copy", () => {
  one(xmlIssues(object({ id: s }), "<r>\n<id>1</id>\n<id>2</id></r>"), /^3:2 repeated: <id> can appear only once here, first used at 2:2/);
});

test("nothing in the document is dropped without saying so", () => {
  const schema = object({ id: s });
  one(xmlIssues(schema, '<r new="1"><id>1</id></r>'), /^1:4 unknown: unknown attribute "new"/);
  one(xmlIssues(schema, "<r><id>1</id><x/></r>"), /unknown element "x"/);
  one(xmlIssues(schema, "<r>stray<id>1</id></r>"), /^1:4 unknown: unexpected text "stray"/);
  one(xmlIssues(schema, '<r><id unit="kg">1</id></r>'), /unknown attribute "unit"/);
  one(xmlIssues(schema, "<r><id>1<b>2</b></id></r>"), /expected only text in <id>, found the element <b>/);
  one(xmlIssues(object({ n: array(s, { element: "i" }) }), "<r><n><i>1</i><j/></n></r>"), /unknown element "j"$/);
  const loose = { unknown: "ignore" } as const;
  assert.deepEqual(parseXml(schema, '<r new="1">stray<id unit="kg">1</id><x/></r>', loose), { id: "1" });
});

test("ignoring unknown data still checks known data", () => {
  const issues = xmlIssues(object({ n: number() }), "<r><n>x</n><n>2</n><z/></r>", { unknown: "ignore" });
  assert.equal(issues.length, 2, issues.join("\n"));
});

test("text() reads an element that also has attributes", () => {
  const price = object({ currency: attr(s), amount: text(number()) });
  assert.deepEqual(parseXml(price, '<p currency="USD">9.50</p>'), { currency: "USD", amount: 9.5 });
  one(xmlIssues(price, '<p currency="USD"></p>'), /^1:2 type: expected a number, found nothing/);
});

test("mixing up attributes and elements is explained", () => {
  assert.deepEqual(xmlIssues(object({ id: s }), '<r id="1"/>'), [
    '1:2 missing: missing element "id" in <r>',
    '1:4 unknown: unknown attribute "id"; the schema expects an element, so mark the field with attr() if this is right',
  ]);
  one(xmlIssues(object({ id: attr(optional(s)) }), "<r><id>1</id></r>"), /unknown element "id"; the schema expects an attribute$/);
});

test("ignoring extras still reports data that is there under the wrong name or place", () => {
  const loose = { unknown: "ignore" } as const;
  const wrapped = object({ items: array(s, { element: "item" }) });
  one(xmlIssues(wrapped, "<r><items><Item>1</Item></items></r>", loose), /unknown element "Item"; did you mean "item"/);
  one(xmlIssues(wrapped, "<r><items>1</items></r>", loose), /unexpected text "1"/);
  one(xmlIssues(object({ id: optional(s) }), '<r id="1"/>', loose), /unknown attribute "id"/);
  assert.deepEqual(parseXml(wrapped, '<r id="1"><items n="1"><item>1</item><x/></items></r>', loose), { items: ["1"] });
});

test("very long names and references are handled and shortened", () => {
  assert.ok(xmlIssues(s, `<${"a".repeat(100_000)}>`)[0]!.length < 200);
  assert.equal(parseXml(s, `<a>&#${"0".repeat(100)}65;</a>`), "A");
  one(xmlIssues(s, `<a>&${"b".repeat(100)};</a>`), /unknown entity/);
});

test("namespace declarations are not data, and prefixes are part of the name", () => {
  const schema = object({ "a:id": s });
  assert.deepEqual(parseXml(schema, '<r xmlns:a="urn:x" xml:lang="en"><a:id>1</a:id></r>'), { "a:id": "1" });
});

test("duplicate attributes and every other problem are reported together", () => {
  const issues = xmlIssues(object({ x: attr(integer()), kind: oneOf("new", "used") }), '<r x="1.5" x="2"><kind>sued</kind></r>');
  assert.deepEqual(issues, [
    '1:7 type: expected a whole number, found "1.5"',
    '1:12 duplicate: duplicate attribute "x", first used at 1:4',
    '1:24 type: expected one of "new", "used", found "sued"; did you mean "used"?',
  ]);
});

test("map() on a simple element points at its text", () => {
  const never = map(s, () => { throw new Error("no"); });
  one(xmlIssues(object({ a: never }), "<r><a>  x</a></r>"), /^1:9 value: no/);
});

test("nesting is limited", () => {
  one(xmlIssues(s, "<a>".repeat(1_000_000)), /nested more than 100/);
});

# caretparse

One schema for JSON and XML. You get back a typed value, or errors that point at the exact line and column.

It can also check an SAP IDoc or OData file against a [database staging table](#loading-host-system-files-into-a-staging-table) before you load it, and tell you which line of the file each rejected value came from.

```ts
import { array, attr, type Infer, integer, number, object, oneOf, parseJson, parseXml, string } from "caretparse";

const Order = object({
  id: attr(string()),                       // an attribute in XML, a plain key in JSON
  currency: attr(oneOf("USD", "CAD", "EUR")),
  items: array(
    object({ sku: attr(string()), quantity: integer(), price: number() }),
    { element: "item" },                    // <items><item/><item/></items>
  ),
});
type Order = Infer<typeof Order>;           // no second definition to maintain

const fromPartner = parseXml(Order, xmlText, { file: "order.xml" });
const fromApi = parseJson(Order, jsonText, { file: "order.json" });
```

The same mistakes, reported in both formats:

```text
bad.json:6:33 expected a whole number, found the string "three"
6 |     { "sku": "007", "quantity": "three", "price": 9.5 },
  |                                 ^^^^^^^
```

```text
bad.xml:5:31 expected a whole number, found "three"
5 |     <item sku="007"><quantity>three</quantity><price>9.50</price></item>
  |                               ^^^^^
```

TypeScript, no runtime dependencies. It is a small library built to be read: the parsers, the schemas and the staging module are each one file.

## Why

Most validators check a value after the text is gone. They can tell you `items[41].quantity` is wrong, but not where that is in a 3,000-line file from a partner. caretparse keeps the position of everything it reads, so it can.

XML has a second problem: it doesn't say what type anything is. Converters guess, and `<sku>007</sku>` becomes `7`, or a list with one entry stops being a list. Here the schema decides, so there is nothing to guess.

- **Text stays text.** `"007"` is only a number if the schema says so.
- **A list is always a list**, even with one entry.
- **Nothing is dropped quietly.** Unknown fields, repeated fields and stray text are errors, with a suggestion when a name looks misspelled. Pass `unknown: "ignore"` to skip unknown names.
- **Digits are not lost.** An integer too large for a JavaScript number is an error that suggests `bigint()`.
- **Every problem is reported at once**, not just the first.

## Loading host-system files into a staging table

`caretparse/staging` checks an inbound file, such as an SAP IDoc or an OData response, against the table it is headed for. Rows that fit come back ready to insert. Values that don't fit come back as rejects, before the database sees them.

```ts
import { date, decimal, from, stageXml, table, toInsert, varchar } from "caretparse/staging";

const orderItem = table("staging.order_item", {
  dialect: "postgres",
  rows: "IDOC/E1EDP01",                     // each of these becomes a row
  columns: {
    doc_num:  from("../EDI_DC40/DOCNUM", varchar(16), { required: true }),
    material: from("E1EDP19[QUALF=002]/IDTNR", varchar(35, { stripZeros: true }), { required: true }),
    quantity: from("MENGE", decimal(13, 3), { required: true }),
    price:    from("VPREI", decimal(11, 2)),
    due_date: from("E1EDP20/EDATU", date()),
  },
});

// idocText, batch and client are yours: the file, a load id and a database connection.
const { rows, rejects, report } = stageXml(orderItem, idocText, { file: "orders05.xml" });
for (const { text, values } of toInsert(orderItem, rows, { batch_id: batch, source_line: (row) => row.line })) {
  await client.query(text, values);         // use your own driver, inside one transaction
}
```

```text
orders05.xml:29:14 price: 3 decimal places do not fit decimal(11,2); the database would round this silently
29 |       <VPREI>7.125</VPREI>
   |              ^^^^^
```

That one matters: Postgres and SQL Server store `7.125` as `7.13` in that column and never mention it.

It also:

- reads SAP's conventions: a trailing minus (`3.000-`), empty dates (`00000000`), `X` flags, zero-padded keys and qualified segments (`E1EDP19[QUALF=002]`);
- lists source fields that no column uses, and columns that never matched anything, so a new field or a mistyped path doesn't go unnoticed;
- compares your description with `INFORMATION_SCHEMA.COLUMNS` using `compareTable()`, so a column that is too narrow shows up before the first file does.

[docs/staging.md](docs/staging.md) has the full rules and limits.

## Try it

You need Node 22.18 or later. It is not on npm yet.

```sh
git clone https://github.com/CollinPadd/caretparse.git
cd caretparse
npm ci
npm test
npm run example          # one schema, JSON and XML, good and bad files
npm run example:staging  # an SAP-style order into a staging table
```

## Reference

| Function | Result |
|---|---|
| `parseJson(schema, text, options?)`, `parseXml(…)` | The value, or throws `ParseError` |
| `safeParseJson(…)`, `safeParseXml(…)` | `{ ok: true, value }` or `{ ok: false, error }` |

`error.message` is ready to print. `error.issues` has the `code`, `message`, `path`, `line`, `column`, `start` and `end` of each problem. Options are `file` (a name for messages), `unknown` (`"error"` or `"ignore"`) and `maxDepth` (100 unless you change it).

| Schema | Accepts |
|---|---|
| `string()` | Text exactly as written |
| `number()` | A finite number. Whole numbers written in full must be exact; fractions and exponents round as floats do |
| `integer()` | A whole number that is held exactly |
| `bigint()` | A whole number of up to 4,096 digits |
| `boolean()` | `true` or `false`, and `1` or `0` in XML |
| `oneOf("a", "b")` | One of the listed strings |
| `object({ … })` | Named fields |
| `array(entry, { element? })` | A list. In XML, `element` names the entries inside a wrapper; without it the field's own element repeats |
| `optional(schema)` | A field that may be missing |
| `nullable(schema)` | JSON `null` as well |
| `attr(schema)`, `text(schema)` | An XML attribute, or an element's own text. In JSON, both are ordinary keys |
| `map(schema, fn)` | The value `fn` returns. If `fn` throws, its message is reported at the value |

## Limits

- **Whole documents only.** The text is held in memory. For files of hundreds of megabytes, use a streaming parser.
- **DOCTYPE is refused.** That rules out entity-expansion and external-file attacks, and also any document that relies on a DTD.
- **Namespace prefixes are part of the name.** `a:id` matches the key `"a:id"`, and prefixes are not checked against their declarations.
- **Text comes in already decoded**, so an `encoding="…"` declaration is not acted on.
- **XML has no null and no empty list.** An absent repeated element gives `[]`, and `<a/>` is an empty string rather than a missing field.
- **Not included:** recursive schemas, unions, `xsi:nil`, XSD, comments in JSON, and writing JSON or XML.

## How it was checked

- **JSON:** agrees with `JSON.parse` on 30,000 randomly damaged documents, in the test suite. On [JSONTestSuite](https://github.com/nst/JSONTestSuite) it accepts every valid file except the two with duplicate keys, which it refuses on purpose, and accepts none of the invalid ones.
- **XML:** compared with Python's expat on 8,000 randomly damaged documents. They differed only on malformed version numbers, which expat lets through. In the [W3C test suite](https://www.w3.org/XML/Test/), most files use a DOCTYPE and are refused for that. The not-well-formed files it does accept come down to the limits above (namespaces and encodings), XML 1.1 rules, and names allowed only since XML 1.0's fifth edition.
- **Staging:** the test suite loads the example IDoc, and a 9,001-row file, into Postgres (through [PGlite](https://pglite.dev)) and reads them back. The SQL Server output has unit tests but has not been run against a server.

The JSONTestSuite, W3C and expat comparisons were run by hand and are not part of this repository.

## Alternatives

If you only need one piece of this, a more established library may suit you better:

- JSON, already parsed: [Zod](https://zod.dev) or [Valibot](https://valibot.dev).
- Line numbers for JSON Schema errors: [better-ajv-errors](https://www.npmjs.com/package/@sidvind/better-ajv-errors).
- XML to objects, with many more options: [fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser).
- Typed XML: [stax-xml](https://clickin.github.io/stax-xml/api/converter/) or [schema-xml](https://jsr.io/@asguho/schema-xml/doc).
- IDocs in SQL: [erpl_idoc](https://duckdb.org/community_extensions/extensions/erpl_idoc) for DuckDB.

What I didn't find in one place was both formats, one typed schema, and positions on validation errors.

## License

Apache 2.0. Written from the public specifications ([RFC 8259](https://www.rfc-editor.org/rfc/rfc8259), [XML 1.0](https://www.w3.org/TR/xml/)); no code was taken from other parsers.

# Staging inbound files

`caretparse/staging` turns one JSON or XML file into rows for one database table. It reads and checks. It never connects to a database.

## Paths

`rows` is the path from the top of the document to whatever becomes a row. The XML root element's own name is left out. Each column's path starts at the row.

| Path | Finds |
|---|---|
| `MENGE` | A child element, or a JSON key |
| `E1EDP20/EDATU` | A value one level further down |
| `@id` | An XML attribute |
| `../EDI_DC40/DOCNUM` | A value beside the row's parent segment |
| `E1EDP19[QUALF=002]/IDTNR` | The segment whose `QUALF` is `002` |
| `.` | The row itself, or, for `rows`, a JSON list that is the whole document |

A JSON list stands for its entries, so `d/results` (OData v2) and `value` (OData v4) both work as `rows`.

If a path finds two values, the row is rejected instead of taking the first. Names containing `/`, `@`, `[` or `]` can't be written in a path.

## Column types

| Type | Accepts | Gives |
|---|---|---|
| `varchar(n, { stripZeros? })` | Text, without trailing blanks. Postgres length is in characters, SQL Server length in UTF-8 bytes | `string` |
| `nvarchar(n, { stripZeros? })` | The same, measured in UTF-16 units. SQL Server only | `string` |
| `decimal(p, s)` | `12.5`, `-12.5`, `12.5-` | `string`, so no digit passes through a float |
| `int()` | A 32-bit whole number | `number` |
| `date()` | `20270115`, `2027-01-15`, `2027-01-15T00:00:00Z`, or `/Date(ms)/`. A time of day other than midnight is an error | `"2027-01-15"` |
| `time()` | `081500`, `08:15:00` or `PT08H15M00S` | `"08:15:00"` |
| `flag()` | `X`, blank, `true` or `false` | `boolean` |

- **Absent, blank and null are the same thing**, because SAP leaves blank fields out. They become `NULL`, which `required: true` rejects. For `flag()` they mean `false`, so a flag is never `NULL` and never rejected as missing.
- **`00000000` is an empty date.** `000000` is midnight, not an empty time.
- **`stripZeros`** changes only values made entirely of digits, so `00A123` stays as it is.
- **`noData: "/"`** treats a marker as blank. It is off by default because `/` can be real data.
- **Commas in numbers are rejected**, not guessed at: `1.234` and `1,234` mean different things in different countries.
- **Exponents (`1.5E+2`) and `/Date(ms+offset)/` are rejected** rather than converted.
- **In XML, a line break after the opening tag** and the indent that follows are dropped as layout. Other leading spaces are kept.
- **Currency amounts are not shifted.** Some currencies, such as JPY, have no decimals, and systems disagree about how to send them. Check yours.
- **On SQL Server**, a `varchar` column with an older collation replaces characters it can't store with `?`. Use `nvarchar` if names may contain them.

## Results

- `rows`: rows that fit. `values` is typed from the columns, and `file` and `line` are there for lineage columns.
- `rejects`: every bad value, with `row`, `column`, `value` and an `issue` that holds the line and column. If any value in a row is bad, the whole row stays out of `rows`.
- `unmapped`: source fields holding data that no column reads. List expected ones, such as `"@SEGMENT"`, under `ignore`.
- `unmatched`: columns whose path found nothing in any row. Check these for typos.
- `report`: the rejects drawn against the file. It shows the first 20.

A file with broken syntax or duplicate keys throws `ParseError`, and so does one where `rows` finds nothing or no column matches at all. An empty JSON list at `rows` is fine and gives no rows.

## Inserting

`toInsert()` returns `{ text, values }` pairs with `$1` markers for Postgres or `@p1` for SQL Server. File data is never written into the SQL. Large loads are split to fit each database's parameter limits, so run all the statements in one transaction.

To reload a file safely, delete its earlier rows by document number in that same transaction before inserting.

## Checking the table

```ts
const { rows: actual } = await client.query(
  "SELECT * FROM information_schema.columns WHERE table_schema = 'staging' AND table_name = 'order_item'");
const problems = compareTable(orderItem, actual, ["batch_id", "source_line"]);
```

It reports missing columns, columns that are too narrow, mismatched types, `NOT NULL` columns that may receive `NULL`, and required columns nothing fills. The third argument names columns you fill yourself, including SQL Server identity columns, which that view doesn't mark.

## Not included

Flat-file IDocs, live SAP connections, creating or migrating tables, `MERGE`, Oracle and streaming.

/**
 * Lines up inbound host-system files, such as SAP IDocs and OData responses,
 * with a database staging table. Rows that fit are returned ready to insert.
 * Rows that do not are returned as rejects that name the table column and the
 * exact place in the file.
 */
import { ParseError, readDocument, type ReadOptions, render } from "./document.ts";
import { type Issue, type IssueCode, quote, shorten } from "./source.ts";
import { type Node, Report } from "./tree.ts";

export { ParseError } from "./document.ts";
export type { Issue, IssueCode } from "./source.ts";

export type Dialect = "postgres" | "sqlserver";

// ----------------------------------------------------------- column types

type Outcome<T> = { readonly value: T } | { readonly code: IssueCode; readonly message: string };

/** How a source value becomes a column value. */
export interface ColumnType<out T> {
  /** The SQL type, such as `decimal(13,3)`. */
  readonly sql: string;
  /** @internal */
  readonly family: "text" | "decimal" | "integer" | "date" | "time" | "flag";
  /** @internal The most characters the value can need as text. */
  readonly width: number;
  /** @internal */
  readonly digits?: { readonly precision: number; readonly scale: number };
  /** @internal What a blank value means: usually null, but false for a flag. */
  readonly blank: T | null;
  /** @internal */
  read(text: string, dialect: Dialect): Outcome<T | null>;
}

export interface TextOptions {
  /** Remove the zero padding SAP adds to all-digit keys: `000123` to `123`. */
  readonly stripZeros?: boolean;
}

/**
 * Text of up to `length`. Postgres counts characters. SQL Server counts bytes,
 * so there the UTF-8 size is used, which no collation exceeds.
 */
export function varchar(length: number, options: TextOptions = {}): ColumnType<string> {
  return textType("varchar", length, options, (text, dialect) =>
    dialect === "postgres" ? [[...text].length, "characters"] : [utf8Size(text), "bytes"]);
}

function utf8Size(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** SQL Server Unicode text, whose length counts UTF-16 units. */
export function nvarchar(length: number, options: TextOptions = {}): ColumnType<string> {
  return textType("nvarchar", length, options, (text) => [text.length, "characters"]);
}

function textType(name: string, length: number, options: TextOptions, measure: (text: string, dialect: Dialect) => [number, string]): ColumnType<string> {
  whole(length, 1, `${name}() length`);
  const sql = `${name}(${length})`;
  return {
    sql, family: "text", width: length, blank: null,
    read(raw, dialect) {
      const text = options.stripZeros && /^[0-9]+$/.test(raw) ? raw.replace(/^0+(?=[0-9])/, "") : raw;
      if (text.includes("\0")) return { code: "value", message: "text with a NUL character cannot be loaded safely" };
      if (/\p{Cs}/u.test(text)) return { code: "value", message: "this text contains half of a surrogate pair, which is not valid Unicode" };
      const [size, unit] = measure(text, dialect);
      return size <= length ? { value: text } : { code: "range", message: `${size} ${unit} do not fit ${sql}` };
    },
  };
}

/**
 * An exact decimal, returned as a string so no digit passes through a float.
 * Accepts SAP's trailing minus. Digits that the database would round away
 * without telling anyone are an error.
 */
export function decimal(precision: number, scale: number): ColumnType<string> {
  whole(precision, 1, "decimal() precision");
  whole(scale, 0, "decimal() scale");
  if (scale > precision) throw new TypeError("decimal() scale cannot be larger than its precision");
  const sql = `decimal(${precision},${scale})`;
  return {
    sql, family: "decimal", width: precision + 2, digits: { precision, scale }, blank: null,
    read(raw) {
      const number = plainDecimal(raw);
      if (!number) return { code: "type", message: `expected a number for ${sql}, found ${quote(raw)}` };
      const { negative, integer, fraction } = number;
      const needed = fraction.replace(/(?<!0)0+$/, "").length;
      if (needed > scale) return { code: "range", message: `${needed} decimal places do not fit ${sql}; the database would round this silently` };
      if (integer.length > precision - scale) return { code: "range", message: `${integer.length} digits before the decimal point do not fit ${sql}` };
      const kept = fraction.slice(0, scale);
      const digits = (integer || "0") + (kept && `.${kept}`);
      return { value: (negative && /[1-9]/.test(digits) ? "-" : "") + digits };
    },
  };
}

/** A 32-bit whole number. For anything larger use `decimal(precision, 0)`. */
export function int(): ColumnType<number> {
  return {
    sql: "int", family: "integer", width: 11, blank: null,
    read(raw) {
      const number = plainDecimal(raw);
      if (!number || /[1-9]/.test(number.fraction)) return { code: "type", message: `expected a whole number for int, found ${quote(raw)}` };
      const size = Number(number.integer);
      const value = number.negative && size > 0 ? -size : size;
      if (value > 2147483647 || value < -2147483648) return { code: "range", message: "this number does not fit int; use decimal(precision, 0)" };
      return { value };
    },
  };
}

function plainDecimal(text: string): { negative: boolean; integer: string; fraction: string } | undefined {
  const match = /^([+-]?)([0-9]*)(?:\.([0-9]*))?([+-]?)$/.exec(text);
  if (!match) return undefined;
  const [, before = "", integer = "", fraction = "", after = ""] = match;
  if (integer + fraction === "" || (before && after)) return undefined;
  return { negative: before + after === "-", integer: integer.replace(/^0+/, ""), fraction };
}

/**
 * A calendar date, returned as `YYYY-MM-DD`. Reads SAP's `YYYYMMDD`, ISO
 * dates, and OData v2 `/Date(ms)/` values. A time of day other than midnight
 * is an error. SAP's empty date, `00000000`, becomes null.
 */
export function date(): ColumnType<string> {
  return {
    sql: "date", family: "date", width: 10, blank: null,
    read(raw) {
      if (raw === "00000000") return { value: null };
      const wrong: Outcome<string> = { code: "type", message: `expected a real date such as 20270115, found ${quote(raw)}` };
      const odata = /^\/Date\((-?[0-9]{1,15})\)\/$/.exec(raw);
      if (odata) {
        const ms = Number(odata[1]);
        if (ms % 86_400_000 !== 0) return { code: "value", message: "this date also has a time of day, which a date column would drop" };
        return calendar(new Date(ms)) ?? wrong;
      }
      const match = /^([0-9]{4})(-?)([0-9]{2})\2([0-9]{2})$/.exec(raw.replace(/(?<=^.{10})T00:00:00(?:\.0+)?Z?$/, ""));
      if (!match) return wrong;
      const iso = `${match[1]}-${match[3]}-${match[4]}`;
      const found = calendar(new Date(`${iso}T00:00:00Z`));
      return found?.value === iso ? found : wrong;
    },
  };
}

function calendar(day: Date): { value: string } | undefined {
  const year = day.getUTCFullYear();
  return year >= 1 && year <= 9999 ? { value: day.toISOString().slice(0, 10) } : undefined;
}

/** A time of day, returned as `HH:MM:SS`. Reads `HHMMSS`, `HH:MM:SS` and OData v2's `PT08H15M00S`. */
export function time(): ColumnType<string> {
  return {
    sql: "time", family: "time", width: 8, blank: null,
    read(raw) {
      const plain = raw.replace(/^PT([0-9]{2})H([0-9]{2})M([0-9]{2})S$/, "$1$2$3");
      const match = /^([01][0-9]|2[0-3])(:?)([0-5][0-9])\2([0-5][0-9])$/.exec(plain);
      if (!match) return { code: "type", message: `expected a time such as 081500, found ${quote(raw)}` };
      return { value: `${match[1]}:${match[3]}:${match[4]}` };
    },
  };
}

/** A yes/no column. Reads SAP's `X` and blank, and JSON `true` and `false`. */
export function flag(): ColumnType<boolean> {
  return {
    sql: "flag", family: "flag", width: 5, blank: false,
    read(raw) {
      if (raw === "X" || raw === "true") return { value: true };
      if (raw === "false") return { value: false };
      return { code: "type", message: `expected "X" or blank, found ${quote(raw)}` };
    },
  };
}

function whole(value: number, least: number, what: string): void {
  if (!Number.isInteger(value) || value < least) throw new TypeError(`${what} must be a whole number of at least ${least}`);
}

// ------------------------------------------------------------------ paths

interface Step {
  readonly name: string;
  readonly where?: { readonly name: string; readonly value: string };
}

const STEP = /(\.\.|\.|@?[^/@[\]]+)(?:\[([^/@[\]=]+)=([^\]]*)\])?(?:\/(?=.)|$)/y;

/** Reads a path such as `../E1EDK03[IDDAT=012]/DATUM`. */
function parsePath(path: string): Step[] {
  const steps: Step[] = [];
  STEP.lastIndex = 0;
  while (STEP.lastIndex < path.length || steps.length === 0) {
    const match = STEP.exec(path);
    if (!match) throw new TypeError(`cannot read the path ${quote(path)}`);
    const [, name = "", key, value = ""] = match;
    if (name === ".." && steps.some((step) => step.name !== "..")) throw new TypeError(`".." can only start a path: ${quote(path)}`);
    if (key !== undefined && name.startsWith(".")) throw new TypeError(`[NAME=value] needs a name before it: ${quote(path)}`);
    steps.push(key === undefined ? { name } : { name, where: { name: key, value } });
  }
  return steps.filter((step) => step.name !== ".");
}

/** A node together with the nodes that contain it, outermost first. */
interface Place {
  readonly node: Node;
  readonly parents: readonly Node[];
}

/** Elements grouped by child name, so that looking one up does not rescan them all. */
const grouped = new WeakMap<Node, Map<string, Node[]>>();

/** Children by name. A JSON array stands for its items, as repeats do in XML. */
function childrenOf(node: Node, name: string): readonly Node[] {
  if (node.kind === "element") {
    if (!name.startsWith("@")) {
      let groups = grouped.get(node);
      if (!groups) {
        groups = Map.groupBy(node.children, (child) => child.name);
        grouped.set(node, groups);
      }
      return groups.get(name) ?? [];
    }
    const attribute = node.attributes.get(name.slice(1));
    return attribute ? [attribute.value] : [];
  }
  if (node.kind !== "object") return [];
  const member = node.members.get(name);
  return member ? spread(member.value) : [];
}

function spread(node: Node): readonly Node[] {
  return node.kind === "array" ? node.items : [node];
}

/** Follows a path, calling `used` for each field a `[NAME=value]` test reads. */
function follow(start: Place, steps: readonly Step[], used: (node: Node) => void): Place[] {
  let places = [start];
  for (const { name, where } of steps) {
    if (name === "..") {
      places = places.map(({ parents }) => ({ node: parents.at(-1)!, parents: parents.slice(0, -1) }));
      continue;
    }
    places = places.flatMap(({ node, parents }) => {
      const inside = [...parents, node];
      return childrenOf(node, name)
        .filter((child) => !where || childrenOf(child, where.name).some((test) => {
          used(test);
          return trimEnd(textOf(test) ?? "") === where.value;
        }))
        .map((child) => ({ node: child, parents: inside }));
    });
  }
  return places;
}

/** The text of a simple value, null for JSON null, undefined for a container. */
function textOf(node: Node): string | null | undefined {
  switch (node.kind) {
    case "string": case "text": return node.value;
    case "number": return node.raw;
    case "boolean": return String(node.value);
    case "null": return null;
    case "element": return node.children.length === 0 ? node.text.value : undefined;
    default: return undefined;
  }
}

function trimEnd(text: string): string {
  return text.replace(/(?<![ \t\r\n])[ \t\r\n]+$/, "");
}

// ----------------------------------------------------------------- tables

export interface ColumnOptions {
  /** Refuse the row when the value is absent, blank or null. A `flag()` is never refused. */
  readonly required?: boolean;
  /** A value the host sends to mean "no data", such as `"/"`. */
  readonly noData?: string;
}

export interface Column<out T> {
  readonly path: string;
  readonly type: ColumnType<unknown>;
  readonly required: boolean;
  readonly noData: string | undefined;
  /** @internal */
  readonly steps: readonly Step[];
  /** @internal Exists only in the type system, to carry `T`. */
  readonly output?: T;
}

/** Fills a column from the value at `path`, which is relative to the row. */
export function from(path: string, type: ColumnType<boolean>, options?: ColumnOptions): Column<boolean>;
export function from<T>(path: string, type: ColumnType<T>, options: ColumnOptions & { readonly required: true }): Column<T>;
export function from<T>(path: string, type: ColumnType<T>, options?: ColumnOptions): Column<T | null>;
export function from<T>(path: string, type: ColumnType<T>, options: ColumnOptions = {}): Column<T | null> {
  return { path, type, required: options.required ?? false, noData: options.noData, steps: parsePath(path) };
}

type Columns = Readonly<Record<string, Column<unknown>>>;

export interface TableOptions<C extends Columns> {
  readonly dialect: Dialect;
  /** Path from the top of the document to whatever becomes one row. */
  readonly rows: string;
  readonly columns: C;
  /** Source names to leave out of `unmapped`, such as `"@SEGMENT"`. */
  readonly ignore?: readonly string[];
}

export interface Table<C extends Columns = Columns> extends TableOptions<C> {
  readonly name: string;
}

/** The values of one row, typed from the table's columns. */
export type RowOf<T> = T extends Table<infer C> ? { [K in keyof C]: C[K] extends Column<infer V> ? V : never } : never;

/** Describes a staging table and where each of its columns comes from. */
export function table<const C extends Columns>(name: string, options: TableOptions<C>): Table<C> {
  identifier(name, options.dialect);
  const depth = parsePath(options.rows);
  if (depth.some((step) => step.name === "..")) throw new TypeError('the rows path cannot use ".."');
  const columns = Object.entries(options.columns);
  if (columns.length === 0) throw new TypeError("a table needs at least one column");
  for (const [column, { type, steps }] of columns) {
    if (steps.filter((step) => step.name === "..").length > depth.length) throw new TypeError(`the path for ${column} goes above the top of the document`);
    if (options.dialect === "postgres" && type.sql.startsWith("nvarchar")) throw new TypeError(`${column}: Postgres has no nvarchar; use varchar()`);
  }
  return { ...options, name };
}

// ---------------------------------------------------------------- staging

export interface StagedRow<V> {
  readonly values: V;
  /** Where the row starts, for the table's lineage columns. */
  readonly file: string;
  readonly line: number;
}

export interface Reject {
  /** Which row of the file, counting from 1. */
  readonly row: number;
  /** The table column that could not be filled. */
  readonly column: string;
  /** The source value, or null if there was none. */
  readonly value: string | null;
  readonly issue: Issue;
}

export interface Unmapped {
  readonly path: string;
  readonly count: number;
  /** The line of its first appearance. */
  readonly line: number;
}

export interface Staged<V> {
  readonly rows: readonly StagedRow<V>[];
  /** Every bad value, so one row can have several. None of its data is in `rows`. */
  readonly rejects: readonly Reject[];
  /** Source fields holding data that no column reads. */
  readonly unmapped: readonly Unmapped[];
  /** Columns whose path found nothing in any row, which often means a typo. */
  readonly unmatched: readonly string[];
  /** The rejects drawn against the file, ready to print or log. */
  readonly report: string;
}

/** Sorts an XML file into rows that fit the table and rejects that do not. */
export function stageXml<C extends Columns>(target: Table<C>, input: string, options: ReadOptions = {}): Staged<RowOf<Table<C>>> {
  return stage(target, "xml", input, options);
}

/** Sorts a JSON file into rows that fit the table and rejects that do not. */
export function stageJson<C extends Columns>(target: Table<C>, input: string, options: ReadOptions = {}): Staged<RowOf<Table<C>>> {
  return stage(target, "json", input, options);
}

function stage<C extends Columns>(target: Table<C>, format: "json" | "xml", input: string, options: ReadOptions): Staged<RowOf<Table<C>>> {
  const { report, root } = readDocument(format, input, options);
  // A damaged file cannot be trusted row by row, so nothing is staged from it.
  if (!root || report.issues.length > 0) throw new ParseError(report.source, report.issues);

  const used = new Set<Node>();
  const use = (node: Node): void => void used.add(node);
  const refuse = (message: string): never => {
    report.add("missing", message, format === "xml" ? root.span : { start: root.span.start, end: root.span.start + 1 });
    throw new ParseError(report.source, report.issues);
  };
  const path = parsePath(target.rows);
  const places = spread(root).flatMap((node) => follow({ node, parents: [] }, path, use));
  if (places.length === 0 && !reachesEmptyList(root, path)) refuse(`no rows found at ${quote(target.rows)}`);

  const rows: StagedRow<RowOf<Table<C>>>[] = [];
  const rejects: Reject[] = [];
  const columns = Object.entries(target.columns);
  const matched = new Set<string>();
  places.forEach((place, index) => {
    const values: [string, unknown][] = [];
    let fits = true;
    for (const [name, column] of columns) {
      const found = follow(place, column.steps, use);
      if (found.length > 0) matched.add(name);
      for (const { node } of found) use(node);
      const cell = readCell(place, column, found.map(({ node }) => node), target.dialect);
      if ("problem" in cell) {
        fits = false;
        const single = new Report(report.source);
        single.add(cell.problem.code, `${name}: ${cell.problem.message}`, cell.node.span, [index, name]);
        rejects.push({ row: index + 1, column: name, value: cell.text, issue: single.issues[0]! });
      } else values.push([name, cell.value]);
    }
    if (fits) {
      rows.push({
        values: Object.fromEntries(values) as RowOf<Table<C>>,
        file: report.source.name,
        line: report.source.locate(place.node.span.start).line,
      });
    }
  });
  if (places.length > 0 && matched.size === 0) refuse(`none of the columns were found in the rows at ${quote(target.rows)}`);
  return {
    rows,
    rejects,
    unmapped: findUnmapped(root, used, target, report),
    unmatched: places.length === 0 ? [] : columns.map(([name]) => name).filter((name) => !matched.has(name)),
    report: render(report.source, rejects.map((reject) => reject.issue)),
  };
}

type Cell =
  | { readonly value: unknown }
  | { readonly problem: { readonly code: IssueCode; readonly message: string }; readonly node: Node; readonly text: string | null };

function readCell(row: Place, column: Column<unknown>, found: readonly Node[], dialect: Dialect): Cell {
  const [first, second] = found;
  const { kind } = row.node;
  if (kind !== "object" && kind !== "element" && column.steps.length > 0) {
    return { problem: { code: "type", message: "expected this row to be an object" }, node: row.node, text: null };
  }
  if (!first) {
    // SAP leaves blank fields out of the file, so absent and blank are the same.
    if (!column.required || column.type.blank !== null) return { value: column.type.blank };
    return { problem: { code: "missing", message: `nothing found at ${quote(column.path)}` }, node: row.node, text: null };
  }
  if (second) {
    return { problem: { code: "repeated", message: `${found.length} values found at ${quote(column.path)}; choose one with [NAME=value]` }, node: second, text: null };
  }
  // Point at an element's text rather than its tag.
  const node = first.kind === "element" ? first.text : first;
  const raw = textOf(first);
  if (raw === undefined) return { problem: { code: "type", message: "expected a single value here" }, node: first, text: null };

  let text = trimEnd(raw ?? "");
  // A line break after the opening tag, and the indent that follows, is layout.
  if (first.kind === "element") text = text.replace(/^[ \t\r]*\n[ \t\r\n]*/, "");
  // Leading spaces are data in a text column, and only alignment elsewhere.
  if (column.type.family !== "text") text = text.replace(/^[ \t\r\n]+/, "");
  let value: unknown = column.type.blank;
  if (text !== "" && text !== column.noData) {
    const outcome = column.type.read(text, dialect);
    if ("code" in outcome) return { problem: outcome, node, text: raw };
    value = outcome.value;
  }
  if (value === null && column.required) return { problem: { code: "missing", message: "a value is required" }, node, text: raw };
  return { value };
}

/** Whether a path leads to an empty JSON list, so that no rows is a real answer. */
function reachesEmptyList(node: Node, steps: readonly Step[]): boolean {
  if (node.kind === "array") return node.items.length === 0 || node.items.some((item) => reachesEmptyList(item, steps));
  const [step, ...rest] = steps;
  const member = step && node.kind === "object" ? node.members.get(step.name) : undefined;
  return member !== undefined && reachesEmptyList(member.value, rest);
}

function findUnmapped(root: Node, used: ReadonlySet<Node>, target: Table, report: Report): Unmapped[] {
  const ignore = new Set(target.ignore);
  // Segments a column picks by qualifier are listed by qualifier here too.
  const qualifiers = new Map(Object.values(target.columns).flatMap(({ steps }) => steps.flatMap(({ name, where }) => (where ? [[name, where.name] as const] : []))));
  const found = new Map<string, { path: string; count: number; line: number }>();
  const visit = (node: Node, path: string): void => {
    if (node.kind === "array") {
      for (const item of node.items) visit(item, path);
    } else if (node.kind === "object") {
      for (const [name, member] of node.members) enter(member.value, path, name);
    } else {
      if (node.kind === "element") {
        for (const [name, attribute] of node.attributes) enter(attribute.value, path, `@${name}`);
        for (const child of node.children) enter(child, path, child.name);
      }
      const text = node.kind === "element" ? node.text.value : textOf(node);
      if (used.has(node) || !text || trimEnd(text) === "") return;
      const seen = found.get(path);
      if (seen) seen.count++;
      else found.set(path, { path: path || ".", count: 1, line: report.source.locate(node.span.start).line });
    }
  };
  const enter = (node: Node, path: string, name: string): void => {
    if (ignore.has(name)) return;
    const qualifier = qualifiers.get(name);
    for (const item of spread(node)) {
      const [value] = qualifier === undefined ? [] : childrenOf(item, qualifier);
      const label = value ? `${name}[${qualifier}=${shorten(trimEnd(textOf(value) ?? ""))}]` : name;
      visit(item, path ? `${path}/${label}` : label);
    }
  };
  visit(root, "");
  return [...found.values()];
}

// ----------------------------------------------------------------- output

export interface Statement {
  readonly text: string;
  readonly values: readonly unknown[];
}

/** Columns the file does not hold, such as a batch id: a value, or a function of the row. */
export type Extra = Readonly<Record<string, string | number | boolean | Date | null | ((row: StagedRow<unknown>) => unknown)>>;

/**
 * Writes parameterized INSERT statements. Data only ever appears in `values`.
 * Rows are split to stay within each database's limits, so run all of the
 * statements in one transaction.
 */
export function toInsert<C extends Columns>(target: Table<C>, rows: readonly StagedRow<RowOf<Table<C>>>[], extra: Extra = {}): Statement[] {
  const own = Object.keys(target.columns);
  const added = Object.entries(extra);
  for (const [name] of added) if (own.includes(name)) throw new TypeError(`${name} is already a column of ${target.name}`);
  const names = [...own, ...added.map(([name]) => name)];
  const [parameters, most, mark] = target.dialect === "postgres" ? [65_535, Infinity, "$"] : [2_000, 1_000, "@p"];
  const size = Math.min(Math.floor(parameters / names.length), most);
  if (size === 0) throw new TypeError("this table has too many columns for one statement");
  const head = `INSERT INTO ${identifier(target.name, target.dialect)} (${names.map((name) => bracket(name, target.dialect)).join(", ")}) VALUES`;

  const statements: Statement[] = [];
  for (let at = 0; at < rows.length; at += size) {
    const values: unknown[] = [];
    const lines = rows.slice(at, at + size).map((row) => {
      const cells: Readonly<Record<string, unknown>> = row.values;
      const lost = own.find((name) => !Object.hasOwn(cells, name));
      if (lost !== undefined) throw new TypeError(`a row has no ${lost}; was it staged for a different table?`);
      const data = [...own.map((name) => cells[name]), ...added.map(([, value]) => (typeof value === "function" ? value(row) : value))];
      return `(${data.map((value) => `${mark}${values.push(value)}`).join(", ")})`;
    });
    statements.push({ text: `${head}\n${lines.join(",\n")}`, values });
  }
  return statements;
}

/** Quotes a table name, which may include its schema: `staging.order_item`. */
function identifier(name: string, dialect: Dialect): string {
  return name.split(".").map((part) => bracket(part, dialect)).join(".");
}

function bracket(name: string, dialect: Dialect): string {
  if (name === "" || name.includes("\0")) throw new TypeError("a table or column name cannot be empty");
  return dialect === "postgres" ? `"${name.replaceAll('"', '""')}"` : `[${name.replaceAll("]", "]]")}]`;
}

// -------------------------------------------------------------- alignment

const TEXT = new Set(["character varying", "varchar", "nvarchar", "character", "char", "nchar", "text", "ntext"]);
/** The most digits each integer type is certain to hold. */
const INTEGER_DIGITS: Readonly<Record<string, number>> = { smallint: 4, integer: 9, int: 9, bigint: 18 };

/**
 * Compares the description with the real table, before any file arrives. Pass
 * the table's rows from `INFORMATION_SCHEMA.COLUMNS`, and the names of any
 * columns filled some other way. Returns one sentence per problem.
 */
export function compareTable(target: Table, actual: readonly object[], filledElsewhere: readonly string[] = []): string[] {
  const problems: string[] = [];
  // SQL Server ignores case in names unless a database is set up otherwise.
  const same = (name: string): string => (target.dialect === "sqlserver" ? name.toLowerCase() : name);
  const real = new Map(actual.map((row) => {
    // SQL Server returns these names in capitals and Postgres does not.
    const info: Record<string, unknown> = Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]));
    return [same(String(info["column_name"])), info] as const;
  }));
  for (const [name, { type, required }] of Object.entries(target.columns)) {
    const info = real.get(same(name));
    if (!info) {
      problems.push(`${name}: the table has no such column`);
      continue;
    }
    const actualType = String(info["data_type"]).toLowerCase();
    if (info["is_generated"] === "ALWAYS" || info["identity_generation"] === "ALWAYS") {
      problems.push(`${name}: the database fills this column itself and refuses a value`);
      continue;
    }
    const mismatch = compareType(type, actualType, info, target.dialect);
    if (mismatch) problems.push(`${name}: ${mismatch}`);
    if (!required && type.blank === null && info["is_nullable"] === "NO") problems.push(`${name}: the table refuses NULL, but this column is not marked required`);
  }
  const filled = new Set([...Object.keys(target.columns), ...filledElsewhere].map(same));
  for (const [name, info] of real) {
    if (filled.has(name)) continue;
    const automatic = info["column_default"] != null || info["is_identity"] === "YES" || info["is_generated"] === "ALWAYS" ||
      (target.dialect === "sqlserver" && info["data_type"] === "timestamp"); // SQL Server's row version
    if (info["is_nullable"] === "NO" && !automatic) problems.push(`${name}: the table requires a value, but nothing fills it`);
  }
  return problems;
}

function compareType(type: ColumnType<unknown>, actual: string, info: Readonly<Record<string, unknown>>, dialect: Dialect): string | undefined {
  if (TEXT.has(actual)) {
    const limit = info["character_maximum_length"];
    // null is unlimited in Postgres, and -1 is varchar(max) in SQL Server.
    if (limit != null && Number(limit) >= 0 && Number(limit) < type.width) return `${type.sql} does not fit the table's ${actual}(${String(limit)})`;
    if (type.sql.startsWith("nvarchar") && !actual.startsWith("n")) return `the table's ${actual} cannot hold every character that ${type.sql} allows`;
    return undefined;
  }
  const mismatch = `${type.sql} does not match the table's ${actual}`;
  switch (type.family) {
    case "text": return mismatch;
    case "date": return ["date", "datetime2", "timestamp without time zone"].includes(actual) ? undefined : mismatch;
    case "time": return ["time", "time without time zone"].includes(actual) ? undefined : mismatch;
    case "flag": return actual === (dialect === "postgres" ? "boolean" : "bit") ? undefined : mismatch;
    case "integer": case "decimal": break;
  }
  if (type.family === "integer" && (actual === "int" || actual === "integer")) return undefined;
  const { precision, scale } = type.digits ?? { precision: 10, scale: 0 };
  const digits = INTEGER_DIGITS[actual];
  if (digits !== undefined) return scale === 0 && precision <= digits ? undefined : `${type.sql} does not fit the table's ${actual}`;
  if (actual !== "numeric" && actual !== "decimal") return mismatch;
  if (info["numeric_precision"] == null) return undefined; // Postgres numeric with no limit
  const room = { precision: Number(info["numeric_precision"]), scale: Number(info["numeric_scale"]) };
  const fits = room.scale >= scale && room.precision - room.scale >= precision - scale;
  return fits ? undefined : `${type.sql} does not fit the table's ${actual}(${room.precision},${room.scale})`;
}

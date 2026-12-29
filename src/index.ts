import { readJson } from "./json.ts";
import { INVALID, type Context, type Schema } from "./schema.ts";
import { printable, Source, type Issue } from "./source.ts";
import { Report, Stop, type Node } from "./tree.ts";
import { readXml } from "./xml.ts";

export { array, attr, bigint, boolean, integer, map, nullable, number, object, oneOf, optional, string, text } from "./schema.ts";
export type { ArrayOptions, Infer, OptionalSchema, Schema } from "./schema.ts";
export type { Issue, IssueCode } from "./source.ts";

export interface ParseOptions {
  /** A file name to show in error messages. */
  readonly file?: string;
  /** What to do with data the schema does not mention. Default `"error"`. */
  readonly unknown?: "error" | "ignore";
  /** How deeply the input may nest, from 1 to 1000. Default 100. */
  readonly maxDepth?: number;
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ParseError };

const SHOWN = 20;

/** Every problem found in one input. `message` is ready to print. */
export class ParseError extends Error {
  readonly issues: readonly Issue[];

  constructor(source: Source, issues: readonly Issue[]) {
    const shown = issues.slice(0, SHOWN).map((issue) => {
      const where = `${printable(source.name)}:${issue.line}:${issue.column}`;
      return `${where} ${printable(issue.message)}\n${source.frame(issue)}`;
    });
    if (issues.length > SHOWN) shown.push(`…and ${issues.length - SHOWN} more`);
    super(shown.join("\n\n"));
    this.name = "ParseError";
    this.issues = issues;
  }
}

/** Parses JSON, returning either the typed value or every problem found. */
export function safeParseJson<T>(schema: Schema<T>, input: string, options: ParseOptions = {}): Result<T> {
  return run(schema, input, options, "json", readJson);
}

/** Parses XML, returning either the typed value or every problem found. */
export function safeParseXml<T>(schema: Schema<T>, input: string, options: ParseOptions = {}): Result<T> {
  return run(schema, input, options, "xml", readXml);
}

/** Parses JSON and returns the typed value, or throws a `ParseError`. */
export function parseJson<T>(schema: Schema<T>, input: string, options?: ParseOptions): T {
  return unwrap(safeParseJson(schema, input, options));
}

/** Parses XML and returns the typed value, or throws a `ParseError`. */
export function parseXml<T>(schema: Schema<T>, input: string, options?: ParseOptions): T {
  return unwrap(safeParseXml(schema, input, options));
}

function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  throw result.error;
}

function run<T>(schema: Schema<T>, input: string, options: ParseOptions, format: string, read: (report: Report, maxDepth: number) => Node): Result<T> {
  if (typeof input !== "string") throw new TypeError("the input must be a string; decode bytes first");
  const { file = `input.${format}`, unknown = "error", maxDepth = 100 } = options;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 1000) {
    throw new RangeError("maxDepth must be a whole number from 1 to 1000");
  }
  const source = new Source(input, file);
  const report = new Report(source);
  const context: Context = { report, strict: unknown === "error" };
  try {
    const value = schema.decode(read(report, maxDepth), [], context);
    if (value !== INVALID && report.issues.length === 0) return { ok: true, value };
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
  }
  const issues = report.issues.sort((a, b) => a.start - b.start);
  return { ok: false, error: new ParseError(source, issues) };
}

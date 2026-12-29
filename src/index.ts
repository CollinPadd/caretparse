import { type Format, ParseError, readDocument, type ReadOptions } from "./document.ts";
import { INVALID, type Schema } from "./schema.ts";

export { ParseError } from "./document.ts";
export { array, attr, bigint, boolean, integer, map, nullable, number, object, oneOf, optional, string, text } from "./schema.ts";
export type { ArrayOptions, Infer, OptionalSchema, Schema } from "./schema.ts";
export type { Issue, IssueCode } from "./source.ts";

export interface ParseOptions extends ReadOptions {
  /** What to do with data the schema does not mention. Default `"error"`. */
  readonly unknown?: "error" | "ignore";
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ParseError };

/** Parses JSON, returning either the typed value or every problem found. */
export function safeParseJson<T>(schema: Schema<T>, input: string, options: ParseOptions = {}): Result<T> {
  return run(schema, "json", input, options);
}

/** Parses XML, returning either the typed value or every problem found. */
export function safeParseXml<T>(schema: Schema<T>, input: string, options: ParseOptions = {}): Result<T> {
  return run(schema, "xml", input, options);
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

function run<T>(schema: Schema<T>, format: Format, input: string, options: ParseOptions): Result<T> {
  const { unknown = "error" } = options;
  if (unknown !== "error" && unknown !== "ignore") throw new TypeError('unknown must be "error" or "ignore"');
  if (format === "xml" && schema.place !== "element") {
    throw new TypeError("the top of an XML document is one element, so it cannot be attr(), text(), or an array() without an { element } name");
  }
  const { report, root } = readDocument(format, input, options);
  if (root) {
    const value = schema.decode(root, [], { report, strict: unknown === "error" });
    if (value !== INVALID && report.issues.length === 0) return { ok: true, value };
  }
  const issues = report.issues.sort((a, b) => a.start - b.start);
  return { ok: false, error: new ParseError(report.source, issues) };
}

import assert from "node:assert/strict";
import { type ParseOptions, type Result, safeParseJson, safeParseXml, type Schema } from "../src/index.ts";

function show(result: Result<unknown>): string[] {
  if (result.ok) assert.fail(`expected errors, got ${String(result.value)}`);
  return result.error.issues.map((issue) => `${issue.line}:${issue.column} ${issue.code}: ${issue.message}`);
}

/** The issues found, one line each. Fails if the input was accepted. */
export const jsonIssues = (schema: Schema<unknown>, input: string, options?: ParseOptions): string[] =>
  show(safeParseJson(schema, input, options));

export const xmlIssues = (schema: Schema<unknown>, input: string, options?: ParseOptions): string[] =>
  show(safeParseXml(schema, input, options));

/** Asserts exactly one issue whose line matches. */
export function one(issues: string[], pattern: RegExp): void {
  assert.equal(issues.length, 1, issues.join("\n"));
  assert.match(issues[0]!, pattern);
}

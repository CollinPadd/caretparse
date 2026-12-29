import { readJson } from "./json.ts";
import { type Issue, printable, SHOWN, Source } from "./source.ts";
import { type Node, Report, Stop } from "./tree.ts";
import { readXml } from "./xml.ts";

export interface ReadOptions {
  /** A file name to show in error messages. */
  readonly file?: string;
  /** How deeply the input may nest, from 1 to 1000. Default 100. */
  readonly maxDepth?: number;
}

export type Format = "json" | "xml";

/** Every problem found in one input. `message` is ready to print. */
export class ParseError extends Error {
  readonly issues: readonly Issue[];

  constructor(source: Source, issues: readonly Issue[]) {
    super(render(source, issues));
    this.name = "ParseError";
    this.issues = issues;
  }
}

/** Draws each issue under its source line, stopping after the first few. */
export function render(source: Source, issues: readonly Issue[]): string {
  const shown = issues.slice(0, SHOWN).map((issue) => {
    const where = `${printable(source.name)}:${issue.line}:${issue.column}`;
    return `${where} ${printable(issue.message)}\n${source.frame(issue)}`;
  });
  if (issues.length > SHOWN) shown.push(`…and ${issues.length - SHOWN} more`);
  return shown.join("\n\n");
}

/** Reads a document. `root` is undefined when its syntax is broken. */
export function readDocument(format: Format, input: string, options: ReadOptions): { report: Report; root: Node | undefined } {
  if (typeof input !== "string") throw new TypeError("the input must be a string; decode bytes first");
  const { file = `input.${format}`, maxDepth = 100 } = options;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 1000) {
    throw new RangeError("maxDepth must be a whole number from 1 to 1000");
  }
  const report = new Report(new Source(input, file));
  try {
    return { report, root: (format === "xml" ? readXml : readJson)(report, maxDepth) };
  } catch (error) {
    if (error instanceof Stop) return { report, root: undefined };
    throw error;
  }
}

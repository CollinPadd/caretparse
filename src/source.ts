/** Half-open range of UTF-16 offsets into the source text. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

export type IssueCode =
  | "syntax"
  | "duplicate"
  | "missing"
  | "unknown"
  | "type"
  | "range"
  | "value"
  | "repeated";

export interface Issue {
  readonly code: IssueCode;
  readonly message: string;
  /** Where the value sits in the data, such as `["items", 1, "price"]`. */
  readonly path: readonly (string | number)[];
  /** One-based. */
  readonly line: number;
  /** One-based, counted in UTF-16 units as VS Code and TypeScript do. */
  readonly column: number;
  /** Zero-based offsets into the text that was parsed. */
  readonly start: number;
  readonly end: number;
}

const BOM = 0xfeff;
const FRAME_WIDTH = 100;
/** How many issues an error message draws. */
export const SHOWN = 20;

/** The text being parsed, with offset-to-line lookup and error drawing. */
export class Source {
  readonly text: string;
  readonly name: string;
  /** Offset of the first real character: 1 when the text opens with a BOM. */
  readonly origin: number;
  private lineStarts: number[] | undefined;

  constructor(text: string, name: string) {
    this.text = text;
    this.name = name;
    this.origin = text.charCodeAt(0) === BOM ? 1 : 0;
  }

  locate(offset: number): { line: number; column: number } {
    const starts = this.starts();
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: Math.max(offset - starts[low]!, 0) + 1 };
  }

  /** The source line with a caret under the span, cropped when it is long. */
  frame(issue: Issue): string {
    const lineStart = this.starts()[issue.line - 1]!;
    let lineEnd = lineStart;
    while (lineEnd < this.text.length && !isNewline(this.text.charCodeAt(lineEnd))) lineEnd++;

    const from = Math.min(Math.max(issue.start, lineStart), lineEnd);
    const to = Math.min(Math.max(issue.end, from), lineEnd);

    let left = lineStart;
    let right = lineEnd;
    if (right - left > FRAME_WIDTH) {
      left = Math.max(lineStart, from - FRAME_WIDTH / 2);
      right = Math.min(lineEnd, left + FRAME_WIDTH);
      if (splitsPair(this.text, left)) left--;
      if (splitsPair(this.text, right)) right++;
    }
    const before = (left > lineStart ? "…" : "") + printable(this.text.slice(left, from));
    const marked = printable(this.text.slice(from, Math.min(to, right)));
    const after = printable(this.text.slice(Math.min(to, right), right)) + (right < lineEnd ? "…" : "");

    const number = String(issue.line);
    const gutter = " ".repeat(number.length);
    const carets = "^".repeat(Math.max(displayWidth(marked), 1));
    return `${number} | ${before}${marked}${after}\n${gutter} | ${" ".repeat(displayWidth(before))}${carets}`;
  }

  private starts(): number[] {
    if (this.lineStarts) return this.lineStarts;
    const starts = [this.origin];
    for (let i = this.origin; i < this.text.length; i++) {
      const code = this.text.charCodeAt(i);
      if (code === 13 && this.text.charCodeAt(i + 1) === 10) continue;
      if (isNewline(code)) starts.push(i + 1);
    }
    return (this.lineStarts = starts);
  }
}

function isNewline(code: number): boolean {
  return code === 10 || code === 13;
}

function splitsPair(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Makes untrusted text safe to print: tabs become spaces, and control or
 * invisible characters (terminal escapes, bidirectional overrides) become dots.
 */
export function printable(text: string): string {
  return text.replace(/\t/g, "  ").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "·");
}

const GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });
const HALF_WIDTH = /[\uff61-\uffdc]/;
const WIDE =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Bopomofo}\p{Emoji_Presentation}\ufe0f\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]/u;

/** Terminal columns used: wide scripts and emoji take two for each visible character. */
function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of GRAPHEMES.segment(text)) width += WIDE.test(segment) && !HALF_WIDTH.test(segment) ? 2 : 1;
  return width;
}

/** Shortens a piece of the input for use in a message. */
export function shorten(text: string): string {
  return text.length > 40 ? text.slice(0, splitsPair(text, 39) ? 38 : 39) + "…" : text;
}

export function quote(text: string): string {
  return `"${printable(shorten(text))}"`;
}

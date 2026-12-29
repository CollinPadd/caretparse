import { quote } from "./source.ts";
import type { JsonMember, JsonNode, Report } from "./tree.ts";

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const WORD = /[A-Za-z0-9_$+.-]+/y;
const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t",
};

/** Parses strict JSON (RFC 8259) into a tree that keeps source positions. */
export function readJson(report: Report, maxDepth: number): JsonNode {
  const text = report.source.text;
  let at = report.source.origin;

  function space(): void {
    for (;;) {
      const code = text.charCodeAt(at);
      if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return;
      at++;
    }
  }

  /** Fails at the current position, describing what is there instead. */
  function expected(what: string): never {
    if (at >= text.length) report.fatal(`expected ${what}, but the text ends here`, at, at);
    if (text.startsWith("//", at) || text.startsWith("/*", at)) {
      report.fatal("comments are not allowed in JSON", at, at + 2);
    }
    if (text[at] === "'") report.fatal("JSON strings and keys need double quotes", at);
    WORD.lastIndex = at;
    const found = WORD.exec(text)?.[0] ?? String.fromCodePoint(text.codePointAt(at)!);
    report.fatal(`expected ${what}, found ${quote(found)}`, at, at + found.length);
  }

  function string(): string {
    const open = at++;
    let out = "";
    let plain = at;
    for (;;) {
      if (at >= text.length) report.fatal("this string is never closed", open);
      const code = text.charCodeAt(at);
      if (code === 34) {
        out += text.slice(plain, at++);
        return out;
      }
      if (code < 32) {
        const newline = code === 10 || code === 13;
        report.fatal(newline ? "this string is not closed before the line ends" : "control characters in a string must be escaped", newline ? open : at);
      }
      if (code !== 92) {
        at++;
        continue;
      }
      out += text.slice(plain, at);
      const escape = text[at + 1];
      if (escape === "u") {
        const hex = text.slice(at + 2, at + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) report.fatal("\\u needs four hexadecimal digits", at, at + 2);
        out += String.fromCharCode(parseInt(hex, 16));
        at += 6;
      } else {
        const char = escape === undefined ? undefined : ESCAPES[escape];
        if (char === undefined) report.fatal("this is not a valid escape in a JSON string", at, at + 2);
        out += char;
        at += 2;
      }
      plain = at;
    }
  }

  function number(): JsonNode {
    const start = at;
    NUMBER.lastIndex = at;
    const raw = NUMBER.exec(text)?.[0] ?? "";
    WORD.lastIndex = at;
    const whole = WORD.exec(text)![0];
    if (raw !== whole) {
      const hint = /^-?0[0-9]+$/.test(whole) ? "; numbers cannot start with 0" : "";
      report.fatal(`${quote(whole)} is not a valid JSON number${hint}`, start, start + whole.length);
    }
    at += raw.length;
    return { kind: "number", raw, span: { start, end: at } };
  }

  function object(depth: number): JsonNode {
    const start = at++;
    const members = new Map<string, JsonMember>();
    space();
    if (text[at] === "}") return { kind: "object", members, span: { start, end: ++at } };
    for (;;) {
      if (text[at] !== '"') expected("a double-quoted key");
      const keyStart = at;
      const key = string();
      const keySpan = { start: keyStart, end: at };
      space();
      if (text[at] !== ":") expected('":" after the key');
      at++;
      const member = { keySpan, value: value(depth) };
      const first = members.get(key);
      if (first) {
        const { line, column } = report.source.locate(first.keySpan.start);
        report.add("duplicate", `duplicate key ${quote(key)}, first used at ${line}:${column}`, keySpan);
      } else {
        members.set(key, member);
      }
      if (text[at] === "}") return { kind: "object", members, span: { start, end: ++at } };
      comma("}");
    }
  }

  function array(depth: number): JsonNode {
    const start = at++;
    const items: JsonNode[] = [];
    space();
    if (text[at] === "]") return { kind: "array", items, span: { start, end: ++at } };
    for (;;) {
      items.push(value(depth));
      if (text[at] === "]") return { kind: "array", items, span: { start, end: ++at } };
      comma("]");
    }
  }

  function comma(close: string): void {
    if (text[at] !== ",") expected(`"," or "${close}"`);
    const start = at++;
    space();
    if (text[at] === close) report.fatal("trailing commas are not allowed in JSON", start);
  }

  function value(depth: number): JsonNode {
    space();
    const char = text[at];
    let node: JsonNode;
    if (char === "{" || char === "[") {
      if (depth >= maxDepth) report.fatal(`nested more than ${maxDepth} levels deep`, at);
      node = char === "{" ? object(depth + 1) : array(depth + 1);
    } else if (char === '"') {
      const start = at;
      node = { kind: "string", value: string(), span: { start, end: at } };
    } else if (char !== undefined && /[-0-9]/.test(char)) {
      node = number();
    } else {
      WORD.lastIndex = at;
      const word = WORD.exec(text)?.[0];
      const span = { start: at, end: at + (word?.length ?? 0) };
      if (word === "true" || word === "false") node = { kind: "boolean", value: word === "true", span };
      else if (word === "null") node = { kind: "null", span };
      else expected("a value");
      at = span.end;
    }
    space();
    return node;
  }

  const root = value(0);
  if (at < text.length) expected("nothing after the first value");
  return root;
}

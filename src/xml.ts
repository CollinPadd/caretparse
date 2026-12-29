import { quote, shorten } from "./source.ts";
import type { Report, XmlAttribute, XmlElement, XmlText } from "./tree.ts";

// Names and characters as XML 1.0 (fifth edition) defines them.
const NAME_START =
  ":A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}\\u{200C}-\\u{200D}" +
  "\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}";
const NAME = new RegExp(`[${NAME_START}][${NAME_START}\\-.0-9\\u{B7}\\u{300}-\\u{36F}\\u{203F}-\\u{2040}]*`, "uy");
const ILLEGAL = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;
const DECLARATION =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[A-Za-z][\w.-]*"|'[A-Za-z][\w.-]*'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/y;
const REFERENCE = /&(?:#([0-9]+)|#x([0-9a-fA-F]+)|([^\s&;<#][^\s&;<]*));/y;
const ENTITIES: ReadonlyMap<string, string> = new Map([
  ["lt", "<"], ["gt", ">"], ["amp", "&"], ["quot", '"'], ["apos", "'"],
]);

/**
 * Parses an XML 1.0 document into elements that keep source positions.
 * A document type declaration is refused outright, so there are no custom
 * entities to expand and no external files to fetch.
 */
export function readXml(report: Report, maxDepth: number): XmlElement {
  const text = report.source.text;
  let at = report.source.origin;

  const illegal = ILLEGAL.exec(text.slice(at));
  if (illegal) report.fatal("this character is not allowed in XML", at + illegal.index, at + illegal.index + illegal[0].length);

  function space(): boolean {
    const start = at;
    while (isSpace(text.charCodeAt(at))) at++;
    return at > start;
  }

  function name(what: string): string {
    NAME.lastIndex = at;
    const found = NAME.exec(text)?.[0];
    if (found === undefined) {
      if (at >= text.length) report.fatal(`expected ${what}, but the text ends here`, at, at);
      report.fatal(`expected ${what}`, at);
    }
    at += found.length;
    return found;
  }

  /** Moves past `close`, or fails at the construct that was left open. */
  function until(close: string, open: number, what: string): string {
    const end = text.indexOf(close, at);
    if (end < 0) report.fatal(`this ${what} is never closed`, open, at);
    const body = text.slice(at, end);
    at = end + close.length;
    return body;
  }

  function comment(): void {
    const open = at;
    at += 4;
    const body = until("-->", open, "comment");
    const dashes = body.indexOf("--");
    if (dashes >= 0) report.fatal('"--" is not allowed inside a comment', open + 4 + dashes, open + 6 + dashes);
    if (body.endsWith("-")) report.fatal('a comment cannot end with "--->"', at - 4, at);
  }

  function instruction(): void {
    const open = at;
    at += 2;
    const target = name("a processing instruction name");
    if (target.toLowerCase() === "xml") {
      report.fatal("the XML declaration is malformed or is not at the very start", open, at);
    }
    if (!text.startsWith("?>", at) && !space()) report.fatal("expected a space after the instruction name", at);
    until("?>", open, "processing instruction");
  }

  /** Expands references in `text[start, end)` and normalizes line endings. */
  function decode(start: number, end: number, attribute: boolean): string {
    const raw = text.slice(start, end);
    const clean = (part: string): string => {
      const lines = part.includes("\r") ? part.replace(/\r\n?/g, "\n") : part;
      return attribute ? lines.replace(/[\t\n]/g, " ") : lines;
    };
    if (!raw.includes("&")) return clean(raw);
    let out = "";
    let from = 0;
    for (let amp = raw.indexOf("&"); amp >= 0; amp = raw.indexOf("&", from)) {
      out += clean(raw.slice(from, amp));
      REFERENCE.lastIndex = amp;
      const match = REFERENCE.exec(raw);
      if (!match) report.fatal('"&" must be written as "&amp;"', start + amp);
      const [whole, decimal, hex, entity] = match;
      const span = [start + amp, start + amp + whole.length] as const;
      if (entity !== undefined) {
        const char = ENTITIES.get(entity);
        if (char === undefined) report.fatal(`unknown entity ${quote(whole)}; only lt, gt, amp, quot and apos are built in`, ...span);
        out += char;
      } else {
        const code = decimal !== undefined ? parseInt(decimal, 10) : parseInt(hex!, 16);
        if (code > 0x10ffff || ILLEGAL.test(String.fromCodePoint(code))) {
          report.fatal(`${quote(whole)} is not a character XML allows`, ...span);
        }
        out += String.fromCodePoint(code);
      }
      from = amp + whole.length;
    }
    return out + clean(raw.slice(from));
  }

  function attributes(): Map<string, XmlAttribute> {
    const found = new Map<string, XmlAttribute>();
    for (;;) {
      const spaced = space();
      if (at >= text.length || text[at] === ">" || text[at] === "/") return found;
      if (!spaced) report.fatal("expected a space, \">\" or \"/>\"", at);
      const nameStart = at;
      const key = name("an attribute name");
      const nameSpan = { start: nameStart, end: at };
      space();
      if (text[at] !== "=") report.fatal(`attribute ${quote(key)} needs a value, such as name="..."`, nameStart, nameSpan.end);
      at++;
      space();
      const mark = text[at];
      if (mark !== '"' && mark !== "'") report.fatal("attribute values need quotes", at);
      const open = at++;
      const raw = until(mark, open, "attribute value");
      const less = raw.indexOf("<");
      if (less >= 0) report.fatal('"<" in an attribute must be written as "&lt;"', open + 1 + less);
      const span = { start: open + 1, end: at - 1 };
      const value: XmlText = { kind: "text", value: decode(span.start, span.end, true), span };
      const first = found.get(key);
      if (first) {
        const { line, column } = report.source.locate(first.nameSpan.start);
        report.add("duplicate", `duplicate attribute ${quote(key)}, first used at ${line}:${column}`, nameSpan);
      } else {
        found.set(key, { nameSpan, value });
      }
    }
  }

  function element(depth: number): XmlElement {
    const open = at++;
    const tag = name("an element name");
    const span = { start: open + 1, end: at };
    if (depth > maxDepth) report.fatal(`nested more than ${maxDepth} levels deep`, span.start, span.end);
    const attrs = attributes();
    const children: XmlElement[] = [];
    if (text[at] === "/") {
      if (text[++at] !== ">") report.fatal('expected ">" after "/"', at);
      at++;
      return { kind: "element", name: tag, span, attributes: attrs, children, text: { kind: "text", value: "", span } };
    }
    if (text[at] !== ">") report.fatal(`the <${shorten(tag)}> tag is never closed`, open, span.end);
    at++;

    const parts: string[] = [];
    let first = -1;
    let last = -1;
    /** Widens the element's text span to cover the non-blank part of a run. */
    const cover = (start: number, end: number): void => {
      while (start < end && isSpace(text.charCodeAt(start))) start++;
      while (end > start && isSpace(text.charCodeAt(end - 1))) end--;
      if (start === end) return;
      if (first < 0) first = start;
      last = end;
    };

    for (;;) {
      const next = text.indexOf("<", at);
      if (next < 0) report.fatal(`<${shorten(tag)}> is never closed`, open, span.end);
      if (next > at) {
        const bad = text.slice(at, next).indexOf("]]>");
        if (bad >= 0) report.fatal('"]]>" is not allowed in text; write "]]&gt;"', at + bad, at + bad + 3);
        parts.push(decode(at, next, false));
        cover(at, next);
        at = next;
      }
      if (text[at + 1] === "/") {
        const close = at;
        at += 2;
        const closing = name("the name of the element being closed");
        if (closing !== tag) {
          const { line, column } = report.source.locate(open);
          report.fatal(`</${shorten(closing)}> does not match <${shorten(tag)}>, opened at ${line}:${column}`, close, at);
        }
        space();
        if (text[at] !== ">") report.fatal(`expected ">" to finish </${shorten(tag)}`, at);
        at++;
        const textSpan = first < 0 ? span : { start: first, end: last };
        return { kind: "element", name: tag, span, attributes: attrs, children, text: { kind: "text", value: parts.join(""), span: textSpan } };
      }
      if (text.startsWith("<!--", at)) comment();
      else if (text.startsWith("<![CDATA[", at)) {
        const start = at;
        at += 9;
        parts.push(until("]]>", start, "CDATA section").replace(/\r\n?/g, "\n"));
        cover(start + 9, at - 3);
      } else if (text[at + 1] === "?") instruction();
      else children.push(element(depth + 1));
    }
  }

  /** Comments, instructions and spaces allowed before and after the root. */
  function misc(): void {
    for (;;) {
      space();
      if (text.startsWith("<!--", at)) comment();
      else if (text.startsWith("<?", at)) instruction();
      else return;
    }
  }

  DECLARATION.lastIndex = at;
  at += DECLARATION.exec(text)?.[0].length ?? 0;
  misc();
  if (text.startsWith("<!DOCTYPE", at)) {
    report.fatal("DOCTYPE is not supported: it can define entities that expand without limit or read files", at, at + 9);
  }
  if (at >= text.length) report.fatal("expected an element, but the text ends here", at, at);
  if (text[at] !== "<") report.fatal("expected an element", at);
  const root = element(1);
  misc();
  if (at < text.length) report.fatal("only one root element is allowed", at);
  return root;
}

export function isSpace(code: number): boolean {
  return code === 32 || code === 10 || code === 13 || code === 9;
}

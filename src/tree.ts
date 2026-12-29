import type { Issue, IssueCode, Source, Span } from "./source.ts";

/** What the parsers produce. Every node remembers where it came from. */
export type Node = JsonNode | XmlNode;

export type JsonNode =
  | { readonly kind: "string"; readonly value: string; readonly span: Span }
  /** Numbers keep their source text; only the schema decides how to read them. */
  | { readonly kind: "number"; readonly raw: string; readonly span: Span }
  | { readonly kind: "boolean"; readonly value: boolean; readonly span: Span }
  | { readonly kind: "null"; readonly span: Span }
  | { readonly kind: "array"; readonly items: readonly JsonNode[]; readonly span: Span }
  | { readonly kind: "object"; readonly members: ReadonlyMap<string, JsonMember>; readonly span: Span };

export interface JsonMember {
  readonly keySpan: Span;
  readonly value: JsonNode;
}

export type XmlNode = XmlText | XmlElement | XmlElements;

/** An attribute value or the text of an element. XML does not say its type. */
export interface XmlText {
  readonly kind: "text";
  readonly value: string;
  readonly span: Span;
}

export interface XmlElement {
  readonly kind: "element";
  readonly name: string;
  /** The name in the opening tag. */
  readonly span: Span;
  readonly attributes: ReadonlyMap<string, XmlAttribute>;
  readonly children: readonly XmlElement[];
  readonly text: XmlText;
}

export interface XmlAttribute {
  readonly nameSpan: Span;
  readonly value: XmlText;
}

/** Sibling elements sharing a name, gathered for an `array()` field. */
export interface XmlElements {
  readonly kind: "elements";
  readonly items: readonly XmlElement[];
  readonly span: Span;
}

export type Path = readonly (string | number)[];

/** Collects every problem found in one parse. */
export class Report {
  readonly source: Source;
  readonly issues: Issue[] = [];

  constructor(source: Source) {
    this.source = source;
  }

  add(code: IssueCode, message: string, span: Span, path: Path = []): void {
    const start = Math.min(span.start, this.source.text.length);
    const end = Math.min(span.end, this.source.text.length);
    this.issues.push({ code, message, path, ...this.source.locate(start), start, end });
  }

  /** Records a problem the parser cannot continue past. */
  fatal(message: string, start: number, end = start + 1): never {
    this.add("syntax", message, { start, end });
    throw new Stop();
  }
}

/** Unwinds the parser after a fatal syntax error, which is already recorded. */
export class Stop extends Error {}

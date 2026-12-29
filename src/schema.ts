import { quote, shorten, SHOWN, type Span } from "./source.ts";
import type { JsonNode, Node, Path, Report, XmlElement } from "./tree.ts";

/** Returned by a decoder that has already reported why it failed. */
export const INVALID: unique symbol = Symbol("invalid");
type Invalid = typeof INVALID;

export interface Context {
  readonly report: Report;
  /** Whether data the schema does not mention is an error. */
  readonly strict: boolean;
}

/** Where a field lives in XML. JSON has only one place, so it ignores this. */
type Place = "element" | "attribute" | "text" | "repeated";

interface AnySchema<out T> {
  /** @internal */
  readonly place: Place;
  /** @internal */
  readonly scalar: boolean;
  readonly optional: boolean;
  /** @internal */
  decode(node: Node, path: Path, context: Context): T | Invalid;
}

/** Describes a value. Build one with the functions in this module. */
export interface Schema<out T> extends AnySchema<T> {
  readonly optional: false;
}

/** A field that may be left out. Only `object()` accepts one. */
export interface OptionalSchema<out T> extends AnySchema<T> {
  readonly optional: true;
}

/** The TypeScript type of the values a schema produces. */
export type Infer<S> = S extends AnySchema<infer T> ? T : never;

export type Shape = Readonly<Record<string, AnySchema<unknown>>>;

type OptionalKeys<S extends Shape> = { [K in keyof S]: S[K] extends OptionalSchema<unknown> ? K : never }[keyof S];
type Flatten<T> = { [K in keyof T]: T[K] } & {};
export type InferShape<S extends Shape> = Flatten<
  { -readonly [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } &
  { -readonly [K in OptionalKeys<S>]?: Exclude<Infer<S[K]>, undefined> }
>;

// ---------------------------------------------------------------- scalars

/** A value with no parts: a JSON scalar, or XML text, whose type is unknown. */
type Scalar = Extract<JsonNode, { kind: "string" | "number" | "boolean" | "null" }> | { kind: "text"; value: string; span: Span };

interface Problem {
  readonly code: "type" | "range" | "value";
  readonly message: string;
}
type Read<T> = { readonly value: T } | Problem | undefined;

/**
 * Builds a scalar schema. `read` returns the value, a specific problem, or
 * undefined for the ordinary "expected this, found that" message. `hints` is
 * false once enough issues exist that no more will be shown.
 */
function scalar<T>(expects: string, read: (node: Scalar, hints: boolean) => Read<T>): Schema<T> {
  return {
    place: "element",
    scalar: true,
    optional: false,
    decode(node, path, context) {
      const found = asScalar(node, path, context);
      if (found === INVALID) return INVALID;
      if (!found) return mismatch(expects, node, path, context);
      const result = read(found, context.report.issues.length < SHOWN);
      if (!result) return mismatch(expects, found, path, context);
      if ("value" in result) return result.value;
      context.report.add(result.code, result.message, found.span, path);
      return INVALID;
    },
  };
}

function asScalar(node: Node, path: Path, context: Context): Scalar | Invalid | undefined {
  if (node.kind === "array" || node.kind === "object" || node.kind === "elements") return undefined;
  if (node.kind !== "element") return node;
  // Reading an element as plain text would drop whatever else it holds.
  const child = node.children[0];
  if (child) {
    context.report.add("type", `expected only text in <${shorten(node.name)}>, found the element <${shorten(child.name)}>`, child.span, path);
    return INVALID;
  }
  reportAttributes(node, () => false, [], path, context);
  return node.text;
}

function mismatch(expects: string, node: Node, path: Path, context: Context): Invalid {
  context.report.add("type", `expected ${expects}, found ${describe(node)}`, node.span, path);
  return INVALID;
}

function describe(node: Node): string {
  switch (node.kind) {
    case "string": return `the string ${quote(node.value)}`;
    case "number": return `the number ${shorten(node.raw)}`;
    case "boolean": return String(node.value);
    case "null": return "null";
    case "array": return "an array";
    case "object": return "an object";
    case "element": return `the element <${shorten(node.name)}>`;
    case "elements": return "several elements";
    case "text": return trim(node.value) === "" ? "nothing" : quote(trim(node.value));
  }
}

/** Trims only what XML calls white space, not every Unicode space. */
function trim(text: string): string {
  return text.replace(/^[ \t\r\n]+/, "").replace(/(?<![ \t\r\n])[ \t\r\n]+$/, "");
}

/** Text, exactly as written: never trimmed, never turned into a number. */
export function string(): Schema<string> {
  return scalar("a string", (node) => (node.kind === "string" || node.kind === "text" ? { value: node.value } : undefined));
}

const XML_NUMBER = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

function digitsOf(node: Scalar): string | undefined {
  if (node.kind === "number") return node.raw;
  if (node.kind !== "text") return undefined;
  const text = trim(node.value);
  return XML_NUMBER.test(text) ? text : undefined;
}

/** The exact integer a numeral stands for, however it is written. */
function exactInteger(raw: string): bigint | "fraction" | "huge" {
  const [, sign, whole = "", fraction = "", exponent = "0"] = /^([+-]?)([0-9]*)\.?([0-9]*)(?:[eE](.+))?$/.exec(raw)!;
  const digits = (whole + fraction).replace(/^0+/, "");
  if (digits === "") return 0n;
  const zeros = digits.length - digits.replace(/(?<!0)0+$/, "").length;
  const shift = Number(exponent) - fraction.length;
  if (shift < -zeros) return "fraction";
  // Past this size a tiny input could ask for an enormous allocation.
  if (digits.length + shift > 4096) return "huge";
  const value = BigInt(shift < 0 ? digits.slice(0, shift) : digits + "0".repeat(shift));
  return sign === "-" ? -value : value;
}

function safeInteger(raw: string): Read<number> {
  const exact = exactInteger(raw);
  if (exact === "fraction") return undefined;
  if (exact === "huge" || !Number.isSafeInteger(Number(exact))) {
    return { code: "range", message: "this integer is too large for a number to hold exactly; use bigint() to keep every digit, or string() if it is an identifier" };
  }
  return { value: Number(exact) };
}

/**
 * A finite number. A whole number written out in full is refused if it is too
 * large to hold exactly. Fractions and exponents round as floats always do.
 */
export function number(): Schema<number> {
  return scalar("a number", (node) => {
    const raw = digitsOf(node);
    if (raw === undefined) return undefined;
    if (!/e/i.test(raw) && exactInteger(raw) !== "fraction") return safeInteger(raw);
    const value = Number(raw);
    if (!Number.isFinite(value)) return { code: "range", message: "this number is too large" };
    if (value === 0 && /^[^eE]*[1-9]/.test(raw)) return { code: "range", message: "this number is too close to zero" };
    return { value };
  });
}

/** A whole number that a JavaScript number holds exactly. */
export function integer(): Schema<number> {
  return scalar("a whole number", (node) => {
    const raw = digitsOf(node);
    return raw === undefined ? undefined : safeInteger(raw);
  });
}

/** A whole number of any size, with every digit kept. */
export function bigint(): Schema<bigint> {
  return scalar("a whole number", (node) => {
    const raw = digitsOf(node);
    if (raw === undefined) return undefined;
    const value = exactInteger(raw);
    if (value === "huge") return { code: "range", message: "this number has more than 4096 digits" };
    return value === "fraction" ? undefined : { value };
  });
}

/** `true` or `false`. XML may also say `1` or `0`, as XML Schema allows. */
export function boolean(): Schema<boolean> {
  return scalar("true or false", (node) => {
    if (node.kind === "boolean") return { value: node.value };
    if (node.kind !== "text") return undefined;
    const text = trim(node.value);
    if (text === "true" || text === "1") return { value: true };
    return text === "false" || text === "0" ? { value: false } : undefined;
  });
}

/** One of a fixed list of strings. */
export function oneOf<const T extends readonly [string, ...string[]]>(...choices: T): Schema<T[number]> {
  const expects = choices.length === 1 ? quote(choices[0]) : `one of ${choices.map(quote).join(", ")}`;
  return scalar<T[number]>(expects, (node, hints) => {
    if (node.kind !== "string" && node.kind !== "text") return undefined;
    if (choices.includes(node.value)) return { value: node.value };
    const text = node.kind === "text" ? trim(node.value) : node.value;
    if (choices.includes(text)) return { value: text };
    const near = hints ? closest(text, choices) : undefined;
    if (near === undefined) return undefined;
    return { code: "type", message: `expected ${expects}, found ${quote(text)}; did you mean ${quote(near)}?` };
  });
}

// ------------------------------------------------------------- containers

export interface ArrayOptions {
  /**
   * The name of each entry when the XML has a wrapper, as `"item"` does for
   * `<items><item/><item/></items>`. Without it, the field's own element
   * repeats: `<item/><item/>`. JSON is always a plain array.
   */
  readonly element?: string;
}

/** A list. In XML a single element still gives a list of one. */
export function array<T>(entry: Schema<T>, options: ArrayOptions = {}): Schema<T[]> {
  required(entry, "an array entry");
  if (entry.place !== "element") throw new TypeError("array() entries cannot be attr(), text() or a repeated array(); give an inner array() its own { element } name");
  const { element } = options;
  return {
    place: element === undefined ? "repeated" : "element",
    scalar: false,
    optional: false,
    decode(node, path, context) {
      let items: readonly Node[];
      if (node.kind === "array" || node.kind === "elements") items = node.items;
      else if (node.kind === "element" && element !== undefined) {
        items = node.children.filter((child) => child.name === element);
        reportAttributes(node, () => false, [], path, context);
        // Content but no entries means the wrong name, even when ignoring extras.
        if (context.strict || items.length === 0) {
          reportText(node, path, context);
          for (const child of node.children) {
            if (child.name !== element) unknown("element", child.name, child.span, [element], [...path, child.name], context);
          }
        }
      } else return mismatch("an array", node, path, context);

      const out: T[] = [];
      let valid = true;
      items.forEach((item, index) => {
        const value = entry.decode(item, [...path, index], context);
        if (value === INVALID) valid = false;
        else out.push(value);
      });
      return valid ? out : INVALID;
    },
  };
}

/** A set of named fields. Names the schema does not list are errors. */
export function object<const S extends Shape>(shape: S): Schema<InferShape<S>> {
  const fields = Object.entries(shape);
  const names = fields.map(([name]) => name);
  if (fields.filter(([, field]) => field.place === "text").length > 1) {
    throw new TypeError("an object() can have only one text() field");
  }
  return {
    place: "element",
    scalar: false,
    optional: false,
    decode(node, path, context) {
      const out: Record<string, unknown> = {};
      let valid = true;
      /** Fields with nothing in the input: what a misspelled name may mean. */
      const absent: string[] = [];

      const take = (name: string, field: AnySchema<unknown>, found: Node | undefined): void => {
        if (!found) {
          absent.push(name);
          return;
        }
        if (found.kind === "elements" && found.items.length === 0) absent.push(name);
        const value = field.decode(found, [...path, name], context);
        if (value === INVALID) valid = false;
        // Plain assignment to "__proto__" would change the prototype instead.
        else if (value !== undefined || !field.optional) Object.defineProperty(out, name, { value, enumerable: true, configurable: true, writable: true });
      };

      if (node.kind === "object") {
        for (const [name, field] of fields) take(name, field, node.members.get(name)?.value);
        if (context.strict) {
          for (const [name, member] of node.members) {
            if (!Object.hasOwn(shape, name)) unknown("key", name, member.keySpan, absent, [...path, name], context);
          }
        }
      } else if (node.kind === "element") {
        const byName = new Map<string, XmlElement[]>();
        for (const child of node.children) {
          const same = byName.get(child.name);
          if (same) same.push(child);
          else byName.set(child.name, [child]);
        }
        for (const [name, field] of fields) take(name, field, locate(node, name, field, byName.get(name) ?? [], path, context));
        reportAttributes(node, (name) => placeOf(shape, name) === "attribute", absent, path, context);
        for (const [name, [first]] of byName) {
          const place = placeOf(shape, name);
          if (place === "element" || place === "repeated") continue;
          if (context.strict || absent.includes(name)) unknown("element", name, first!.span, absent, [...path, name], context);
        }
        if (context.strict) {
          if (!fields.some(([, field]) => field.place === "text")) reportText(node, path, context);
        }
      } else {
        return mismatch(`an object with ${list(names)}`, node, path, context);
      }

      const missing = absent.filter((name) => !shape[name]!.optional && !(node.kind === "element" && shape[name]!.place === "repeated"));
      for (const name of missing) {
        const place = node.kind === "object" ? "key" : shape[name]!.place === "attribute" ? "attribute" : "element";
        const span = node.kind === "object" ? { start: node.span.start, end: node.span.start + 1 } : node.span;
        const owner = node.kind === "element" ? ` in <${shorten(node.name)}>` : "";
        context.report.add("missing", `missing ${place} ${quote(name)}${owner}`, span, [...path, name]);
      }
      return valid && missing.length === 0 ? (out as InferShape<S>) : INVALID;
    },
  };
}

function placeOf(shape: Shape, name: string): Place | undefined {
  return Object.hasOwn(shape, name) ? shape[name]!.place : undefined;
}

/** Finds the XML that holds a field, refusing repeats of a single one. */
function locate(node: XmlElement, name: string, field: AnySchema<unknown>, matches: readonly XmlElement[], path: Path, context: Context): Node | undefined {
  switch (field.place) {
    case "attribute": return node.attributes.get(name)?.value;
    case "text": return node.text;
    case "repeated":
      if (matches.length === 0 && field.optional) return undefined;
      return { kind: "elements", items: matches, span: node.span };
    case "element": {
      const [first, ...copies] = matches;
      for (const copy of copies) {
        const { line, column } = context.report.source.locate(first!.span.start);
        context.report.add("repeated", `<${shorten(name)}> can appear only once here, first used at ${line}:${column}; use array() to allow more`, copy.span, [...path, name]);
      }
      return first;
    }
  }
}

function reportAttributes(node: XmlElement, known: (name: string) => boolean, absent: readonly string[], path: Path, context: Context): void {
  for (const [name, attribute] of node.attributes) {
    // These describe the XML itself rather than carrying data.
    if (known(name) || name === "xmlns" || name.startsWith("xmlns:") || name === "xml:lang" || name === "xml:space") continue;
    if (context.strict || absent.includes(name)) unknown("attribute", name, attribute.nameSpan, absent, [...path, name], context);
  }
}

function reportText(node: XmlElement, path: Path, context: Context): void {
  if (trim(node.text.value) === "") return;
  context.report.add("unknown", `unexpected text ${quote(trim(node.text.value))} in <${shorten(node.name)}>`, node.text.span, path);
}

function unknown(what: string, name: string, span: Span, candidates: readonly string[], path: Path, context: Context): void {
  // Hints take time to work out, so stop once no more issues will be shown.
  const near = context.report.issues.length < SHOWN ? closest(name, candidates) : undefined;
  let hint = near === undefined ? "" : `; did you mean ${quote(near)}?`;
  // The right name in the wrong place: an attribute for an element, or the reverse.
  if (near === name) hint = what === "attribute" ? "; the schema expects an element, so mark the field with attr() if this is right" : "; the schema expects an attribute";
  context.report.add("unknown", `unknown ${what} ${quote(name)}${hint}`, span, path);
}

function list(names: readonly string[]): string {
  if (names.length === 0) return "no keys";
  return names.slice(0, 4).map(quote).join(", ") + (names.length > 4 ? ", …" : "");
}

// -------------------------------------------------------------- modifiers

/** Allows a field to be left out. Its key is then absent from the result. */
export function optional<T>(schema: Schema<T>): OptionalSchema<T> {
  return { ...schema, optional: true };
}

/** Allows JSON `null`. XML has no null, so there it changes nothing. */
export function nullable<T>(schema: Schema<T>): Schema<T | null> {
  required(schema, "nullable()");
  return {
    ...schema,
    decode: (node, path, context) => (node.kind === "null" ? null : schema.decode(node, path, context)),
  };
}

/** Reads the field from an XML attribute. In JSON it is an ordinary key. */
export function attr<S extends AnySchema<unknown>>(schema: S): S {
  if (!schema.scalar) throw new TypeError("attr() needs a simple value, not object() or array()");
  return { ...schema, place: "attribute" };
}

/** Reads the field from the element's own text. In JSON it is an ordinary key. */
export function text<S extends AnySchema<unknown>>(schema: S): S {
  if (!schema.scalar) throw new TypeError("text() needs a simple value, not object() or array()");
  return { ...schema, place: "text" };
}

/**
 * Checks or converts a value after it is read. Throw an `Error` to reject
 * it: the message is reported at the value's position.
 */
export function map<T, U>(schema: Schema<T>, convert: (value: T) => U): Schema<U> {
  required(schema, "map()");
  return {
    ...schema,
    decode(node, path, context) {
      const value = schema.decode(node, path, context);
      if (value === INVALID) return INVALID;
      try {
        return convert(value);
      } catch (error) {
        const message = error instanceof Error ? error.message : "this value was rejected";
        const span = node.kind === "element" && schema.scalar ? node.text.span : node.span;
        context.report.add("value", message, span, path);
        return INVALID;
      }
    },
  };
}

function required(schema: AnySchema<unknown>, where: string): void {
  if (schema.optional) throw new TypeError(`optional() must be the outermost call; it cannot go inside ${where}`);
}

// ------------------------------------------------------------ suggestions

/** The candidate a typo most likely meant, if one is close enough. */
function closest(name: string, candidates: readonly string[]): string | undefined {
  if (name.length > 60 || candidates.includes(name)) return candidates.find((candidate) => candidate === name);
  let best: string | undefined;
  let bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1;
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - name.length) >= bestDistance) continue;
    const distance = editDistance(name.toLowerCase(), candidate.toLowerCase());
    // Changing every letter is a different word, not a typo.
    if (distance < bestDistance && distance < Math.max(name.length, candidate.length)) [best, bestDistance] = [candidate, distance];
  }
  return best;
}

/** Edits needed to turn one word into the other; a swapped pair counts once. */
function editDistance(a: string, b: string): number {
  let older: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let cost = Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, older[j - 2]! + 1);
      row.push(cost);
    }
    [older, previous] = [previous, row];
  }
  return previous[b.length]!;
}

import { ParseError } from "../core/errors.js";
import { setEntry } from "../core/records.js";

export type YAMLValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | YAMLValue[]
  | { [key: string]: YAMLValue };

export interface YAMLParseOptions {
  /**
   * How to treat a stream containing more than one document. `"error"`
   * (default) rejects multi-document input, `"first"` returns the first
   * document, and `"all"` returns every document as an array.
   */
  documents?: "error" | "first" | "all";
  /** Keep the last duplicate mapping key (default), or reject duplicates. */
  duplicateKeys?: "error" | "last";
  /** Resolve plain numbers to JavaScript numbers or keep their source text. */
  numbers?: "number" | "string";
  /** Maximum nesting depth of scalars/collections. Defaults to 1000. */
  maxDepth?: number;
  /** Maximum number of alias resolutions. Defaults to 10000. */
  maxAliasCount?: number;
  /** YAML schema used for untagged plain scalars. Defaults to `"core"`. */
  schema?: "failsafe" | "json" | "core";
  /** Canonicalize complex mapping keys (sorted, type-stable). Defaults false. */
  canonicalKeys?: boolean;
}

type Properties = { anchor?: string; tag?: string };
type KeyInfo = { value: YAMLValue; merge: boolean };

const CORE = "tag:yaml.org,2002:";
const DEFAULT_MAX_DEPTH = 1000;
const DEFAULT_MAX_ALIASES = 10000;
const coreHandles: ReadonlyArray<readonly [string, string]> = [
  ["!", "!"],
  ["!!", CORE],
];

// YAML's printable character set: tab, line breaks, and most Unicode.
const invalidChar =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\uD800-\uDFFF\uFFFE\uFFFF]/u;
const decimalInt = /^[-+]?(?:0|[1-9][0-9]*)$/;
const octalInt = /^0o[0-7]+$/;
const hexInt = /^0x[0-9a-fA-F]+$/;
const floatPattern =
  /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
const infPattern = /^[-+]?\.(?:inf|Inf|INF)$/;
const nanPattern = /^\.(?:nan|Nan|NAN)$/;
const jsonNumber = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

const doubles: Record<string, string> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: "\u00A0",
  L: "\u2028",
  P: "\u2029",
};

export function parseYAML(
  input: string,
  options: YAMLParseOptions = {},
): unknown {
  const documents = parseYAMLStream(input, options);
  const mode = options.documents ?? "error";
  if (mode === "all") return documents;
  if (mode === "first") return documents[0] ?? null;
  if (documents.length > 1)
    throw new ParseError(
      "YAML",
      "Multiple documents in a single-document stream",
      normalize(input),
      0,
    );
  return documents[0] ?? null;
}

export function parseYAMLStream(
  input: string,
  options: YAMLParseOptions = {},
): YAMLValue[] {
  validateOptions(options);
  return new Parser(input, options).parseStream();
}

export function parseYAMLBytes(
  input: Uint8Array,
  options: YAMLParseOptions = {},
): unknown {
  return parseYAML(decodeYAMLBytesSafe(input), options);
}

export function parseYAMLStreamBytes(
  input: Uint8Array,
  options: YAMLParseOptions = {},
): YAMLValue[] {
  return parseYAMLStream(decodeYAMLBytesSafe(input), options);
}

export function decodeYAMLBytes(input: Uint8Array): string {
  let encoding = "utf-8";
  all: {
    if (
      input[0] === 0x00 &&
      input[1] === 0x00 &&
      input[2] === 0xfe &&
      input[3] === 0xff
    ) {
      encoding = "utf-32be";
      break all;
    }
    if (
      input[0] === 0xff &&
      input[1] === 0xfe &&
      input[2] === 0x00 &&
      input[3] === 0x00
    ) {
      encoding = "utf-32le";
      break all;
    }
    if (input[0] === 0xfe && input[1] === 0xff) encoding = "utf-16be";
    else if (input[0] === 0xff && input[1] === 0xfe) encoding = "utf-16le";
    else if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf)
      encoding = "utf-8";
  }
  if (encoding === "utf-32be" || encoding === "utf-32le") {
    const little = encoding === "utf-32le";
    const offset = 4;
    if ((input.length - offset) % 4 !== 0)
      throw new Error("Truncated UTF-32 YAML input");
    let text = "";
    for (let index = offset; index < input.length; index += 4) {
      const code = little
        ? input[index] |
          (input[index + 1] << 8) |
          (input[index + 2] << 16) |
          (input[index + 3] << 24)
        : (input[index] << 24) |
          (input[index + 1] << 16) |
          (input[index + 2] << 8) |
          input[index + 3];
      if (code < 0 || code > 0x10ffff)
        throw new Error("Invalid UTF-32 code point");
      text += String.fromCodePoint(code);
    }
    return text;
  }
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(input);
  } catch {
    throw new Error(`Unable to decode YAML using encoding '${encoding}'`);
  }
}

function decodeYAMLBytesSafe(input: Uint8Array): string {
  try {
    return decodeYAMLBytes(input);
  } catch (error) {
    throw new ParseError(
      "YAML",
      error instanceof Error ? error.message : "Unable to decode YAML bytes",
      "",
      0,
    );
  }
}

function validateOptions(options: YAMLParseOptions): void {
  const mode = options.documents ?? "error";
  if (mode !== "error" && mode !== "first" && mode !== "all")
    throw new RangeError('documents must be "error", "first", or "all"');
  const duplicates = options.duplicateKeys ?? "error";
  if (duplicates !== "error" && duplicates !== "last")
    throw new RangeError('duplicateKeys must be "error" or "last"');
  const numbers = options.numbers ?? "number";
  if (numbers !== "number" && numbers !== "string")
    throw new RangeError('numbers must be "number" or "string"');
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 0))
    throw new RangeError("maxDepth must be a non-negative integer or Infinity");
  const maxAliasCount = options.maxAliasCount ?? DEFAULT_MAX_ALIASES;
  if (!Number.isInteger(maxAliasCount) || maxAliasCount < 0)
    throw new RangeError("maxAliasCount must be a non-negative integer");
  const schema = options.schema ?? "core";
  if (schema !== "failsafe" && schema !== "json" && schema !== "core")
    throw new RangeError('schema must be "failsafe", "json", or "core"');
  if (
    options.canonicalKeys !== undefined &&
    typeof options.canonicalKeys !== "boolean"
  )
    throw new RangeError("canonicalKeys must be a boolean");
}

function normalize(input: string): string {
  return input.replace(/\r\n?/g, "\n");
}

class Parser {
  private readonly text: string;
  private readonly lineStarts: number[];
  private pos = 0;
  private readonly anchors = new Map<string, YAMLValue>();
  private tagHandles = new Map<string, string>(coreHandles);
  private aliasCount = 0;
  private flowIndent = -1;
  private flowPlainMultiline = false;
  private yamlDirectiveSeen = false;
  private readonly maxDepth: number;
  private readonly maxAliasCount: number;
  private readonly duplicateKeys: "error" | "last";
  private readonly numberMode: "number" | "string";
  private readonly schema: "failsafe" | "json" | "core";
  private readonly canonicalKeys: boolean;

  constructor(input: string, options: YAMLParseOptions) {
    this.text = normalize(input);
    if (this.text.startsWith("\uFEFF")) this.pos = 1;
    this.lineStarts = [0];
    for (let i = 0; i < this.text.length; i++)
      if (this.text[i] === "\n") this.lineStarts.push(i + 1);
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    this.maxAliasCount = options.maxAliasCount ?? DEFAULT_MAX_ALIASES;
    this.duplicateKeys = options.duplicateKeys ?? "last";
    this.numberMode = options.numbers ?? "number";
    this.schema = options.schema ?? "core";
    this.canonicalKeys = options.canonicalKeys ?? false;

    const bad = this.text.search(invalidChar);
    if (bad >= 0) this.fail("Invalid YAML character", bad);
  }

  parseStream(): YAMLValue[] {
    const documents: YAMLValue[] = [];
    this.skipBlockTrivia();
    while (!this.eof()) {
      if (this.peek() === "\uFEFF") {
        this.pos++;
        this.skipBlockTrivia();
      }
      let explicitEnd = false;
      this.tagHandles = new Map(coreHandles);
      this.yamlDirectiveSeen = false;
      this.anchors.clear();
      let directives = false;
      while (
        !this.eof() &&
        this.columnAt(this.pos) === 0 &&
        this.peek() === "%"
      ) {
        this.parseDirective();
        this.skipBlockTrivia();
        directives = true;
      }
      if (directives && !this.atDocStart())
        this.fail("Expected '---' after directives");

      let sameLine = false;
      if (this.atDocStart()) {
        this.pos += 3;
        sameLine = this.consumeDocStartLine();
      }

      if (this.eof() || this.atDocStart() || this.atDocEnd()) {
        documents.push(this.emptyValue());
      } else if (sameLine) {
        documents.push(this.parseBlockInlineNode({}, -1, 0, false));
      } else {
        documents.push(this.parseBlockNode(-1, 0));
      }

      if (this.atDocEnd()) {
        this.pos += 3;
        this.skipSpaces();
        this.skipComment();
        if (!this.eof()) {
          if (this.peek() !== "\n")
            this.fail("Unexpected content after document end marker");
          this.pos++;
        }
        this.skipBlockTrivia();
        explicitEnd = true;
      }
      if (!this.eof() && !this.atDocStart() && !explicitEnd)
        this.fail("Unexpected content after document");
    }
    return documents;
  }

  private parseDirective(): void {
    const start = this.pos;
    this.pos++;
    const nameStart = this.pos;
    while (!this.eof() && !this.isSep(this.peek()) && this.peek() !== "\n")
      this.pos++;
    const name = this.text.slice(nameStart, this.pos);
    this.skipSpaces();
    if (name === "YAML") {
      if (this.yamlDirectiveSeen) this.fail("Duplicate %YAML directive", start);
      this.yamlDirectiveSeen = true;
      const version = this.readDirectiveToken();
      if (!/^1\.[0-9]+$/.test(version))
        this.fail(`Unsupported YAML version '${version}'`, start);
    } else if (name === "TAG") {
      const handle = this.readDirectiveToken();
      this.skipSpaces();
      const prefix = this.readDirectiveToken();
      if (!/^!(?:[A-Za-z0-9_-]*!)?$/.test(handle) || prefix === "")
        this.fail("Invalid %TAG directive", start);
      this.tagHandles.set(handle, prefix);
    } else if (name === "") {
      this.fail("Empty directive", start);
    } else {
      while (!this.eof() && this.peek() !== "\n") this.pos++;
    }
    if (name === "YAML" || name === "TAG") {
      this.skipSpaces();
      if (this.peek() === "#") this.skipComment();
      if (!this.eof()) {
        if (this.peek() !== "\n")
          this.fail("Unexpected content after directive", start);
        this.pos++;
      }
    } else {
      while (!this.eof() && this.peek() !== "\n") this.pos++;
      if (!this.eof()) this.pos++;
    }
  }

  private readDirectiveToken(): string {
    const start = this.pos;
    while (!this.eof() && !this.isSep(this.peek()) && this.peek() !== "\n")
      this.pos++;
    return this.text.slice(start, this.pos);
  }

  private consumeDocStartLine(): boolean {
    this.skipSpaces();
    if (this.peek() === "#") this.skipComment();
    if (this.eof()) return false;
    if (this.peek() === "\n") {
      this.pos++;
      this.skipBlockTrivia();
      if (this.peek() === "\uFEFF") {
        this.pos++;
        this.skipBlockTrivia();
      }
      return false;
    }
    return true;
  }

  // --- cursor helpers -------------------------------------------------

  private eof(): boolean {
    return this.pos >= this.text.length;
  }

  private peek(offset = 0): string {
    return this.text[this.pos + offset] ?? "";
  }

  private isSep(ch: string): boolean {
    return ch === " " || ch === "\t";
  }

  private isFlowIndicator(ch: string): boolean {
    return ch === "," || ch === "[" || ch === "]" || ch === "{" || ch === "}";
  }

  private isColonSeparator(offset = 0): boolean {
    const next = this.peek(offset + 1);
    return (
      next === "" ||
      next === "\n" ||
      this.isSep(next) ||
      this.isFlowIndicator(next)
    );
  }

  private isBlockColonSeparator(offset = 0): boolean {
    const next = this.peek(offset + 1);
    return next === "" || next === "\n" || this.isSep(next);
  }

  private atDocStart(): boolean {
    return (
      this.columnAt(this.pos) === 0 &&
      this.text.startsWith("---", this.pos) &&
      (this.peek(3) === "" || this.peek(3) === "\n" || this.isSep(this.peek(3)))
    );
  }

  private atDocEnd(): boolean {
    return (
      this.columnAt(this.pos) === 0 &&
      this.text.startsWith("...", this.pos) &&
      (this.peek(3) === "" || this.peek(3) === "\n" || this.isSep(this.peek(3)))
    );
  }

  private atDirective(): boolean {
    return (
      this.columnAt(this.pos) === 0 &&
      this.peek() === "%" &&
      (this.peek(1) === "" || this.peek(1) === "\n" || this.isSep(this.peek(1)))
    );
  }

  private atDocumentBoundary(): boolean {
    return this.atDocStart() || this.atDocEnd() || this.atDirective();
  }

  private lineIndexOf(position: number): number {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.lineStarts[middle] <= position) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  private columnAt(position: number): number {
    return position - this.lineStarts[this.lineIndexOf(position)];
  }

  private fail(message: string, offset = this.pos): never {
    throw new ParseError("YAML", message, this.text, offset);
  }

  private enterDepth(depth: number): void {
    if (depth > this.maxDepth)
      this.fail(`Exceeded the maximum nesting depth of ${this.maxDepth}`);
  }

  private skipSpaces(): void {
    while (this.isSep(this.peek())) this.pos++;
  }

  private skipComment(): boolean {
    if (this.peek() !== "#") return false;
    const previous = this.pos > 0 ? this.text[this.pos - 1] : "\n";
    if (previous !== "\n" && previous !== " " && previous !== "\t")
      return false;
    while (!this.eof() && this.peek() !== "\n") this.pos++;
    return true;
  }

  /** Reject tabs in the leading whitespace immediately before a node. */
  private rejectCompactTabIndentation(): void {
    let index = this.pos - 1;
    if (index < 0 || this.text[index] === "\n") return;
    while (
      index >= 0 &&
      (this.text[index] === " " || this.text[index] === "\t")
    ) {
      if (this.text[index] === "\t")
        this.fail("Tabs cannot be used for indentation");
      index--;
    }
  }

  /** Tabs are allowed once the required space indentation is satisfied. */
  private rejectNodeTabIndentation(blockIndent: number): void {
    const lineStart = this.lineStarts[this.lineIndexOf(this.pos)];
    let spaces = 0;
    while (this.text[lineStart + spaces] === " ") spaces++;
    if (this.text[lineStart + spaces] !== "\t") return;
    let ahead = lineStart + spaces;
    while (this.text[ahead] === " " || this.text[ahead] === "\t") ahead++;
    if (
      this.text[ahead] !== "\n" &&
      ahead < this.text.length &&
      spaces <= blockIndent
    )
      this.fail("Tabs cannot be used for indentation");
  }

  /** Reject tabs that are being used as indentation for a block node. */
  private rejectTabIndentation(): void {
    const lineStart = this.lineStarts[this.lineIndexOf(this.pos)];
    for (let i = lineStart; i < this.pos; i++) {
      const ch = this.text[i];
      if (ch === "\t") this.fail("Tabs cannot be used for indentation");
      if (ch !== " ") break;
    }
  }

  /** Skip blank lines, comment lines, and their indentation. */
  private skipBlockTrivia(): void {
    while (true) {
      while (this.peek() === " " || this.peek() === "\t") this.pos++;
      if (this.peek() === "#") {
        this.skipComment();
        continue;
      }
      if (this.peek() === "\n") {
        this.pos++;
        continue;
      }
      return;
    }
  }

  /** Skip whitespace, comments and line breaks in flow context. */
  private skipFlowWhitespace(): void {
    while (true) {
      let separated = false;
      let newline = false;
      while (
        this.peek() === " " ||
        this.peek() === "\t" ||
        this.peek() === "\n"
      ) {
        if (this.peek() === "\n") newline = true;
        this.pos++;
        separated = true;
      }
      if (newline) {
        if (
          !this.eof() &&
          this.columnAt(this.pos) === 0 &&
          (this.atDocStart() || this.atDocEnd())
        )
          this.fail("Document marker inside a flow collection");
        const lineStart = this.lineStarts[this.lineIndexOf(this.pos)];
        let spaces = 0;
        while (this.text[lineStart + spaces] === " ") spaces++;
        if (this.text[lineStart + spaces] === "\t") {
          let ahead = lineStart + spaces;
          while (this.text[ahead] === " " || this.text[ahead] === "\t") ahead++;
          if (
            this.text[ahead] !== "\n" &&
            ahead < this.text.length &&
            spaces <= this.flowIndent
          )
            this.fail("Tabs cannot be used for indentation in flow context");
        }
        if (
          !this.eof() &&
          this.peek() !== "#" &&
          this.columnAt(this.pos) <= this.flowIndent
        )
          this.fail("Invalid indentation in flow collection");
      }
      const previous = this.pos > 0 ? this.text[this.pos - 1] : "\n";
      if (
        this.peek() === "#" &&
        (separated ||
          previous === "\n" ||
          previous === " " ||
          previous === "\t")
      ) {
        this.skipComment();
        continue;
      }
      return;
    }
  }

  /**
   * Finish an inline node. When `keyMode` is true a following ':' may remain
   * for the caller; otherwise the line must be complete.
   */
  private endInlineNode(skipTrivia: boolean, keyMode = false): void {
    this.skipSpaces();
    if (keyMode && this.peek() === ":" && this.isBlockColonSeparator()) return;
    this.skipComment();
    if (!this.eof()) {
      if (this.peek() !== "\n") this.fail("Unexpected content after node");
      this.pos++;
    }
    if (skipTrivia) this.skipBlockTrivia();
  }

  // --- properties and tags --------------------------------------------

  private parseProperties(flow: boolean): Properties {
    const properties: Properties = {};
    while (true) {
      if (flow) this.skipFlowWhitespace();
      else this.skipSpaces();
      if (this.peek() === "&") {
        if (properties.anchor !== undefined)
          this.fail("A node cannot have two anchors");
        this.pos++;
        properties.anchor = this.readName("anchor");
      } else if (this.peek() === "!") {
        if (properties.tag !== undefined)
          this.fail("A node cannot have two tags");
        properties.tag = this.readTag();
      } else {
        break;
      }
    }
    return properties;
  }

  private readName(kind: string): string {
    const start = this.pos;
    while (!this.eof()) {
      const ch = this.peek();
      if (this.isSep(ch) || ch === "\n" || this.isFlowIndicator(ch)) break;
      this.pos++;
    }
    if (this.pos === start) this.fail(`Expected a ${kind} name`);
    return this.text.slice(start, this.pos);
  }

  private readTag(): string {
    const start = this.pos;
    if (this.text.startsWith("!<", this.pos)) {
      const end = this.text.indexOf(">", this.pos + 2);
      if (end < 0) this.fail("Unterminated verbatim tag");
      const uri = this.text.slice(this.pos + 2, end);
      this.pos = end + 1;
      if (uri === "") this.fail("Empty verbatim tag", start);
      return uri;
    }
    this.pos++;
    while (!this.eof()) {
      const ch = this.peek();
      if (this.isSep(ch) || ch === "\n" || this.isFlowIndicator(ch)) break;
      this.pos++;
    }
    const token = this.text.slice(start, this.pos);
    return this.expandTag(token, start);
  }

  private expandTag(token: string, offset: number): string {
    if (token === "!") return "!";
    if (token.startsWith("!!")) {
      const prefix = this.tagHandles.get("!!") ?? CORE;
      return prefix + token.slice(2);
    }
    const second = token.indexOf("!", 1);
    if (second > 0) {
      const handle = token.slice(0, second + 1);
      const suffix = token.slice(second + 1);
      const prefix = this.tagHandles.get(handle);
      if (prefix === undefined)
        this.fail(`Undefined tag handle '${handle}'`, offset);
      return prefix + suffix;
    }
    const prefix = this.tagHandles.get("!") ?? "!";
    return prefix + token.slice(1);
  }

  private mergeProperties(base: Properties, extra: Properties): Properties {
    if (base.anchor !== undefined && extra.anchor !== undefined)
      this.fail("A node cannot have two anchors");
    if (base.tag !== undefined && extra.tag !== undefined)
      this.fail("A node cannot have two tags");
    return {
      anchor: base.anchor ?? extra.anchor,
      tag: base.tag ?? extra.tag,
    };
  }

  private rejectAliasProperties(properties: Properties): void {
    if (properties.anchor !== undefined || properties.tag !== undefined)
      this.fail("Alias nodes cannot have anchors or tags");
  }

  private registerAnchor(properties: Properties, value: YAMLValue): void {
    if (properties.anchor !== undefined)
      this.anchors.set(properties.anchor, value);
  }

  private resolveAlias(): YAMLValue {
    const start = this.pos;
    this.pos++;
    const name = this.readName("alias");
    if (!this.anchors.has(name)) this.fail(`Undefined alias '${name}'`, start);
    this.aliasCount++;
    if (this.aliasCount > this.maxAliasCount)
      this.fail(`Exceeded the maximum alias count of ${this.maxAliasCount}`);
    return this.anchors.get(name)!;
  }

  // --- scalar resolution ----------------------------------------------

  private resolvePlain(raw: string): YAMLValue {
    if (this.schema === "failsafe") return raw;
    if (this.schema === "json") {
      if (raw === "null") return null;
      if (raw === "true") return true;
      if (raw === "false") return false;
      if (jsonNumber.test(raw)) {
        if (this.numberMode === "string") return raw;
        return decimalInt.test(raw)
          ? this.parseInteger(raw)
          : this.parseFloat(raw);
      }
      return raw;
    }
    if (
      raw === "" ||
      raw === "~" ||
      raw === "null" ||
      raw === "Null" ||
      raw === "NULL"
    )
      return null;
    if (raw === "true" || raw === "True" || raw === "TRUE") return true;
    if (raw === "false" || raw === "False" || raw === "FALSE") return false;
    if (decimalInt.test(raw) || octalInt.test(raw) || hexInt.test(raw))
      return this.numberMode === "string" ? raw : this.parseInteger(raw);
    if (floatPattern.test(raw) || infPattern.test(raw) || nanPattern.test(raw))
      return this.numberMode === "string" ? raw : this.parseFloat(raw);
    return raw;
  }

  private emptyValue(): YAMLValue {
    return this.schema === "core" ? null : "";
  }

  private parseInteger(raw: string): number {
    if (octalInt.test(raw)) return Number.parseInt(raw.slice(2), 8);
    if (hexInt.test(raw)) return Number.parseInt(raw.slice(2), 16);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) && !Number.isInteger(value))
      this.fail(`Integer '${raw}' is outside the supported range`);
    return value;
  }

  private parseFloat(raw: string): number {
    if (infPattern.test(raw)) return raw.startsWith("-") ? -Infinity : Infinity;
    if (nanPattern.test(raw)) return NaN;
    const value = Number(raw);
    if (!Number.isFinite(value))
      this.fail(`Number '${raw}' is outside the supported range`);
    return value;
  }

  private applyScalarTag(
    raw: string,
    plain: boolean,
    tag: string | undefined,
  ): YAMLValue {
    if (tag === undefined) return plain ? this.resolvePlain(raw) : raw;
    if (tag === "!") return raw;
    if (tag === CORE + "str") return raw;
    if (tag === CORE + "null") return null;
    if (tag === CORE + "bool") {
      if (/^(?:true|True|TRUE)$/.test(raw)) return true;
      if (/^(?:false|False|FALSE)$/.test(raw)) return false;
      this.fail(`Invalid !!bool value '${raw}'`);
    }
    if (tag === CORE + "int") {
      if (!decimalInt.test(raw) && !octalInt.test(raw) && !hexInt.test(raw))
        this.fail(`Invalid !!int value '${raw}'`);
      return this.numberMode === "string" ? raw : this.parseInteger(raw);
    }
    if (tag === CORE + "float") {
      if (
        !floatPattern.test(raw) &&
        !infPattern.test(raw) &&
        !nanPattern.test(raw)
      )
        this.fail(`Invalid !!float value '${raw}'`);
      return this.numberMode === "string" ? raw : this.parseFloat(raw);
    }
    if (tag === CORE + "binary") return this.decodeBinary(raw);
    if (tag.startsWith(CORE))
      this.fail(`Tag '${tag}' cannot be applied to a scalar`);
    return plain ? this.resolvePlain(raw) : raw;
  }

  private applyCollectionTag(
    tag: string | undefined,
    value: YAMLValue,
    expected: "seq" | "map",
  ): YAMLValue {
    if (tag === undefined || tag === "!") return value;
    if (tag === CORE + expected) return value;
    if (expected === "map" && tag === CORE + "set") return value;
    if (expected === "seq" && (tag === CORE + "omap" || tag === CORE + "pairs"))
      return value;
    if (!tag.startsWith(CORE)) return value;
    this.fail(
      `Tag '${tag}' cannot be applied to a ${expected === "seq" ? "sequence" : "mapping"}`,
    );
  }

  private decodeBinary(raw: string): Uint8Array {
    const compact = raw.replace(/[ \t\r\n]+/g, "");
    if (
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        compact,
      )
    )
      this.fail("Invalid base64 data in !!binary");
    return Uint8Array.from(Buffer.from(compact, "base64"));
  }

  // --- block structure ------------------------------------------------

  private isSeqEntry(): boolean {
    return (
      this.peek() === "-" &&
      (this.isSep(this.peek(1)) || this.peek(1) === "\n" || this.peek(1) === "")
    );
  }

  private isExplicitKey(): boolean {
    return (
      this.peek() === "?" &&
      (this.isSep(this.peek(1)) || this.peek(1) === "\n" || this.peek(1) === "")
    );
  }

  private parseBlockNode(
    blockIndent: number,
    depth: number,
    keyMode = false,
    allowIndentless = false,
  ): YAMLValue {
    this.enterDepth(depth);
    const entryColumn = this.columnAt(this.pos);
    const properties = this.parseProperties(false);
    this.skipSpaces();
    if (this.peek() === "#") this.skipComment();
    if (this.eof() || this.peek() === "\n") {
      if (this.peek() === "\n") this.pos++;
      this.skipBlockTrivia();
      if (this.eof() || this.atDocumentBoundary())
        return this.finishNull(properties);
      if (
        allowIndentless &&
        this.columnAt(this.pos) === blockIndent &&
        this.isSeqEntry()
      )
        return this.parseBlockSequence(blockIndent, properties, depth + 1);
      if (this.columnAt(this.pos) <= blockIndent)
        return this.finishNull(properties);
      return this.parseBlockNodeAt(
        this.pos,
        properties,
        depth,
        blockIndent,
        keyMode,
        this.columnAt(this.pos),
        undefined,
        allowIndentless,
      );
    }
    const hasProperties =
      properties.anchor !== undefined || properties.tag !== undefined;
    return this.parseBlockNodeAt(
      this.pos,
      properties,
      depth,
      blockIndent,
      keyMode,
      entryColumn,
      hasProperties ? properties : undefined,
      allowIndentless,
    );
  }

  private parseBlockNodeAt(
    position: number,
    properties: Properties,
    depth: number,
    blockIndent: number,
    keyMode = false,
    entryColumn = -1,
    keyProperties?: Properties,
    allowIndentless = false,
  ): YAMLValue {
    this.pos = position;
    const indent = this.columnAt(this.pos);
    const column = entryColumn < 0 ? indent : entryColumn;
    if (this.isSeqEntry())
      return this.parseBlockSequence(column, properties, depth);
    if (this.isExplicitKey())
      return this.parseBlockMapping(column, properties, depth);
    if (this.detectImplicitMapping())
      return this.parseBlockMapping(
        column,
        keyProperties === undefined ? properties : {},
        depth,
        keyProperties,
      );
    return this.parseBlockInlineNode(
      properties,
      blockIndent,
      depth,
      keyMode,
      true,
      allowIndentless,
    );
  }

  private finishNull(properties: Properties): YAMLValue {
    const value =
      properties.tag === undefined
        ? this.emptyValue()
        : this.applyScalarTag("", true, properties.tag);
    this.registerAnchor(properties, value);
    return value;
  }

  private parseBlockInlineNode(
    properties: Properties,
    blockIndent: number,
    depth: number,
    keyMode: boolean,
    finish = true,
    allowIndentless = false,
  ): YAMLValue {
    this.enterDepth(depth);
    if (this.peek() === "&" || this.peek() === "!") {
      const more = this.parseProperties(false);
      properties = this.mergeProperties(properties, more);
      this.skipSpaces();
    }
    if (this.eof() || this.peek() === "\n" || this.peek() === "#") {
      if (this.peek() === "#") this.skipComment();
      if (this.peek() === "\n") this.pos++;
      this.skipBlockTrivia();
      if (this.eof() || this.atDocumentBoundary())
        return this.finishNull(properties);
      const column = this.columnAt(this.pos);
      if (column > blockIndent)
        return this.parseBlockNodeAt(
          this.pos,
          properties,
          depth,
          blockIndent,
          keyMode,
          this.columnAt(this.pos),
        );
      if (allowIndentless && column === blockIndent && this.isSeqEntry())
        return this.parseBlockSequence(column, properties, depth + 1);
      return this.finishNull(properties);
    }
    const ch = this.peek();
    let value: YAMLValue;
    if (ch === "[") {
      const previousIndent = this.flowIndent;
      this.flowIndent = Math.max(previousIndent, blockIndent);
      try {
        value = this.parseFlowSequence(properties, depth + 1);
      } finally {
        this.flowIndent = previousIndent;
      }
      if (finish) this.endInlineNode(!keyMode, keyMode);
    } else if (ch === "{") {
      const previousIndent = this.flowIndent;
      this.flowIndent = Math.max(previousIndent, blockIndent);
      try {
        value = this.parseFlowMapping(properties, depth + 1);
      } finally {
        this.flowIndent = previousIndent;
      }
      if (finish) this.endInlineNode(!keyMode, keyMode);
    } else if (ch === '"' || ch === "'") {
      const raw = this.scanQuoted(ch, false, blockIndent);
      value = this.applyScalarTag(raw, false, properties.tag);
      this.registerAnchor(properties, value);
      if (finish) this.endInlineNode(!keyMode, keyMode);
    } else if (ch === "|" || ch === ">") {
      value = this.parseBlockScalar(blockIndent, properties);
    } else if (ch === "*") {
      this.rejectAliasProperties(properties);
      value = this.resolveAlias();
      this.registerAnchor(properties, value);
      if (finish) this.endInlineNode(!keyMode, keyMode);
    } else {
      this.rejectNodeTabIndentation(blockIndent);
      const raw = this.scanBlockPlain(blockIndent, keyMode);
      value = this.applyScalarTag(raw, true, properties.tag);
      this.registerAnchor(properties, value);
      if (finish) this.endInlineNode(!keyMode, keyMode);
    }
    return value;
  }

  private parseBlockSequence(
    indent: number,
    properties: Properties,
    depth: number,
  ): YAMLValue[] {
    this.rejectTabIndentation();
    this.rejectCompactTabIndentation();
    const items: YAMLValue[] = [];
    this.registerAnchor(properties, items);
    while (true) {
      this.skipBlockTrivia();
      if (this.eof() || this.atDocumentBoundary()) break;
      const column = this.columnAt(this.pos);
      if (column < indent) break;
      if (column > indent) this.fail("Unexpected indentation");
      if (!this.isSeqEntry()) break;

      this.pos++;
      this.skipSpaces();
      if (this.peek() === "#") this.skipComment();
      let item: YAMLValue;
      if (this.eof() || this.peek() === "\n") {
        if (this.peek() === "\n") this.pos++;
        this.skipBlockTrivia();
        if (
          !this.eof() &&
          !this.atDocumentBoundary() &&
          this.columnAt(this.pos) > indent
        )
          item = this.parseBlockNode(indent, depth + 1);
        else item = this.emptyValue();
      } else {
        item = this.parseBlockNode(indent, depth + 1);
      }
      items.push(item);
    }
    this.applyCollectionTag(properties.tag, items, "seq");
    return items;
  }

  private parseBlockMapping(
    indent: number,
    properties: Properties,
    depth: number,
    firstKeyProperties?: Properties,
  ): Record<string, YAMLValue> {
    this.rejectTabIndentation();
    this.rejectCompactTabIndentation();
    const record: Record<string, YAMLValue> = {};
    this.registerAnchor(properties, record);
    const merges: YAMLValue[] = [];
    let firstEntry = true;

    while (true) {
      this.skipBlockTrivia();
      if (this.eof() || this.atDocumentBoundary()) break;
      const column = this.columnAt(this.pos);
      if (column < indent) break;
      if (column > indent && !(firstEntry && firstKeyProperties !== undefined))
        this.fail("Invalid indentation");
      firstEntry = false;
      if (this.isSeqEntry()) break;

      if (this.isExplicitKey()) {
        this.pos++;
        this.skipSpaces();
        let key: YAMLValue = this.emptyValue();
        let value: YAMLValue = this.emptyValue();
        const keyLine = this.lineIndexOf(this.pos);

        if (this.eof() || this.peek() === "\n" || this.peek() === "#") {
          if (this.peek() === "#") this.skipComment();
          if (this.peek() === "\n") this.pos++;
          this.skipBlockTrivia();
          if (!this.eof() && !this.atDocumentBoundary()) {
            const column = this.columnAt(this.pos);
            if (column > indent) key = this.parseBlockNode(indent, depth + 1);
            else if (column === indent && this.isSeqEntry())
              key = this.parseBlockSequence(indent, {}, depth + 1);
          }
        } else {
          key = this.parseBlockNode(indent, depth + 1, true);
          if (this.lineIndexOf(this.pos) === keyLine) {
            this.skipSpaces();
            if (this.peek() === ":" && this.isBlockColonSeparator()) {
              this.pos++;
              value = this.parseMappingValue(indent, depth + 1, true);
              this.addEntry(record, { value: key, merge: false }, value);
              continue;
            }
            if (this.peek() === "#") this.skipComment();
            if (!this.eof()) {
              if (this.peek() !== "\n")
                this.fail("Expected ':' after explicit key");
              this.pos++;
            }
            this.skipBlockTrivia();
          }
        }
        this.skipBlockTrivia();

        this.skipSpaces();
        if (
          !this.eof() &&
          this.columnAt(this.pos) === indent &&
          this.peek() === ":" &&
          this.isBlockColonSeparator()
        ) {
          this.pos++;
          value = this.parseMappingValue(indent, depth + 1, true);
        }
        this.addEntry(record, { value: key, merge: false }, value);
        continue;
      }

      if (!this.detectImplicitMapping()) this.fail("Expected a mapping key");
      const keyInfo = this.parseBlockKey(indent, depth + 1, firstKeyProperties);
      firstKeyProperties = undefined;
      this.skipSpaces();
      if (!(this.peek() === ":" && this.isBlockColonSeparator()))
        this.fail("Expected ':'");
      this.pos++;
      const value = this.parseMappingValue(indent, depth + 1);
      if (keyInfo.merge) merges.push(value);
      else this.addEntry(record, keyInfo, value);
    }

    this.applyMerges(record, merges);
    this.applyCollectionTag(properties.tag, record, "map");
    return record;
  }

  private parseMappingValue(
    indent: number,
    depth: number,
    allowSequence = false,
  ): YAMLValue {
    this.skipSpaces();
    if (this.peek() === "#") this.skipComment();
    if (this.eof() || this.peek() === "\n") {
      if (this.peek() === "\n") this.pos++;
      this.skipBlockTrivia();
      if (this.eof() || this.atDocumentBoundary()) return this.emptyValue();
      const column = this.columnAt(this.pos);
      if (column > indent)
        return this.parseBlockNode(indent, depth + 1, false, true);
      if (column === indent && this.isSeqEntry())
        return this.parseBlockSequence(indent, {}, depth + 1);
      return this.emptyValue();
    }
    if (allowSequence) {
      if (this.isSeqEntry())
        return this.parseBlockSequence(this.columnAt(this.pos), {}, depth + 1);
      if (this.detectImplicitMapping())
        return this.parseBlockMapping(this.columnAt(this.pos), {}, depth + 1);
    }
    return this.parseBlockInlineNode({}, indent, depth + 1, false, true, true);
  }

  private parseBlockKey(
    indent: number,
    depth: number,
    initialProperties?: Properties,
  ): KeyInfo {
    const properties = this.mergeProperties(
      initialProperties ?? {},
      this.parseProperties(false),
    );
    this.skipSpaces();
    const ch = this.peek();
    let rawPlain: string | undefined;
    let value: YAMLValue;

    if (ch === '"' || ch === "'") {
      value = this.applyScalarTag(
        this.scanQuoted(ch, true, indent),
        false,
        properties.tag,
      );
    } else if (ch === "[" || ch === "{") {
      const previousIndent = this.flowIndent;
      this.flowIndent = Math.max(previousIndent, indent);
      try {
        value =
          ch === "["
            ? this.parseFlowSequence(properties, depth)
            : this.parseFlowMapping(properties, depth);
      } finally {
        this.flowIndent = previousIndent;
      }
      properties.anchor = undefined;
      properties.tag = undefined;
    } else if (ch === "*") {
      this.rejectAliasProperties(properties);
      value = this.resolveAlias();
    } else {
      const start = this.pos;
      while (!this.eof() && this.peek() !== "\n") {
        if (this.peek() === ":" && this.isBlockColonSeparator()) break;
        if (
          this.peek() === "#" &&
          (this.pos === start || this.isSep(this.peek(-1)))
        )
          this.fail("Expected ':' in mapping key");
        this.pos++;
      }
      if (this.peek() !== ":" || !this.isBlockColonSeparator())
        this.fail("Expected ':' in mapping key");
      rawPlain = this.text.slice(start, this.pos).replace(/[ \t]+$/, "");
      value = this.applyScalarTag(rawPlain, true, properties.tag);
    }

    this.registerAnchor(properties, value);
    const merge =
      properties.tag === CORE + "merge" ||
      ((properties.tag === undefined || properties.tag === "!") &&
        rawPlain === "<<");
    void indent;
    return { value, merge };
  }

  private addEntry(
    record: Record<string, YAMLValue>,
    keyInfo: KeyInfo,
    value: YAMLValue,
  ): void {
    const key = this.keyToString(keyInfo.value);
    if (this.duplicateKeys === "error" && Object.hasOwn(record, key))
      this.fail(`Duplicate mapping key '${key}'`);
    setEntry(record, key, value);
  }

  private keyToString(value: YAMLValue): string {
    if (typeof value === "string") return value;
    if (value === null) return "null";
    if (typeof value === "boolean" || typeof value === "number")
      return String(value);
    if (value instanceof Uint8Array)
      return Buffer.from(value).toString("base64");
    if (this.canonicalKeys) return this.canonicalKey(value, new Set());
    try {
      return JSON.stringify(value);
    } catch {
      this.fail("Unsupported recursive complex mapping key");
    }
  }

  private canonicalKey(value: YAMLValue, seen: Set<object>): string {
    if (value === null) return "null";
    if (typeof value === "string") return JSON.stringify(value);
    if (typeof value === "boolean" || typeof value === "number")
      return String(value);
    if (value instanceof Uint8Array)
      return `!!binary ${Buffer.from(value).toString("base64")}`;
    if (seen.has(value)) this.fail("Recursive complex mapping key");
    seen.add(value);
    try {
      if (Array.isArray(value))
        return `[${value.map((item) => this.canonicalKey(item, seen)).join(",")}]`;
      const entries = Object.keys(value)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${this.canonicalKey(
              (value as Record<string, YAMLValue>)[key],
              seen,
            )}`,
        );
      return `{${entries.join(",")}}`;
    } finally {
      seen.delete(value);
    }
  }

  private applyMerges(
    record: Record<string, YAMLValue>,
    merges: YAMLValue[],
  ): void {
    for (const merge of merges) this.mergeInto(record, merge);
  }

  private mergeInto(record: Record<string, YAMLValue>, value: YAMLValue): void {
    if (Array.isArray(value)) {
      for (const item of value) this.mergeInto(record, item);
      return;
    }
    if (
      value !== null &&
      typeof value === "object" &&
      !(value instanceof Uint8Array)
    ) {
      for (const [key, item] of Object.entries(value))
        if (!Object.hasOwn(record, key)) setEntry(record, key, item);
      return;
    }
    this.fail("Merge value must be a mapping or a sequence of mappings");
  }

  /** Look ahead to decide whether the current line starts a block mapping. */
  private detectImplicitMapping(): boolean {
    if (this.eof() || this.peek() === "\n") return false;
    if (this.isSeqEntry() || this.isExplicitKey()) return false;
    if (this.peek() === "|" || this.peek() === ">") return false;
    if (this.atDocumentBoundary()) return false;

    let index = this.skipPropertiesLookahead(this.pos);
    if (index < 0) return false;
    const ch = this.text[index];
    if (ch === '"' || ch === "'") {
      index = this.skipQuotedLookahead(index, ch);
      if (index < 0) return false;
      index = this.skipInlineSpaces(index);
      return this.isColonAt(index);
    }
    if (ch === "[" || ch === "{") {
      index = this.skipFlowLookahead(index);
      if (index < 0) return false;
      index = this.skipInlineSpaces(index);
      return this.isColonAt(index);
    }
    if (ch === "*") {
      index = this.skipNameLookahead(index + 1);
      index = this.skipInlineSpaces(index);
      return this.isColonAt(index);
    }
    return this.plainLineHasKeyColon(index);
  }

  private skipPropertiesLookahead(index: number): number {
    while (true) {
      index = this.skipInlineSpaces(index);
      const ch = this.text[index];
      if (ch === "&" || ch === "*") {
        index++;
        index = this.skipNameLookahead(index);
      } else if (ch === "!") {
        index++;
        if (this.text[index] === "<") {
          const end = this.text.indexOf(">", index + 1);
          if (end < 0) return -1;
          index = end + 1;
        } else {
          while (index < this.text.length) {
            const c = this.text[index];
            if (
              c === " " ||
              c === "\t" ||
              c === "\n" ||
              this.isFlowIndicator(c)
            )
              break;
            index++;
          }
        }
      } else {
        return index;
      }
      if (this.text[index] === "\n") return -1;
    }
  }

  private skipNameLookahead(index: number): number {
    while (index < this.text.length) {
      const ch = this.text[index];
      if (ch === " " || ch === "\t" || ch === "\n" || this.isFlowIndicator(ch))
        break;
      index++;
    }
    return index;
  }

  private skipInlineSpaces(index: number): number {
    while (this.text[index] === " " || this.text[index] === "\t") index++;
    return index;
  }

  private isColonAt(index: number): boolean {
    if (this.text[index] !== ":") return false;
    const next = this.text[index + 1];
    return next === undefined || next === "\n" || next === " " || next === "\t";
  }

  private skipQuotedLookahead(index: number, quote: string): number {
    index++;
    while (index < this.text.length) {
      const ch = this.text[index];
      if (ch === "\n") return -1;
      if (quote === "'") {
        if (ch === "'") {
          if (this.text[index + 1] === "'") {
            index += 2;
            continue;
          }
          return index + 1;
        }
        index++;
      } else {
        if (ch === "\\") {
          index += 2;
          continue;
        }
        if (ch === '"') return index + 1;
        index++;
      }
    }
    return -1;
  }

  private skipFlowLookahead(index: number): number {
    let depth = 0;
    while (index < this.text.length) {
      const ch = this.text[index];
      if (ch === "\n") return -1;
      if (ch === '"' || ch === "'") {
        index = this.skipQuotedLookahead(index, ch);
        if (index < 0) return -1;
        continue;
      }
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) return index + 1;
      }
      index++;
    }
    return -1;
  }

  private plainLineHasKeyColon(index: number): boolean {
    let separated = false;
    while (index < this.text.length) {
      const ch = this.text[index];
      if (ch === "\n") return false;
      if (
        ch === "#" &&
        (index === 0 || separated || this.text[index - 1] === " ")
      )
        return false;
      if (ch === ":" && this.isColonAt(index)) return true;
      separated = ch === " " || ch === "\t";
      index++;
    }
    return false;
  }

  // --- block scalars --------------------------------------------------

  private scanBlockPlain(minIndent: number, keyMode: boolean): string {
    const first = this.peek();
    if (
      first === "" ||
      first === "," ||
      first === "[" ||
      first === "]" ||
      first === "{" ||
      first === "}" ||
      first === "%" ||
      first === "@" ||
      first === "`" ||
      first === "&" ||
      first === "*" ||
      first === "!" ||
      first === "|" ||
      first === ">" ||
      first === "#"
    )
      this.fail("Invalid plain scalar");
    if (
      (first === "-" || first === "?" || first === ":") &&
      (this.isSep(this.peek(1)) || this.peek(1) === "\n" || this.peek(1) === "")
    )
      this.fail("Invalid plain scalar");

    const start = this.pos;
    let line = "";
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === "\n") break;
      if (ch === "#" && (this.pos === start || this.isSep(this.peek(-1))))
        break;
      if (ch === ":" && this.isBlockColonSeparator()) {
        if (keyMode) break;
        this.fail("Mapping values are not allowed here");
      }
      line += ch;
      this.pos++;
    }
    line = line.replace(/[ \t]+$/, "");

    const limit = minIndent;
    while (!this.eof()) {
      if (this.peek() === "#") break;
      if (this.peek() !== "\n") break;
      const breakPos = this.pos;
      this.pos++;
      let blanks = 0;
      while (true) {
        let ahead = this.pos;
        while (this.text[ahead] === " " || this.text[ahead] === "\t") ahead++;
        if (this.text[ahead] === "\n") {
          blanks++;
          this.pos = ahead + 1;
          continue;
        }
        this.pos = ahead;
        break;
      }
      if (this.eof() || this.atDocumentBoundary()) {
        this.pos = breakPos;
        break;
      }
      if (this.columnAt(this.pos) <= limit) {
        this.pos = breakPos;
        break;
      }
      if (this.peek() === "#") {
        this.pos = breakPos;
        break;
      }

      let chunk = "";
      while (!this.eof()) {
        const ch = this.peek();
        if (ch === "\n") break;
        if (
          ch === "#" &&
          (chunk.length > 0 ? this.isSep(this.peek(-1)) : false)
        )
          break;
        if (ch === ":" && this.isBlockColonSeparator())
          this.fail("Mapping values are not allowed here");
        chunk += ch;
        this.pos++;
      }
      chunk = chunk.replace(/[ \t]+$/, "");
      line += (blanks > 0 ? "\n".repeat(blanks) : " ") + chunk;
      if (this.peek() === "#") break;
    }
    return line;
  }

  private scanQuoted(
    quote: string,
    singleLine: boolean,
    minIndent: number,
  ): string {
    this.pos++;
    let out = "";
    let trailingWhitespace = -1;
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === quote) {
        if (quote === "'" && this.peek(1) === "'") {
          out += "'";
          trailingWhitespace = -1;
          this.pos += 2;
          continue;
        }
        this.pos++;
        return out;
      }
      if (ch === "\n") {
        if (singleLine) this.fail("Implicit key cannot span lines");
        if (trailingWhitespace >= 0) {
          out = out.slice(0, trailingWhitespace);
          trailingWhitespace = -1;
        }
        out += this.foldQuotedBreak();
        if (this.atDocStart() || this.atDocEnd())
          this.fail("Document marker inside a quoted scalar");
        if (!this.eof() && this.columnAt(this.pos) <= minIndent)
          this.fail("Invalid indentation in a quoted scalar");
        if (!this.eof()) {
          const lineStart = this.lineStarts[this.lineIndexOf(this.pos)];
          let spaces = 0;
          while (this.text[lineStart + spaces] === " ") spaces++;
          if (this.text[lineStart + spaces] === "\t") {
            let ahead = lineStart + spaces;
            while (this.text[ahead] === " " || this.text[ahead] === "\t")
              ahead++;
            if (
              this.text[ahead] !== "\n" &&
              ahead < this.text.length &&
              spaces <= minIndent
            )
              this.fail("Tabs cannot be used for indentation");
          }
        }
        continue;
      }
      if (quote === '"' && ch === "\\") {
        this.pos++;
        const escape = this.peek();
        if (escape === "\n") {
          this.pos++;
          while (this.peek() === " " || this.peek() === "\t") this.pos++;
          trailingWhitespace = -1;
          continue;
        }
        out += this.readDoubleEscape();
        trailingWhitespace = -1;
        continue;
      }
      if (ch === " " || ch === "\t") {
        if (trailingWhitespace < 0) trailingWhitespace = out.length;
      } else {
        trailingWhitespace = -1;
      }
      out += ch;
      this.pos++;
    }
    this.fail("Unterminated quoted scalar");
  }

  private readDoubleEscape(): string {
    const escape = this.peek();
    if (escape === "x" || escape === "u" || escape === "U") {
      this.pos++;
      const length = escape === "x" ? 2 : escape === "u" ? 4 : 8;
      const hex = this.text.slice(this.pos, this.pos + length);
      if (hex.length !== length || !/^[0-9a-fA-F]+$/.test(hex))
        this.fail(`Expected ${length} hexadecimal digits`);
      const code = Number.parseInt(hex, 16);
      this.pos += length;
      if (code > 0x10ffff) this.fail("Unicode escape is out of range");
      return String.fromCodePoint(code);
    }
    if (Object.hasOwn(doubles, escape)) {
      this.pos++;
      return doubles[escape];
    }
    this.fail(`Invalid escape sequence '\\${escape}'`);
  }

  private foldQuotedBreak(): string {
    this.pos++;
    let blanks = 0;
    while (true) {
      let ahead = this.pos;
      while (this.text[ahead] === " " || this.text[ahead] === "\t") ahead++;
      if (this.text[ahead] === "\n") {
        blanks++;
        this.pos = ahead + 1;
        continue;
      }
      this.pos = ahead;
      break;
    }
    return blanks === 0 ? " " : "\n".repeat(blanks);
  }

  private parseBlockScalar(
    parentIndent: number,
    properties: Properties,
  ): YAMLValue {
    this.rejectNodeTabIndentation(parentIndent);
    const style = this.peek();
    this.pos++;
    let chomp: "clip" | "strip" | "keep" = "clip";
    let indicator: number | undefined;
    while (!this.eof()) {
      const ch = this.peek();
      if (this.isSep(ch) || ch === "\n" || ch === "#") break;
      if (ch === "+") chomp = "keep";
      else if (ch === "-") chomp = "strip";
      else if (ch >= "1" && ch <= "9") {
        if (indicator !== undefined)
          this.fail("Duplicate indentation indicator");
        indicator = Number(ch);
      } else this.fail("Invalid block scalar header");
      this.pos++;
    }
    this.skipSpaces();
    if (this.peek() === "#") this.skipComment();
    if (!this.eof()) {
      if (this.peek() !== "\n") this.fail("Invalid block scalar header");
      this.pos++;
    }

    const containerIndent = parentIndent;
    let contentIndent =
      indicator === undefined
        ? undefined
        : Math.max(parentIndent, 0) + indicator;
    const lines: string[] = [];
    const more: boolean[] = [];
    let leadingBlankIndents: number[] | undefined =
      contentIndent === undefined ? [] : undefined;

    while (true) {
      const lineStart = this.pos;
      let spaces = 0;
      while (this.peek() === " ") {
        this.pos++;
        spaces++;
      }
      if (
        this.peek() === "\t" &&
        (contentIndent === undefined
          ? spaces <= containerIndent
          : spaces < contentIndent)
      )
        this.fail("Tabs cannot be used for indentation");
      if (this.peek() === "\n") {
        if (contentIndent === undefined) {
          leadingBlankIndents!.push(spaces);
          lines.push("");
        } else if (spaces > contentIndent) {
          lines.push(" ".repeat(spaces - contentIndent));
        } else {
          lines.push("");
        }
        more.push(false);
        this.pos++;
        continue;
      }
      if (this.eof()) break;
      if (contentIndent === undefined) {
        if (spaces <= containerIndent) {
          this.pos = lineStart;
          break;
        }
        contentIndent = spaces;
        for (const indent of leadingBlankIndents ?? [])
          if (indent > contentIndent)
            this.fail(
              "Leading empty lines cannot be more indented than content",
            );
        leadingBlankIndents = undefined;
      }
      if (spaces < contentIndent) {
        this.pos = lineStart;
        break;
      }
      const content = this.text.slice(
        lineStart + contentIndent,
        this.lineEnd(),
      );
      lines.push(content);
      more.push(content.startsWith(" ") || content.startsWith("\t"));
      this.pos = this.lineEnd();
      if (this.peek() === "\n") this.pos++;
    }

    let body: string;
    if (style === "|") {
      body = lines.join("\n");
      if (lines.length > 0) body += "\n";
    } else {
      body = this.foldBlockLines(lines, more);
      if (lines.some((line) => line !== "")) body += "\n";
    }
    body = this.chompBlock(body, chomp);

    const value = this.applyScalarTag(body, false, properties.tag);
    this.registerAnchor(properties, value);
    this.skipBlockTrivia();
    return value;
  }

  private lineEnd(): number {
    const end = this.text.indexOf("\n", this.pos);
    return end < 0 ? this.text.length : end;
  }

  private foldBlockLines(lines: string[], more: boolean[]): string {
    let out = "";
    let index = 0;
    while (index < lines.length && lines[index] === "") {
      out += "\n";
      index++;
    }

    let previousIndex = -1;
    let previousMore = false;
    for (; index < lines.length; index++) {
      const line = lines[index];
      if (line === "") continue;
      if (previousIndex >= 0) {
        const empties = index - previousIndex - 1;
        if (previousMore || more[index]) out += "\n".repeat(empties + 1);
        else if (empties === 0) out += " ";
        else out += "\n".repeat(empties);
      }
      out += line;
      previousIndex = index;
      previousMore = more[index];
    }

    if (previousIndex >= 0)
      out += "\n".repeat(lines.length - previousIndex - 1);
    return out;
  }

  private chompBlock(body: string, chomp: "clip" | "strip" | "keep"): string {
    if (chomp === "keep") return body;
    const stripped = body.replace(/\n+$/, "");
    if (chomp === "strip") return stripped;
    return stripped === "" ? "" : stripped + "\n";
  }

  // --- flow structure -------------------------------------------------

  private parseFlowSequence(
    properties: Properties,
    depth: number,
  ): YAMLValue[] {
    this.enterDepth(depth);
    const items: YAMLValue[] = [];
    this.registerAnchor(properties, items);
    this.pos++;
    while (true) {
      this.skipFlowWhitespace();
      if (this.peek() === "]") {
        this.pos++;
        break;
      }
      if (this.eof()) this.fail("Unterminated flow sequence");
      if (this.peek() === ",") this.fail("Empty flow sequence entry");

      let explicit = false;
      if (
        this.peek() === "?" &&
        (this.isSep(this.peek(1)) ||
          this.peek(1) === "\n" ||
          this.isFlowIndicator(this.peek(1)))
      ) {
        this.pos++;
        explicit = true;
        this.skipFlowWhitespace();
      }

      let item: YAMLValue;
      if (this.peek() === ":" && this.isColonSeparator()) {
        item = this.emptyValue();
      } else {
        item = this.parseFlowNode(depth + 1);
      }
      const beforeColon = this.pos;
      this.skipFlowWhitespace();
      const newlineBeforeColon = this.text
        .slice(beforeColon, this.pos)
        .includes("\n");
      if (this.peek() === ":") {
        if (!explicit && (newlineBeforeColon || this.flowPlainMultiline))
          this.fail("Implicit key cannot span lines in a flow sequence");
        this.pos++;
        this.skipFlowWhitespace();
        let value: YAMLValue = this.emptyValue();
        if (this.peek() !== "," && this.peek() !== "]")
          value = this.parseFlowNode(depth + 1);
        const key = this.keyToString(item);
        const pair: Record<string, YAMLValue> = {};
        setEntry(pair, key, value);
        item = pair;
        this.skipFlowWhitespace();
      } else if (explicit) {
        this.fail("Expected ':' after explicit flow sequence key");
      }

      items.push(item);
      this.skipFlowWhitespace();
      if (this.peek() === ",") {
        this.pos++;
        this.skipFlowWhitespace();
        if (this.peek() === "]") {
          this.pos++;
          break;
        }
        continue;
      }
      if (this.peek() === "]") {
        this.pos++;
        break;
      }
      this.fail("Expected ',' or ']' in flow sequence");
    }
    this.applyCollectionTag(properties.tag, items, "seq");
    return items;
  }

  private parseFlowMapping(
    properties: Properties,
    depth: number,
  ): Record<string, YAMLValue> {
    this.enterDepth(depth);
    const record: Record<string, YAMLValue> = {};
    this.registerAnchor(properties, record);
    const merges: YAMLValue[] = [];
    this.pos++;
    while (true) {
      this.skipFlowWhitespace();
      if (this.peek() === "}") {
        this.pos++;
        break;
      }
      if (this.eof()) this.fail("Unterminated flow mapping");
      if (this.peek() === ",") this.fail("Empty flow mapping entry");

      if (
        this.peek() === "?" &&
        (this.isSep(this.peek(1)) ||
          this.peek(1) === "\n" ||
          this.isFlowIndicator(this.peek(1)))
      ) {
        this.pos++;
        this.skipFlowWhitespace();
      }

      let keyInfo: KeyInfo;
      if (
        this.peek() === "}" ||
        this.peek() === "," ||
        (this.peek() === ":" && this.isColonSeparator())
      )
        keyInfo = { value: this.emptyValue(), merge: false };
      else keyInfo = this.parseFlowKey(depth + 1);
      this.skipFlowWhitespace();
      let value: YAMLValue = this.emptyValue();
      if (this.peek() === ":") {
        this.pos++;
        this.skipFlowWhitespace();
        if (this.peek() !== "," && this.peek() !== "}")
          value = this.parseFlowNode(depth + 1);
        this.skipFlowWhitespace();
      }

      if (keyInfo.merge) merges.push(value);
      else this.addEntry(record, keyInfo, value);

      if (this.peek() === ",") {
        this.pos++;
        continue;
      }
      if (this.peek() === "}") {
        this.pos++;
        break;
      }
      this.fail("Expected ',' or '}' in flow mapping");
    }
    this.applyMerges(record, merges);
    this.applyCollectionTag(properties.tag, record, "map");
    return record;
  }

  private parseFlowNode(depth: number): YAMLValue {
    this.enterDepth(depth);
    this.flowPlainMultiline = false;
    this.skipFlowWhitespace();
    const properties = this.parseProperties(true);
    this.skipFlowWhitespace();
    const ch = this.peek();
    if (ch === "[") return this.parseFlowSequence(properties, depth + 1);
    if (ch === "{") return this.parseFlowMapping(properties, depth + 1);
    if (ch === '"' || ch === "'") {
      const value = this.applyScalarTag(
        this.scanQuoted(ch, false, this.flowIndent),
        false,
        properties.tag,
      );
      this.registerAnchor(properties, value);
      return value;
    }
    if (ch === "*") {
      this.rejectAliasProperties(properties);
      const value = this.resolveAlias();
      this.registerAnchor(properties, value);
      return value;
    }
    if (
      ch === "" ||
      ch === "," ||
      ch === "]" ||
      ch === "}" ||
      (ch === ":" && this.isColonSeparator())
    ) {
      if (properties.tag === undefined && properties.anchor === undefined)
        this.fail("Expected a flow node");
      return this.finishNull(properties);
    }
    const raw = this.scanFlowPlain();
    const value = this.applyScalarTag(raw, true, properties.tag);
    this.registerAnchor(properties, value);
    return value;
  }

  private parseFlowKey(depth: number): KeyInfo {
    this.enterDepth(depth);
    const properties = this.parseProperties(true);
    this.skipFlowWhitespace();
    const ch = this.peek();
    let rawPlain: string | undefined;
    let value: YAMLValue;
    if (ch === '"' || ch === "'") {
      value = this.applyScalarTag(
        this.scanQuoted(ch, false, this.flowIndent),
        false,
        properties.tag,
      );
    } else if (ch === "[" || ch === "{") {
      value =
        ch === "["
          ? this.parseFlowSequence(properties, depth + 1)
          : this.parseFlowMapping(properties, depth + 1);
      properties.anchor = undefined;
      properties.tag = undefined;
    } else if (ch === "*") {
      this.rejectAliasProperties(properties);
      value = this.resolveAlias();
    } else if (
      ch === "" ||
      ch === "," ||
      ch === "]" ||
      ch === "}" ||
      (ch === ":" && this.isColonSeparator())
    ) {
      if (properties.tag === undefined && properties.anchor === undefined)
        this.fail("Expected a flow mapping key");
      value = this.applyScalarTag("", true, properties.tag);
    } else {
      rawPlain = this.scanFlowPlain();
      value = this.applyScalarTag(rawPlain, true, properties.tag);
    }
    this.registerAnchor(properties, value);
    const merge =
      properties.tag === CORE + "merge" ||
      ((properties.tag === undefined || properties.tag === "!") &&
        rawPlain === "<<");
    return { value, merge };
  }

  private scanFlowPlain(): string {
    this.flowPlainMultiline = false;
    const first = this.peek();
    if (
      first === "" ||
      first === "," ||
      first === "[" ||
      first === "]" ||
      first === "{" ||
      first === "}" ||
      first === "#" ||
      first === "&" ||
      first === "*" ||
      first === "!" ||
      first === "|" ||
      first === ">" ||
      first === "%" ||
      first === "@" ||
      first === "`"
    )
      this.fail("Invalid plain scalar in flow context");
    if (first === ":" && this.isColonSeparator())
      this.fail("Invalid plain scalar in flow context");
    if (
      first === "-" &&
      (this.peek(1) === "" ||
        this.peek(1) === "\n" ||
        this.isSep(this.peek(1)) ||
        this.isFlowIndicator(this.peek(1)))
    )
      this.fail("Invalid plain scalar in flow context");

    let line = "";
    while (!this.eof()) {
      const ch = this.peek();
      if (this.isFlowIndicator(ch)) break;
      if (ch === ":" && this.isColonSeparator()) break;
      if (ch === "#" && (line.length === 0 || this.isSep(this.peek(-1)))) break;
      if (ch === "\n") break;
      line += ch;
      this.pos++;
    }
    line = line.replace(/[ \t]+$/, "");

    while (!this.eof() && this.peek() === "\n") {
      this.flowPlainMultiline = true;
      this.pos++;
      let blanks = 0;
      while (true) {
        let ahead = this.pos;
        while (this.text[ahead] === " " || this.text[ahead] === "\t") ahead++;
        if (this.text[ahead] === "\n") {
          blanks++;
          this.pos = ahead + 1;
          continue;
        }
        this.pos = ahead;
        break;
      }
      if (this.eof()) break;
      const ch = this.peek();
      if (
        ch === "," ||
        ch === "]" ||
        ch === "}" ||
        ch === "[" ||
        ch === "{" ||
        ch === "#"
      )
        break;
      let chunk = "";
      while (!this.eof()) {
        const c = this.peek();
        if (this.isFlowIndicator(c)) break;
        if (c === ":" && this.isColonSeparator()) break;
        if (c === "#" && (chunk.length === 0 || this.isSep(this.peek(-1))))
          break;
        if (c === "\n") break;
        chunk += c;
        this.pos++;
      }
      chunk = chunk.replace(/[ \t]+$/, "");
      if (chunk === "") break;
      line += (blanks > 0 ? "\n".repeat(blanks) : " ") + chunk;
    }
    return line;
  }
}

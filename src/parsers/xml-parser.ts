import { ParseError } from "../core/errors.js";
import { setEntry } from "../core/records.js";

export type XMLNode =
  | XMLElement
  | XMLText
  | XMLCData
  | XMLComment
  | XMLProcessingInstruction;

export interface XMLElement {
  type: "element";
  name: string;
  attributes: Record<string, string>;
  children: XMLNode[];
  namespaceURI?: string;
  localName?: string;
  prefix?: string;
  attributeNamespaces?: Record<
    string,
    { namespaceURI: string; localName: string; prefix?: string }
  >;
}

export interface XMLText {
  type: "text";
  value: string;
}

export interface XMLCData {
  type: "cdata";
  value: string;
}

export interface XMLComment {
  type: "comment";
  value: string;
}

export interface XMLProcessingInstruction {
  type: "processing-instruction";
  target: string;
  data: string;
}

export interface XMLDeclaration {
  version: string;
  encoding?: string;
  standalone?: "yes" | "no";
}

export interface XMLDoctype {
  name: string;
  publicId?: string;
  systemId?: string;
  internalSubset?: string;
}

export interface XMLDocument {
  type: "document";
  declaration?: XMLDeclaration;
  doctype?: XMLDoctype;
  children: XMLNode[];
}

export type XMLExternalContent =
  | string
  | Uint8Array
  | { content: string | Uint8Array; systemId?: string }
  | null
  | undefined;

export type XMLExternalResolver = (
  publicId: string | undefined,
  systemId: string,
  baseURI: string,
) => XMLExternalContent;

export interface XMLParseOptions {
  /** Include comment nodes in element children. Defaults to false. */
  preserveComments?: boolean;
  /** Include processing-instruction nodes. Defaults to false. */
  preserveProcessingInstructions?: boolean;
  /** Maximum number of entity expansions. Defaults to 10000. */
  maxEntityExpansions?: number;
  /**
   * Resolve external DTD subsets and external parsed entities. Without a
   * resolver, external resources are never read and references to them fail.
   */
  resolveExternal?: XMLExternalResolver;
  /** Base URI passed to `resolveExternal` for the document. */
  baseURI?: string;
  /**
   * Validate namespace well-formedness (Namespaces in XML 1.0 by default, or
   * `"1.1"` for the 1.1 rules). Namespace declarations are kept as
   * attributes and expanded names are exposed on elements.
   */
  namespaces?: boolean | "1.0" | "1.1";
}

type Origin = "internal" | "external";

type Entity =
  | { kind: "internal"; value: string; origin: Origin }
  | {
      kind: "external";
      publicId?: string;
      systemId: string;
      origin: Origin;
    }
  | {
      kind: "unparsed";
      publicId?: string;
      systemId: string;
      notation?: string;
      origin: Origin;
    };

type ParameterEntity =
  | { internal: string; origin: Origin }
  | {
      external: true;
      publicId?: string;
      systemId: string;
      origin: Origin;
    };

interface Context {
  entities: Map<string, Entity>;
  parameterEntities: Map<string, ParameterEntity>;
  version: "1.0" | "1.1";
  defaults: Map<string, Map<string, string>>;
  expansionStack: string[];
  expansions: number;
  maxEntityExpansions: number;
  externalSubset: boolean;
  hasExternalDeclarations: boolean;
  resolveExternal?: XMLExternalResolver;
  baseURI: string;
  namespaceVersion: "1.0" | "1.1" | null;
  namespaceStack: Array<Map<string, string>>;
  attributeTypes: Map<string, Map<string, boolean>>;
  standalone: boolean;
  internalSubsetHasPERef: boolean;
}

const DEFAULT_MAX_EXPANSIONS = 10000;
const invalidChar =
  /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const nameStart =
  ":A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D" +
  "\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF" +
  "\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}";
const nameChar = nameStart + "\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040";
const namePattern = new RegExp(`[${nameStart}][${nameChar}]*`, "uy");
const nmtokenPattern = new RegExp(`[${nameChar}]+`, "uy");
const pubidChars = /^[\x20\x0D\x0Aa-zA-Z0-9\-'()+,./:=?;!*#@$_%]*$/;
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const ncNameStart = nameStart.replace(/^:/, "");
const ncNameChar = ncNameStart + "\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040";
const ncNamePattern = new RegExp(`^[${ncNameStart}][${ncNameChar}]*$`, "u");
const whitespace = /[ \t\r\n]*/y;
const predefined: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function parseXML(
  input: string,
  options: XMLParseOptions = {},
): XMLElement {
  const document = parseXMLDocument(input, {
    ...options,
    preserveComments: options.preserveComments ?? false,
    preserveProcessingInstructions:
      options.preserveProcessingInstructions ?? false,
  });
  const root = document.children.find(
    (node): node is XMLElement => node.type === "element",
  );
  if (!root) throw new ParseError("XML", "Expected a root element", input, 0);
  return root;
}

export function parseXMLDocument(
  input: string,
  options: XMLParseOptions = {},
): XMLDocument {
  return new XMLParser(input, options, false).parseDocument();
}

export function parseXMLBytes(
  input: Uint8Array,
  options: XMLParseOptions = {},
): XMLElement {
  return parseXML(decodeBytesForAPI(input), options);
}

export function parseXMLDocumentBytes(
  input: Uint8Array,
  options: XMLParseOptions = {},
): XMLDocument {
  return parseXMLDocument(decodeBytesForAPI(input), options);
}

function decodeBytesForAPI(input: Uint8Array): string {
  try {
    return decodeXMLBytes(input);
  } catch (error) {
    throw new ParseError(
      "XML",
      error instanceof Error ? error.message : "Unable to decode XML bytes",
      "",
      0,
    );
  }
}

export function decodeXMLBytes(input: Uint8Array): string {
  let encoding = "utf-8";
  const at = (index: number): number => input[index] ?? -1;
  if (at(0) === 0x00 && at(1) === 0x00 && at(2) === 0xfe && at(3) === 0xff)
    encoding = "utf-32be";
  else if (at(0) === 0xff && at(1) === 0xfe && at(2) === 0x00 && at(3) === 0x00)
    encoding = "utf-32le";
  else if (at(0) === 0xfe && at(1) === 0xff) encoding = "utf-16be";
  else if (at(0) === 0xff && at(1) === 0xfe) encoding = "utf-16le";
  else if (at(0) === 0xef && at(1) === 0xbb && at(2) === 0xbf)
    encoding = "utf-8";
  else if (at(0) === 0x00 && at(1) === 0x3c) encoding = "utf-16be";
  else if (at(0) === 0x3c && at(1) === 0x00) encoding = "utf-16le";
  else if (at(0) === 0x4c && at(1) === 0x6f && at(2) === 0xa7 && at(3) === 0x94)
    throw new Error("EBCDIC encoded XML is not supported");
  else {
    const head = new TextDecoder("iso-8859-1").decode(input.subarray(0, 256));
    const match = /<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._-]+)/.exec(head);
    if (match) encoding = match[1];
  }
  const label = encoding.toLowerCase().replace(/_/g, "-");
  if (label === "iso-8859-1" || label === "latin1" || label === "latin-1") {
    let text = "";
    for (const byte of input) text += String.fromCharCode(byte);
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  }
  if (label === "us-ascii" || label === "ascii") {
    for (const byte of input)
      if (byte > 0x7f)
        throw new Error("A US-ASCII document contains a non-ASCII byte");
    let text = "";
    for (const byte of input) text += String.fromCharCode(byte);
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  }
  try {
    const decoded = new TextDecoder(encoding, { fatal: true }).decode(input);
    return decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  } catch {
    throw new Error(`Unable to decode XML using encoding '${encoding}'`);
  }
}

class XMLParser {
  private readonly text: string;
  private readonly lineStarts: number[];
  private pos = 0;
  private readonly context: Context;
  private readonly preserveComments: boolean;
  private readonly preservePIs: boolean;
  private readonly fragment: boolean;

  constructor(
    input: string,
    options: XMLParseOptions,
    fragment: boolean,
    context?: Context,
  ) {
    this.fragment = fragment;
    const contextVersion = context?.version ?? "1.0";
    this.text = normalize(input, sniffVersion(input, contextVersion));
    this.lineStarts = [0];
    for (let index = 0; index < this.text.length; index++)
      if (this.text[index] === "\n") this.lineStarts.push(index + 1);
    if (!fragment) this.pos = this.text.startsWith("﻿") ? 1 : 0;
    const maxEntityExpansions =
      options.maxEntityExpansions ?? DEFAULT_MAX_EXPANSIONS;
    if (!Number.isInteger(maxEntityExpansions) || maxEntityExpansions < 0)
      throw new RangeError(
        "maxEntityExpansions must be a non-negative integer",
      );
    this.context = context ?? {
      entities: new Map(),
      parameterEntities: new Map(),
      version: "1.0",
      defaults: new Map(),
      expansionStack: [],
      expansions: 0,
      maxEntityExpansions,
      externalSubset: false,
      hasExternalDeclarations: false,
      resolveExternal: options.resolveExternal,
      baseURI: options.baseURI ?? "",
      namespaceVersion:
        options.namespaces === true
          ? "1.0"
          : options.namespaces === "1.1"
            ? "1.1"
            : options.namespaces === "1.0"
              ? "1.0"
              : null,
      namespaceStack: [new Map([["xml", XML_NS]])],
      attributeTypes: new Map(),
      standalone: false,
      internalSubsetHasPERef: false,
    };
    this.preserveComments = options.preserveComments ?? true;
    this.preservePIs = options.preserveProcessingInstructions ?? true;
    if (!fragment) {
      const bad = this.text.search(invalidChar);
      if (bad >= 0) this.fail("Invalid XML character", bad);
    }
  }

  parseDocument(): XMLDocument {
    let declaration: XMLDeclaration | undefined;
    if (
      this.text.startsWith("<?xml", this.pos) &&
      (this.isWhitespace(this.peek(5)) || this.peek(5) === "?")
    )
      declaration = this.parseDeclaration();
    this.enforceVersionCharacters(this.context.version);

    const children = this.parseMisc();
    let doctype: XMLDoctype | undefined;
    if (this.text.startsWith("<!DOCTYPE", this.pos)) {
      doctype = this.parseDoctype();
      children.push(...this.parseMisc());
    }
    if (!this.text.startsWith("<", this.pos))
      this.fail("Expected a root element");
    if (this.text.startsWith("</", this.pos))
      this.fail("Unexpected closing tag");
    const root = this.parseElement();
    children.push(root);
    children.push(...this.parseMisc());
    if (!this.eof()) this.fail("Unexpected content after the root element");
    return { type: "document", declaration, doctype, children };
  }

  /** Parse content until EOF; used for entity replacement text. */
  private parseFragment(): XMLNode[] {
    return this.parseContent(null);
  }

  // --- cursor helpers -------------------------------------------------

  private eof(): boolean {
    return this.pos >= this.text.length;
  }

  private peek(offset = 0): string {
    return this.text[this.pos + offset] ?? "";
  }

  private isWhitespace(ch: string): boolean {
    return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
  }

  private skipWhitespace(): boolean {
    const start = this.pos;
    whitespace.lastIndex = this.pos;
    whitespace.exec(this.text);
    this.pos = whitespace.lastIndex;
    return this.pos > start;
  }

  private requireWhitespace(message: string): void {
    if (!this.skipWhitespace()) this.fail(message);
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

  private fail(message: string, offset = this.pos): never {
    throw new ParseError("XML", message, this.text, offset);
  }

  private readName(): string {
    namePattern.lastIndex = this.pos;
    const match = namePattern.exec(this.text);
    if (!match) this.fail("Expected an XML name");
    this.pos = namePattern.lastIndex;
    return match[0];
  }

  private readQuoted(): string {
    const quote = this.peek();
    if (quote !== '"' && quote !== "'") this.fail("Expected a quoted literal");
    const start = ++this.pos;
    const end = this.text.indexOf(quote, start);
    if (end < 0) this.fail("Unterminated quoted literal");
    this.pos = end + 1;
    return this.text.slice(start, end);
  }

  // --- document-level nodes -------------------------------------------

  private parseDeclaration(): XMLDeclaration {
    this.pos += 5; // <?xml
    const declaration: XMLDeclaration = { version: "1.0" };
    let sawVersion = false;
    let sawEncoding = false;
    let sawStandalone = false;
    while (true) {
      const separated = this.skipWhitespace();
      if (this.text.startsWith("?>", this.pos)) {
        this.pos += 2;
        break;
      }
      if (!separated) this.fail("Expected whitespace in the XML declaration");
      const nameStartPos = this.pos;
      while (/[A-Za-z]/.test(this.peek())) this.pos++;
      const name = this.text.slice(nameStartPos, this.pos);
      if (!name) this.fail("Expected an XML declaration attribute");
      this.skipWhitespace();
      if (this.peek() !== "=") this.fail("Expected '=' in the XML declaration");
      this.pos++;
      this.skipWhitespace();
      const value = this.readQuoted();
      if (name === "version") {
        if (sawVersion) this.fail("Duplicate version in the XML declaration");
        if (!/^1\.[0-9]+$/.test(value))
          this.fail(`Unsupported XML version '${value}'`);
        declaration.version = value;
        this.context.version = value === "1.1" ? "1.1" : "1.0";
        sawVersion = true;
      } else if (!sawVersion) {
        this.fail("version must be the first XML declaration attribute");
      } else if (name === "encoding") {
        if (sawEncoding) this.fail("Duplicate encoding in the XML declaration");
        if (sawStandalone)
          this.fail("encoding must precede standalone in the XML declaration");
        if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(value))
          this.fail(`Invalid encoding name '${value}'`);
        declaration.encoding = value;
        sawEncoding = true;
      } else if (name === "standalone") {
        if (sawStandalone)
          this.fail("Duplicate standalone in the XML declaration");
        if (value !== "yes" && value !== "no")
          this.fail(`Invalid standalone value '${value}'`);
        declaration.standalone = value;
        sawStandalone = true;
      } else {
        this.fail(`Unexpected XML declaration attribute '${name}'`);
      }
    }
    if (!sawVersion) this.fail("The XML declaration requires a version");
    this.context.standalone = declaration.standalone === "yes";
    return declaration;
  }

  private parseMisc(): XMLNode[] {
    const nodes: XMLNode[] = [];
    while (true) {
      this.skipWhitespace();
      if (this.text.startsWith("<!--", this.pos)) {
        const comment = this.parseComment();
        if (this.preserveComments) nodes.push(comment);
        continue;
      }
      if (this.text.startsWith("<?", this.pos)) {
        if (
          this.text.startsWith("<?xml", this.pos) &&
          (this.isWhitespace(this.peek(5)) || this.peek(5) === "?")
        )
          break;
        const instruction = this.parsePI();
        if (this.preservePIs) nodes.push(instruction);
        continue;
      }
      break;
    }
    return nodes;
  }

  private parseComment(): XMLComment {
    this.pos += 4; // <!--
    const start = this.pos;
    const end = this.text.indexOf("--", start);
    if (end < 0) this.fail("Unterminated comment");
    if (this.text[end + 2] !== ">")
      this.fail("Comment cannot contain '--' or end with '-'", end);
    const value = this.text.slice(start, end);
    this.pos = end + 3;
    return { type: "comment", value };
  }

  private parsePI(): XMLProcessingInstruction {
    this.pos += 2; // <?
    const target = this.readName();
    if (target.toLowerCase() === "xml")
      this.fail("The processing-instruction target 'xml' is reserved");
    if (this.context.namespaceVersion !== null && target.includes(":"))
      this.fail(
        "A processing-instruction target cannot contain ':' in namespace-aware mode",
      );
    let data = "";
    if (this.text.startsWith("?>", this.pos)) {
      this.pos += 2;
    } else {
      this.requireWhitespace(
        "Expected whitespace after the processing-instruction target",
      );
      const start = this.pos;
      const end = this.text.indexOf("?>", start);
      if (end < 0) this.fail("Unterminated processing instruction");
      data = this.text.slice(start, end);
      this.pos = end + 2;
    }
    return { type: "processing-instruction", target, data };
  }

  private parseCDATA(): XMLCData {
    this.pos += 9; // <![CDATA[
    const start = this.pos;
    const end = this.text.indexOf("]]>", start);
    if (end < 0) this.fail("Unterminated CDATA section");
    const value = this.text.slice(start, end);
    this.pos = end + 3;
    return { type: "cdata", value };
  }

  // --- elements and content -------------------------------------------

  private parseElement(): XMLElement {
    if (this.peek() !== "<") this.fail("Expected an opening tag");
    this.pos++;
    const name = this.readName();
    const attributes: Record<string, string> = {};
    const element: XMLElement = {
      type: "element",
      name,
      attributes,
      children: [],
    };

    while (true) {
      const separated = this.skipWhitespace();
      if (this.text.startsWith("/>", this.pos)) {
        this.pos += 2;
        this.applyDefaults(name, attributes);
        if (this.context.namespaceVersion !== null) {
          this.enterNamespaces(element);
          this.context.namespaceStack.pop();
        }
        return element;
      }
      if (this.peek() === ">") {
        this.pos++;
        break;
      }
      if (!separated)
        this.fail(
          "Expected whitespace before an attribute or the end of the tag",
        );
      const start = this.pos;
      const attributeName = this.readName();
      if (Object.hasOwn(attributes, attributeName))
        this.fail("Duplicate attribute", start);
      this.skipWhitespace();
      if (this.peek() !== "=") this.fail("Expected '=' after attribute name");
      this.pos++;
      this.skipWhitespace();
      const quote = this.peek();
      if (quote !== '"' && quote !== "'")
        this.fail("Expected a quoted attribute value");
      const valueStart = ++this.pos;
      const end = this.text.indexOf(quote, this.pos);
      if (end < 0) this.fail("Unterminated attribute value");
      const raw = this.text.slice(valueStart, end);
      const lessThan = raw.indexOf("<");
      if (lessThan >= 0)
        this.fail("Unescaped '<' in attribute value", valueStart + lessThan);
      setEntry(
        attributes,
        attributeName,
        this.normalizeAttribute(
          name,
          attributeName,
          this.decodeAttribute(raw, valueStart),
        ),
      );
      this.pos = end + 1;
    }

    this.applyDefaults(name, attributes);
    if (this.context.namespaceVersion !== null) this.enterNamespaces(element);
    try {
      element.children = this.parseContent(name);
    } finally {
      if (this.context.namespaceVersion !== null)
        this.context.namespaceStack.pop();
    }
    return element;
  }

  private enterNamespaces(element: XMLElement): void {
    const parent =
      this.context.namespaceStack[this.context.namespaceStack.length - 1];
    const scope = new Map(parent);
    const version = this.context.namespaceVersion!;
    for (const [name, value] of Object.entries(element.attributes)) {
      if (name === "xmlns") {
        if (value === XML_NS)
          this.fail("The XML namespace cannot be the default namespace");
        if (value === XMLNS_NS)
          this.fail("The xmlns namespace cannot be the default namespace");
        scope.set("", value);
        continue;
      }
      if (!name.startsWith("xmlns:")) continue;
      const prefix = name.slice(6);
      if (!ncNamePattern.test(prefix))
        this.fail(`Invalid namespace prefix '${prefix}'`);
      if (prefix === "xmlns")
        this.fail("The 'xmlns' prefix cannot be declared");
      if (prefix === "xml") {
        if (value !== XML_NS)
          this.fail("The 'xml' prefix must be bound to the XML namespace");
        scope.set(prefix, value);
        continue;
      }
      if (value === XML_NS)
        this.fail("Only the 'xml' prefix may bind to the XML namespace");
      if (value === XMLNS_NS)
        this.fail("A prefix cannot bind to the xmlns namespace");
      if (value === "") {
        if (version === "1.0")
          this.fail("Prefix undeclaration is not allowed in Namespaces 1.0");
        scope.delete(prefix);
      } else {
        scope.set(prefix, value);
      }
    }
    this.context.namespaceStack.push(scope);
    const elementName = this.splitQName(element.name);
    if (elementName.prefix !== undefined) {
      if (elementName.prefix === "xmlns")
        this.fail("The 'xmlns' prefix cannot be used on an element");
      const uri = scope.get(elementName.prefix);
      if (uri === undefined)
        this.fail(`Unbound namespace prefix '${elementName.prefix}'`);
      element.namespaceURI = uri;
    } else {
      const uri = scope.get("");
      if (uri) element.namespaceURI = uri;
    }
    element.localName = elementName.localName;
    if (elementName.prefix !== undefined) element.prefix = elementName.prefix;

    const seen = new Set<string>();
    const namespaces: Record<
      string,
      { namespaceURI: string; localName: string; prefix?: string }
    > = {};
    for (const name of Object.keys(element.attributes)) {
      if (name === "xmlns" || name.startsWith("xmlns:")) continue;
      const qname = this.splitQName(name);
      if (qname.prefix === "xmlns")
        this.fail("The 'xmlns' prefix cannot be used on an attribute");
      let uri = "";
      if (qname.prefix !== undefined) {
        const bound = scope.get(qname.prefix);
        if (bound === undefined)
          this.fail(`Unbound namespace prefix '${qname.prefix}'`);
        uri = bound;
      }
      namespaces[name] = {
        namespaceURI: uri,
        localName: qname.localName,
        prefix: qname.prefix,
      };
      const key = `${uri}\u0000${qname.localName}`;
      if (seen.has(key))
        this.fail(
          `Duplicate attribute '${qname.localName}' with the same expanded name`,
        );
      seen.add(key);
    }
    element.attributeNamespaces = namespaces;
  }

  private splitQName(name: string): { prefix?: string; localName: string } {
    const colon = name.indexOf(":");
    if (colon < 0) {
      if (!ncNamePattern.test(name))
        this.fail(`Invalid namespace name '${name}'`);
      return { localName: name };
    }
    if (
      colon === 0 ||
      colon === name.length - 1 ||
      name.includes(":", colon + 1)
    )
      this.fail(`Invalid qualified name '${name}'`);
    const prefix = name.slice(0, colon);
    const localName = name.slice(colon + 1);
    if (!ncNamePattern.test(prefix) || !ncNamePattern.test(localName))
      this.fail(`Invalid qualified name '${name}'`);
    return { prefix, localName };
  }

  private parseContent(expectedName: string | null): XMLNode[] {
    const children: XMLNode[] = [];
    let text = "";
    const flush = (): void => {
      if (text !== "") {
        children.push({ type: "text", value: text });
        text = "";
      }
    };

    while (!this.eof()) {
      if (this.peek() === "<") {
        if (this.text.startsWith("</", this.pos)) {
          flush();
          const start = this.pos;
          this.pos += 2;
          const closing = this.readName();
          if (expectedName === null)
            this.fail(`Unexpected closing tag </${closing}>`, start);
          if (closing !== expectedName)
            this.fail(
              `Expected </${expectedName}>, found </${closing}>`,
              start,
            );
          this.skipWhitespace();
          if (this.peek() !== ">")
            this.fail("Expected '>' after closing tag name");
          this.pos++;
          return children;
        }
        if (this.text.startsWith("<!--", this.pos)) {
          flush();
          const comment = this.parseComment();
          if (this.preserveComments) children.push(comment);
          continue;
        }
        if (this.text.startsWith("<![CDATA[", this.pos)) {
          flush();
          children.push(this.parseCDATA());
          continue;
        }
        if (this.text.startsWith("<?", this.pos)) {
          flush();
          const instruction = this.parsePI();
          if (this.preservePIs) children.push(instruction);
          continue;
        }
        if (this.text.startsWith("<!", this.pos))
          this.fail("Unsupported markup declaration");
        flush();
        children.push(this.parseElement());
        continue;
      }

      if (this.peek() === "&") {
        const reference = this.readReference();
        if (reference.nodes) {
          flush();
          children.push(...reference.nodes);
        } else {
          text += reference.text;
        }
        continue;
      }
      if (this.text.startsWith("]]>", this.pos))
        this.fail("Unexpected ']]>' in character data");
      text += this.peek();
      this.pos++;
    }

    if (expectedName !== null) this.fail(`Unclosed element <${expectedName}>`);
    flush();
    return children;
  }

  private readReference(): { text: string; nodes?: XMLNode[] } {
    const start = this.pos;
    this.pos++; // &
    if (this.peek() === "#") {
      this.pos++;
      const hex = this.peek() === "x";
      if (hex) this.pos++;
      const digitsStart = this.pos;
      while (hex ? /[0-9a-fA-F]/.test(this.peek()) : /[0-9]/.test(this.peek()))
        this.pos++;
      const digits = this.text.slice(digitsStart, this.pos);
      if (digits === "" || this.peek() !== ";")
        this.fail("Malformed character reference", start);
      this.pos++;
      const code = Number.parseInt(digits, hex ? 16 : 10);
      if (code > 0x10ffff)
        this.fail("Character reference is out of range", start);
      const char = String.fromCodePoint(code);
      if (!this.isValidReferenceCharacter(char))
        this.fail("Invalid XML character reference", start);
      return { text: char };
    }

    const nameStartPos = this.pos;
    while (
      this.peek() !== ";" &&
      !this.eof() &&
      !this.isWhitespace(this.peek())
    )
      this.pos++;
    if (this.peek() !== ";") this.fail("Malformed entity reference", start);
    const name = this.text.slice(nameStartPos, this.pos);
    this.pos++;
    if (!name) this.fail("Empty entity reference", start);
    if (Object.hasOwn(predefined, name)) return { text: predefined[name] };

    const entity = this.context.entities.get(name);
    if (!entity) {
      if (this.context.internalSubsetHasPERef) return { text: "" };
      this.fail(`Unknown entity '&${name};'`, start);
    }
    if (this.context.standalone && entity.origin === "external")
      this.fail(
        `Entity '&${name};' is declared externally but the document is standalone`,
        start,
      );
    if (entity.kind === "unparsed")
      this.fail(`Unparsed entity '&${name};' cannot be referenced`, start);
    const nodes = this.expandEntity(name, start);
    if (nodes.every((node) => node.type === "text")) {
      let value = "";
      for (const node of nodes) value += node.value;
      return { text: value };
    }
    return { text: "", nodes };
  }

  private expandEntity(name: string, offset: number): XMLNode[] {
    const entity = this.context.entities.get(name);
    if (!entity) this.fail(`Unknown entity '&${name};'`, offset);
    if (entity.kind === "unparsed")
      this.fail(`Unparsed entity '&${name};' cannot be referenced`, offset);
    if (this.context.expansionStack.includes(name))
      this.fail(`Recursive entity reference '&${name};'`, offset);
    this.context.expansions++;
    if (this.context.expansions > this.context.maxEntityExpansions)
      this.fail(
        `Exceeded the maximum entity expansion count of ${this.context.maxEntityExpansions}`,
        offset,
      );
    this.context.expansionStack.push(name);
    try {
      if (entity.kind === "internal") {
        const parser = new XMLParser(
          entity.value,
          {
            preserveComments: this.preserveComments,
            preserveProcessingInstructions: this.preservePIs,
          },
          true,
          this.context,
        );
        return parser.parseFragment();
      }
      const resolved = this.resolveExternal(entity.publicId, entity.systemId);
      const previousBase = this.context.baseURI;
      this.context.baseURI = resolved.systemId;
      try {
        const parser = new XMLParser(
          resolved.text,
          {
            preserveComments: this.preserveComments,
            preserveProcessingInstructions: this.preservePIs,
          },
          true,
          this.context,
        );
        return parser.parseExternalParsedEntity();
      } finally {
        this.context.baseURI = previousBase;
      }
    } finally {
      this.context.expansionStack.pop();
    }
  }

  private parseExternalParsedEntity(): XMLNode[] {
    if (this.text.startsWith("\uFEFF")) this.pos = 1;
    let version = this.context.version;
    if (
      this.text.startsWith("<?xml", this.pos) &&
      (this.isWhitespace(this.peek(5)) || this.peek(5) === "?")
    )
      version = this.parseTextDeclaration() ?? version;
    this.enforceVersionCharacters(this.context.version);
    void version;
    return this.parseContent(null);
  }

  private decodeAttribute(raw: string, offset: number): string {
    let out = "";
    let index = 0;
    while (index < raw.length) {
      const amp = raw.indexOf("&", index);
      const end = amp < 0 ? raw.length : amp;
      out += raw.slice(index, end).replace(/[\t\n]/g, " ");
      if (amp < 0) break;
      const parser = new XMLParser(
        raw.slice(amp),
        {
          preserveComments: this.preserveComments,
          preserveProcessingInstructions: this.preservePIs,
        },
        true,
        this.context,
      );
      const value = parser.readAttributeReference();
      out += value.text;
      if (value.lessThan)
        this.fail(
          "'<' from an entity is not allowed in attribute values",
          offset,
        );
      index = amp + value.length;
    }
    return out;
  }

  private readAttributeReference(): {
    text: string;
    lessThan: boolean;
    length: number;
  } {
    const start = this.pos;
    this.pos++;
    if (this.peek() === "#") {
      this.pos = start;
      const text = this.readCharacterReferenceOnly();
      return { text, lessThan: false, length: this.pos - start };
    }
    const nameStartPos = this.pos;
    while (this.peek() !== ";" && !this.eof()) this.pos++;
    if (this.peek() !== ";") this.fail("Malformed entity reference", start);
    const name = this.text.slice(nameStartPos, this.pos);
    this.pos++;
    if (Object.hasOwn(predefined, name))
      return {
        text: predefined[name],
        lessThan: false,
        length: this.pos - start,
      };
    const entity = this.context.entities.get(name);
    if (!entity) {
      if (this.context.internalSubsetHasPERef)
        return { text: "", lessThan: false, length: this.pos - start };
      this.fail(`Unknown entity '&${name};'`, start);
    }
    if (this.context.standalone && entity.origin === "external")
      this.fail(
        `Entity '&${name};' is declared externally but the document is standalone`,
        start,
      );
    if (entity.kind !== "internal")
      this.fail(
        "External entity references are not allowed in attribute values",
        start,
      );
    if (this.context.expansionStack.includes(name))
      this.fail(`Recursive entity reference '&${name};'`, start);
    this.context.expansions++;
    if (this.context.expansions > this.context.maxEntityExpansions)
      this.fail(
        `Exceeded the maximum entity expansion count of ${this.context.maxEntityExpansions}`,
        start,
      );
    this.context.expansionStack.push(name);
    let text = "";
    let lessThan = false;
    try {
      const value = entity.value;
      let index = 0;
      while (index < value.length) {
        const amp = value.indexOf("&", index);
        const end = amp < 0 ? value.length : amp;
        const chunk = value.slice(index, end).replace(/[\t\n]/g, " ");
        if (chunk.includes("<")) lessThan = true;
        text += chunk;
        if (amp < 0) break;
        const parser = new XMLParser(
          value.slice(amp),
          {
            preserveComments: this.preserveComments,
            preserveProcessingInstructions: this.preservePIs,
          },
          true,
          this.context,
        );
        const reference = parser.readAttributeReference();
        text += reference.text;
        lessThan ||= reference.lessThan;
        index = amp + reference.length;
      }
    } finally {
      this.context.expansionStack.pop();
    }
    return { text, lessThan, length: this.pos - start };
  }

  private readCharacterReferenceOnly(): string {
    const start = this.pos;
    this.pos++; // &
    this.pos++; // #
    const hex = this.peek() === "x";
    if (hex) this.pos++;
    const digitsStart = this.pos;
    while (hex ? /[0-9a-fA-F]/.test(this.peek()) : /[0-9]/.test(this.peek()))
      this.pos++;
    const digits = this.text.slice(digitsStart, this.pos);
    if (digits === "" || this.peek() !== ";")
      this.fail("Malformed character reference", start);
    this.pos++;
    const code = Number.parseInt(digits, hex ? 16 : 10);
    if (code > 0x10ffff)
      this.fail("Character reference is out of range", start);
    const char = String.fromCodePoint(code);
    if (!this.isValidReferenceCharacter(char))
      this.fail("Invalid XML character reference", start);
    return char;
  }

  private isValidReferenceCharacter(char: string): boolean {
    if (this.context.version === "1.1")
      return /^[\u0001-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]$/u.test(char);
    return !invalidChar.test(char);
  }

  private normalizeAttribute(
    elementName: string,
    attributeName: string,
    value: string,
  ): string {
    const type = this.context.attributeTypes
      .get(elementName)
      ?.get(attributeName);
    if (!type) return value;
    return value.replace(/[ \t\n\r]+/g, " ").trim();
  }

  private applyDefaults(
    elementName: string,
    attributes: Record<string, string>,
  ): void {
    const defaults = this.context.defaults.get(elementName);
    if (!defaults) return;
    for (const [name, raw] of defaults)
      if (!Object.hasOwn(attributes, name))
        setEntry(
          attributes,
          name,
          this.normalizeAttribute(
            elementName,
            name,
            this.decodeAttribute(raw, this.pos),
          ),
        );
  }

  // --- DTD ------------------------------------------------------------

  private parseDoctype(): XMLDoctype {
    this.pos += 9; // <!DOCTYPE
    this.requireWhitespace("Expected whitespace after <!DOCTYPE");
    const name = this.readName();
    const doctype: XMLDoctype = { name };
    const separated = this.skipWhitespace();
    if (this.text.startsWith("SYSTEM", this.pos)) {
      const external = this.parseExternalId(false);
      doctype.publicId = external.publicId;
      doctype.systemId = external.systemId;
    } else if (this.text.startsWith("PUBLIC", this.pos)) {
      const external = this.parseExternalId(false);
      doctype.publicId = external.publicId;
      doctype.systemId = external.systemId;
    } else if (!separated && this.peek() !== "[" && this.peek() !== ">") {
      this.fail("Expected an external identifier, '[' or '>'");
    }
    this.context.hasExternalDeclarations = doctype.systemId !== undefined;
    this.skipWhitespace();
    if (this.peek() === "[") {
      const subsetStart = ++this.pos;
      this.parseInternalSubset();
      doctype.internalSubset = this.text.slice(subsetStart, this.pos - 1);
      this.skipWhitespace();
    }
    if (doctype.systemId && this.context.resolveExternal)
      this.parseExternalSubsetContent(doctype.publicId, doctype.systemId);
    if (this.peek() !== ">") this.fail("Expected '>' after DOCTYPE");
    this.pos++;
    return doctype;
  }

  private parseExternalId(publicOnly: boolean): {
    publicId?: string;
    systemId?: string;
  } {
    if (this.text.startsWith("SYSTEM", this.pos)) {
      this.pos += 6;
      this.requireWhitespace("Expected whitespace after SYSTEM");
      return { systemId: this.readSystemLiteral() };
    }
    if (this.text.startsWith("PUBLIC", this.pos)) {
      this.pos += 6;
      this.requireWhitespace("Expected whitespace after PUBLIC");
      const publicId = this.readPubidLiteral();
      if (publicOnly) return { publicId };
      this.requireWhitespace(
        "Expected whitespace before the public system identifier",
      );
      return { publicId, systemId: this.readSystemLiteral() };
    }
    this.fail("Expected SYSTEM or PUBLIC");
  }

  private readSystemLiteral(): string {
    return this.readQuoted();
  }

  private readPubidLiteral(): string {
    const value = this.readQuoted();
    if (!pubidChars.test(value))
      this.fail("Invalid character in a public identifier");
    return value;
  }

  private readNmtoken(): string {
    nmtokenPattern.lastIndex = this.pos;
    const match = nmtokenPattern.exec(this.text);
    if (!match) this.fail("Expected an NMTOKEN");
    this.pos = nmtokenPattern.lastIndex;
    return match[0];
  }

  private startsKeyword(word: string): boolean {
    if (!this.text.startsWith(word, this.pos)) return false;
    const next = this.peek(word.length);
    return next === "" || this.isWhitespace(next) || next === ">";
  }

  private parseInternalSubset(): void {
    this.parseInternalSubsetBody("bracket", false);
  }

  private parseInternalSubsetFragment(): void {
    this.parseInternalSubsetBody("fragment", true);
  }

  private parseInternalSubsetBody(
    mode: "bracket" | "fragment" | "conditional",
    external: boolean,
  ): void {
    while (true) {
      this.skipWhitespace();
      if (this.eof()) {
        if (mode === "fragment") return;
        this.fail("Unterminated DTD subset");
      }
      if (mode === "bracket" && this.peek() === "]") {
        this.pos++;
        return;
      }
      if (mode === "conditional" && this.text.startsWith("]]>", this.pos)) {
        this.pos += 3;
        return;
      }
      if (this.peek() === "]") this.fail("Unexpected ']' in a DTD declaration");
      if (this.text.startsWith("<!--", this.pos)) {
        this.parseComment();
        continue;
      }
      if (this.text.startsWith("<?", this.pos)) {
        this.parsePI();
        continue;
      }
      if (this.text.startsWith("<!ENTITY", this.pos)) {
        this.parseEntityDeclaration();
        continue;
      }
      if (this.text.startsWith("<!ATTLIST", this.pos)) {
        this.parseAttlistDeclaration();
        continue;
      }
      if (this.text.startsWith("<!ELEMENT", this.pos)) {
        this.parseElementDeclaration();
        continue;
      }
      if (this.text.startsWith("<!NOTATION", this.pos)) {
        this.parseNotationDeclaration();
        continue;
      }
      if (this.text.startsWith("<![", this.pos)) {
        if (!external)
          this.fail(
            "Conditional sections are only allowed in the external subset",
          );
        this.parseConditionalSection();
        continue;
      }
      if (this.peek() === "%") {
        this.expandParameterEntityReference();
        continue;
      }
      this.fail("Unsupported markup declaration in the DTD subset");
    }
  }

  private parseConditionalSection(): void {
    this.pos += 3; // <![
    this.skipWhitespace();
    const header = this.readConditionalHeader();
    this.skipWhitespace();
    if (!header.bracket) {
      if (this.peek() !== "[") this.fail("Expected '[' after INCLUDE/IGNORE");
      this.pos++;
    }
    if (header.keyword === "INCLUDE") {
      this.parseInternalSubsetBody("conditional", true);
    } else {
      this.skipIgnoredSection();
    }
  }

  private readConditionalHeader(): {
    keyword: "INCLUDE" | "IGNORE";
    bracket: boolean;
  } {
    let value: string;
    if (this.peek() === "%") {
      value = this.expandParameterEntityToString().trim();
    } else {
      const start = this.pos;
      while (/[A-Za-z]/.test(this.peek())) this.pos++;
      value = this.text.slice(start, this.pos);
    }
    const match = /^(INCLUDE|IGNORE)(.*)$/.exec(value);
    if (!match) this.fail("Expected INCLUDE or IGNORE");
    return {
      keyword: match[1] as "INCLUDE" | "IGNORE",
      bracket: match[2].trimStart().startsWith("["),
    };
  }

  private skipIgnoredSection(): void {
    let depth = 0;
    while (!this.eof()) {
      if (this.text.startsWith("<![", this.pos)) {
        depth++;
        this.pos += 3;
        continue;
      }
      if (this.text.startsWith("]]>", this.pos)) {
        this.pos += 3;
        if (depth === 0) return;
        depth--;
        continue;
      }
      this.pos++;
    }
    this.fail("Unterminated conditional section");
  }

  private expandParameterEntityReference(): void {
    if (!this.context.externalSubset)
      this.context.internalSubsetHasPERef = true;
    this.pos++;
    const name = this.readName();
    if (this.peek() !== ";")
      this.fail("Expected ';' after parameter entity reference");
    this.pos++;
    const entity = this.context.parameterEntities.get(name);
    if (entity === undefined)
      this.fail(`Undefined parameter entity '%${name};'`);
    if (this.context.standalone && entity.origin === "external")
      this.fail(
        `Parameter entity '%${name};' is declared externally but the document is standalone`,
      );
    this.enterExpansion(name);
    try {
      if ("internal" in entity) {
        const parser = new XMLParser(
          entity.internal,
          {
            preserveComments: this.preserveComments,
            preserveProcessingInstructions: this.preservePIs,
          },
          true,
          this.context,
        );
        parser.parseInternalSubsetFragment();
      } else {
        this.parseExternalSubsetContent(entity.publicId, entity.systemId);
      }
    } finally {
      this.context.expansionStack.pop();
    }
  }

  private expandParameterEntityToString(): string {
    this.pos++;
    const name = this.readName();
    if (this.peek() !== ";")
      this.fail("Expected ';' after parameter entity reference");
    this.pos++;
    const entity = this.context.parameterEntities.get(name);
    if (entity === undefined)
      this.fail(`Undefined parameter entity '%${name};'`);
    if (this.context.standalone && entity.origin === "external")
      this.fail(
        `Parameter entity '%${name};' is declared externally but the document is standalone`,
      );
    if ("internal" in entity) return entity.internal;
    const resolved = this.resolveExternal(entity.publicId, entity.systemId);
    const parser = new XMLParser(
      resolved.text,
      {
        preserveComments: this.preserveComments,
        preserveProcessingInstructions: this.preservePIs,
      },
      true,
      this.context,
    );
    if (
      parser.text.startsWith("<?xml") &&
      (parser.isWhitespace(parser.peek(5)) || parser.peek(5) === "?")
    )
      parser.parseTextDeclaration();
    parser.enforceVersionCharacters(this.context.version);
    return parser.text.slice(parser.pos);
  }

  private enterExpansion(name: string): void {
    if (this.context.expansionStack.includes(name))
      this.fail(`Recursive entity reference '&${name};'`);
    this.context.expansions++;
    if (this.context.expansions > this.context.maxEntityExpansions)
      this.fail(
        `Exceeded the maximum entity expansion count of ${this.context.maxEntityExpansions}`,
      );
    this.context.expansionStack.push(name);
  }

  private resolveExternal(
    publicId: string | undefined,
    systemId: string,
  ): { text: string; systemId: string } {
    const resolver = this.context.resolveExternal;
    if (!resolver)
      this.fail(
        `External resource '${systemId}' requires the resolveExternal option`,
      );
    let result: XMLExternalContent;
    try {
      result = resolver(publicId, systemId, this.context.baseURI);
    } catch (error) {
      this.fail(
        `External resolver failed for '${systemId}': ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (result === null || result === undefined)
      this.fail(`Unable to resolve external resource '${systemId}'`);
    if (typeof result === "string")
      return {
        text: result.startsWith("\uFEFF") ? result.slice(1) : result,
        systemId,
      };
    if (result instanceof Uint8Array)
      return { text: this.decodeBytes(result), systemId };
    return {
      text:
        typeof result.content === "string"
          ? result.content
          : this.decodeBytes(result.content),
      systemId: result.systemId ?? systemId,
    };
  }

  private decodeBytes(bytes: Uint8Array): string {
    try {
      return decodeXMLBytes(bytes);
    } catch (error) {
      this.fail(
        error instanceof Error ? error.message : "Unable to decode XML bytes",
      );
    }
  }

  private parseExternalSubsetContent(
    publicId: string | undefined,
    systemId: string,
  ): void {
    const resolved = this.resolveExternal(publicId, systemId);
    const previousBase = this.context.baseURI;
    const previousExternal = this.context.externalSubset;
    this.context.baseURI = resolved.systemId;
    this.context.externalSubset = true;
    try {
      const parser = new XMLParser(
        resolved.text,
        {
          preserveComments: this.preserveComments,
          preserveProcessingInstructions: this.preservePIs,
        },
        true,
        this.context,
      );
      parser.parseExternalSubset();
    } finally {
      this.context.baseURI = previousBase;
      this.context.externalSubset = previousExternal;
    }
  }

  private parseExternalSubset(): void {
    if (this.text.startsWith("\uFEFF")) this.pos = 1;
    let version = this.context.version;
    if (
      this.text.startsWith("<?xml", this.pos) &&
      (this.isWhitespace(this.peek(5)) || this.peek(5) === "?")
    )
      version = this.parseTextDeclaration() ?? version;
    this.enforceVersionCharacters(this.context.version);
    void version;
    const expanded: string[] = [];
    const state: { quote: string | null; declarationDepth: number | null } = {
      quote: null,
      declarationDepth: null,
    };
    this.expandExternalSubsetInto(expanded, state);
    const parser = new XMLParser(
      expanded.join(""),
      {
        preserveComments: this.preserveComments,
        preserveProcessingInstructions: this.preservePIs,
      },
      true,
      this.context,
    );
    parser.parseInternalSubsetBody("fragment", true);
  }

  /** Textually expand parameter entities in an external DTD subset. */
  private expandExternalSubsetInto(
    out: string[],
    state: { quote: string | null; declarationDepth: number | null },
    stopAtConditionalEnd = false,
  ): void {
    while (!this.eof()) {
      if (this.text.startsWith("]]>", this.pos)) {
        if (stopAtConditionalEnd) return;
        this.fail("Unexpected ']]>' in the external subset");
      }
      const ch = this.peek();
      if (state.quote !== null) {
        out.push(ch);
        if (ch === state.quote) state.quote = null;
        this.pos++;
        continue;
      }
      if (this.text.startsWith("<!--", this.pos)) {
        this.parseComment();
        continue;
      }
      if (this.text.startsWith("<?", this.pos)) {
        this.parsePI();
        continue;
      }
      if (this.text.startsWith("<![", this.pos)) {
        this.expandConditionalSectionInto(out, state);
        continue;
      }
      if (this.text.startsWith("<!ENTITY", this.pos)) {
        this.parseEntityDeclaration();
        continue;
      }
      if (ch === '"' || ch === "'") {
        state.quote = ch;
        out.push(ch);
        this.pos++;
        continue;
      }
      if (
        this.text.startsWith("<!", this.pos) &&
        state.declarationDepth === null
      )
        state.declarationDepth = this.context.expansionStack.length;
      if (ch === ">" && state.declarationDepth !== null) {
        if (
          state.declarationDepth > 0 &&
          state.declarationDepth !== this.context.expansionStack.length
        )
          this.fail(
            "A markup declaration started in a parameter entity must end in the same replacement",
          );
        state.declarationDepth = null;
      }
      if (ch === "%") {
        const start = this.pos;
        this.pos++;
        namePattern.lastIndex = this.pos;
        const match = namePattern.exec(this.text);
        if (!match || this.text[this.pos + match[0].length] !== ";") {
          this.pos = start;
          out.push("%");
          this.pos++;
          continue;
        }
        const name = match[0];
        this.pos += name.length + 1;
        out.push(" ");
        this.expandParameterEntityInto(name, out, state);
        out.push(" ");
        continue;
      }
      out.push(ch);
      this.pos++;
    }
  }

  private expandParameterEntityInto(
    name: string,
    out: string[],
    state: { quote: string | null; declarationDepth: number | null },
  ): void {
    const entity = this.context.parameterEntities.get(name);
    if (entity === undefined)
      this.fail(`Undefined parameter entity '%${name};'`);
    if (this.context.standalone && entity.origin === "external")
      this.fail(
        `Parameter entity '%${name};' is declared externally but the document is standalone`,
      );
    this.enterExpansion(name);
    try {
      let text: string;
      if ("internal" in entity) text = entity.internal;
      else {
        const resolved = this.resolveExternal(entity.publicId, entity.systemId);
        const previousBase = this.context.baseURI;
        this.context.baseURI = resolved.systemId;
        try {
          const parser = new XMLParser(
            resolved.text,
            {
              preserveComments: this.preserveComments,
              preserveProcessingInstructions: this.preservePIs,
            },
            true,
            this.context,
          );
          if (
            parser.text.startsWith("<?xml") &&
            (parser.isWhitespace(parser.peek(5)) || parser.peek(5) === "?")
          )
            parser.parseTextDeclaration();
          parser.enforceVersionCharacters(this.context.version);
          parser.expandExternalSubsetInto(out, state);
          return;
        } finally {
          this.context.baseURI = previousBase;
        }
      }
      const parser = new XMLParser(
        text,
        {
          preserveComments: this.preserveComments,
          preserveProcessingInstructions: this.preservePIs,
        },
        true,
        this.context,
      );
      parser.expandExternalSubsetInto(out, state);
    } finally {
      this.context.expansionStack.pop();
    }
  }

  private expandConditionalSectionInto(
    out: string[],
    state: { quote: string | null; declarationDepth: number | null },
  ): void {
    this.pos += 3; // <![
    this.skipWhitespace();
    const header = this.readConditionalHeader();
    this.skipWhitespace();
    if (!header.bracket) {
      if (this.peek() !== "[") this.fail("Expected '[' after INCLUDE/IGNORE");
      this.pos++;
    }
    if (header.keyword === "INCLUDE") {
      this.expandExternalSubsetInto(out, state, true);
      if (!this.text.startsWith("]]>", this.pos))
        this.fail("Unterminated conditional section");
      this.pos += 3;
    } else {
      this.skipIgnoredSection();
    }
  }

  private parseTextDeclaration(): "1.0" | "1.1" | undefined {
    this.pos += 5; // <?xml
    let sawVersion = false;
    let sawEncoding = false;
    let declaredVersion: "1.0" | "1.1" | undefined;
    while (true) {
      const separated = this.skipWhitespace();
      if (this.text.startsWith("?>", this.pos)) {
        this.pos += 2;
        break;
      }
      if (!separated)
        this.fail("Expected whitespace in an external text declaration");
      const nameStart = this.pos;
      while (/[A-Za-z]/.test(this.peek())) this.pos++;
      const name = this.text.slice(nameStart, this.pos);
      this.skipWhitespace();
      if (this.peek() !== "=")
        this.fail("Expected '=' in an external text declaration");
      this.pos++;
      this.skipWhitespace();
      const value = this.readQuoted();
      if (name === "version") {
        if (sawVersion || sawEncoding)
          this.fail("Invalid order in an external text declaration");
        if (!/^1\.[0-9]+$/.test(value))
          this.fail(`Unsupported XML version '${value}'`);
        const minor = Number(value.slice(2));
        const documentMinor = Number(this.context.version.slice(2));
        if (minor > documentMinor)
          this.fail(
            "An external entity version cannot be later than the document version",
          );
        declaredVersion = value === "1.1" ? "1.1" : "1.0";
        sawVersion = true;
      } else if (name === "encoding") {
        if (sawEncoding)
          this.fail("Duplicate encoding in an external text declaration");
        if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(value))
          this.fail(`Invalid encoding name '${value}'`);
        sawEncoding = true;
      } else {
        this.fail(`Unexpected attribute '${name}' in a text declaration`);
      }
    }
    if (!sawEncoding)
      this.fail("An external text declaration requires encoding");
    return declaredVersion;
  }

  private enforceVersionCharacters(version: "1.0" | "1.1"): void {
    if (version !== "1.1") return;
    const bad = this.text.search(/[\x7F-\x84\x86-\x9F]/);
    if (bad >= 0)
      this.fail("Literal control character is not allowed in XML 1.1", bad);
  }

  private parseEntityDeclaration(): void {
    this.pos += 8; // <!ENTITY
    this.requireWhitespace("Expected whitespace after <!ENTITY");
    let parameter = false;
    if (this.peek() === "%") {
      parameter = true;
      this.pos++;
      this.requireWhitespace("Expected whitespace after '%'");
    }
    const name = this.readName();
    if (this.context.namespaceVersion !== null && name.includes(":"))
      this.fail("Entity names cannot contain ':' in namespace-aware mode");
    this.requireWhitespace("Expected whitespace after the entity name");
    let entity: Entity;
    let parameterValue: ParameterEntity | undefined;
    if (this.peek() === '"' || this.peek() === "'") {
      const origin: Origin = this.context.externalSubset
        ? "external"
        : "internal";
      const value = this.readEntityValue(parameter);
      entity = { kind: "internal", value, origin };
      parameterValue = { internal: value, origin };
    } else if (
      this.text.startsWith("SYSTEM", this.pos) ||
      this.text.startsWith("PUBLIC", this.pos)
    ) {
      const external = this.parseExternalId(false);
      const systemId = external.systemId!;
      const origin: Origin = this.context.externalSubset
        ? "external"
        : "internal";
      entity = {
        kind: "external",
        publicId: external.publicId,
        systemId,
        origin,
      };
      parameterValue = {
        external: true,
        publicId: external.publicId,
        systemId,
        origin,
      };
    } else {
      this.fail("Expected an entity value or external identifier");
    }
    const separated = this.skipWhitespace();
    if (!parameter && this.text.startsWith("NDATA", this.pos)) {
      if (!separated) this.fail("Expected whitespace before 'NDATA'");
      this.pos += 5;
      this.requireWhitespace("Expected whitespace after NDATA");
      const notation = this.readName();
      if (entity.kind !== "external")
        this.fail("NDATA is only allowed on external entities");
      entity = {
        kind: "unparsed",
        publicId: entity.publicId,
        systemId: entity.systemId,
        notation,
        origin: entity.origin,
      };
    }
    this.skipWhitespace();
    if (this.peek() !== ">") this.fail("Expected '>' after entity declaration");
    this.pos++;
    if (parameter) {
      if (
        parameterValue !== undefined &&
        !this.context.parameterEntities.has(name)
      )
        this.context.parameterEntities.set(name, parameterValue);
    } else if (!this.context.entities.has(name)) {
      this.context.entities.set(name, entity);
    }
  }

  /** Validate references and expand character and parameter entity ones. */
  private readEntityValue(parameter: boolean): string {
    const raw = this.readQuoted();
    let out = "";
    let index = 0;
    while (index < raw.length) {
      const ch = raw[index];
      if (ch === "&") {
        if (raw.startsWith("&#", index)) {
          const reference = this.parseCharacterReferenceIn(raw, index);
          out += reference.value;
          index = reference.end;
          continue;
        }
        namePattern.lastIndex = index + 1;
        const match = namePattern.exec(raw);
        if (!match || raw[index + 1 + match[0].length] !== ";")
          this.fail("Malformed entity reference in an entity value");
        const end = index + 1 + match[0].length;
        out += raw.slice(index, end + 1);
        index = end + 1;
        continue;
      }
      if (ch === "%") {
        if (!this.context.externalSubset)
          this.fail(
            "Parameter entity references are forbidden within declarations in the internal subset",
          );
        namePattern.lastIndex = index + 1;
        const match = namePattern.exec(raw);
        if (!match || raw[index + 1 + match[0].length] !== ";")
          this.fail("Malformed parameter entity reference in an entity value");
        const name = match[0];
        const entity = this.context.parameterEntities.get(name);
        if (entity === undefined)
          this.fail(`Undefined parameter entity '%${name};'`);
        this.enterExpansion(name);
        try {
          if ("internal" in entity) out += entity.internal;
          else {
            const resolved = this.resolveExternal(
              entity.publicId,
              entity.systemId,
            );
            const parser = new XMLParser(
              resolved.text,
              {
                preserveComments: this.preserveComments,
                preserveProcessingInstructions: this.preservePIs,
              },
              true,
              this.context,
            );
            if (
              parser.text.startsWith("<?xml") &&
              (parser.isWhitespace(parser.peek(5)) || parser.peek(5) === "?")
            )
              parser.parseTextDeclaration();
            parser.enforceVersionCharacters(this.context.version);
            const temp: string[] = [];
            parser.expandExternalSubsetInto(temp, {
              quote: null,
              declarationDepth: null,
            });
            out += temp.join("");
          }
        } finally {
          this.context.expansionStack.pop();
        }
        index += 1 + name.length + 1;
        continue;
      }
      out += ch;
      index++;
    }
    void parameter;
    return out;
  }

  private parseCharacterReferenceIn(
    text: string,
    start: number,
  ): { value: string; end: number } {
    let index = start + 2;
    const hex = text[index] === "x";
    if (hex) index++;
    const digitsStart = index;
    while (
      index < text.length &&
      (hex ? /[0-9a-fA-F]/.test(text[index]) : /[0-9]/.test(text[index]))
    )
      index++;
    const digits = text.slice(digitsStart, index);
    if (digits === "" || text[index] !== ";")
      this.fail("Malformed character reference", start);
    const code = Number.parseInt(digits, hex ? 16 : 10);
    if (code > 0x10ffff)
      this.fail("Character reference is out of range", start);
    const value = String.fromCodePoint(code);
    if (!this.isValidReferenceCharacter(value))
      this.fail("Invalid XML character reference", start);
    return { value, end: index + 1 };
  }

  private parseAttlistDeclaration(): void {
    this.pos += 9; // <!ATTLIST
    this.requireWhitespace("Expected whitespace after <!ATTLIST");
    const elementName = this.readName();
    const defaults =
      this.context.defaults.get(elementName) ?? new Map<string, string>();
    this.context.defaults.set(elementName, defaults);
    const types =
      this.context.attributeTypes.get(elementName) ??
      new Map<string, boolean>();
    this.context.attributeTypes.set(elementName, types);
    while (true) {
      const separated = this.skipWhitespace();
      if (this.peek() === ">") {
        this.pos++;
        return;
      }
      if (this.eof()) this.fail("Unterminated ATTLIST declaration");
      if (!separated)
        this.fail("Expected whitespace before an attribute declaration");
      const attributeName = this.readName();
      this.requireWhitespace("Expected whitespace after the attribute name");
      const tokenized = this.parseAttributeType();
      if (!types.has(attributeName)) types.set(attributeName, tokenized);
      this.requireWhitespace("Expected whitespace after the attribute type");
      if (this.startsKeywordOrEnd("#REQUIRED")) {
        this.pos += 9;
      } else if (this.startsKeywordOrEnd("#IMPLIED")) {
        this.pos += 8;
      } else if (this.startsKeywordOrEnd("#FIXED")) {
        this.pos += 6;
        this.requireWhitespace("Expected whitespace after #FIXED");
        const value = this.readAttValue();
        if (!defaults.has(attributeName)) defaults.set(attributeName, value);
      } else if (this.peek() === '"' || this.peek() === "'") {
        const value = this.readAttValue();
        if (!defaults.has(attributeName)) defaults.set(attributeName, value);
      } else {
        this.fail("Expected an attribute default declaration");
      }
    }
  }

  private startsKeywordOrEnd(word: string): boolean {
    if (!this.text.startsWith(word, this.pos)) return false;
    const next = this.peek(word.length);
    return next === "" || this.isWhitespace(next) || next === ">";
  }

  private parseAttributeType(): boolean {
    if (this.text.startsWith("NOTATION", this.pos)) {
      this.pos += 8;
      this.requireWhitespace("Expected whitespace after NOTATION");
      if (this.peek() !== "(") this.fail("Expected '(' after NOTATION");
      this.pos++;
      this.skipWhitespace();
      this.readName();
      this.skipWhitespace();
      while (this.peek() === "|") {
        this.pos++;
        this.skipWhitespace();
        this.readName();
        this.skipWhitespace();
      }
      if (this.peek() !== ")")
        this.fail("Unterminated NOTATION attribute type");
      this.pos++;
      return true;
    }
    if (this.peek() === "(") {
      this.pos++;
      this.skipWhitespace();
      this.readNmtoken();
      this.skipWhitespace();
      while (this.peek() === "|") {
        this.pos++;
        this.skipWhitespace();
        this.readNmtoken();
        this.skipWhitespace();
      }
      if (this.peek() !== ")") this.fail("Unterminated attribute enumeration");
      this.pos++;
      return true;
    }
    const start = this.pos;
    while (/[A-Za-z]/.test(this.peek())) this.pos++;
    const type = this.text.slice(start, this.pos);
    if (
      type !== "CDATA" &&
      type !== "ID" &&
      type !== "IDREF" &&
      type !== "IDREFS" &&
      type !== "ENTITY" &&
      type !== "ENTITIES" &&
      type !== "NMTOKEN" &&
      type !== "NMTOKENS"
    )
      this.fail(`Unsupported attribute type '${type}'`);
    return type !== "CDATA";
  }

  private readAttValue(): string {
    const raw = this.readQuoted();
    let index = 0;
    while (index < raw.length) {
      if (raw[index] === "<") this.fail("Unescaped '<' in an attribute value");
      if (raw[index] === "&") {
        if (raw.startsWith("&#", index)) {
          index = this.parseCharacterReferenceIn(raw, index).end;
          continue;
        }
        namePattern.lastIndex = index + 1;
        const match = namePattern.exec(raw);
        if (!match || raw[index + 1 + match[0].length] !== ";")
          this.fail("Malformed entity reference in an attribute value");
        const name = match[0];
        const end = index + 1 + name.length;
        if (Object.hasOwn(predefined, name)) {
          index = end + 1;
          continue;
        }
        const entity = this.context.entities.get(name);
        if (!entity) {
          if (!this.context.hasExternalDeclarations)
            this.fail(`Entity '&${name};' is not declared`, index);
          index = end + 1;
          continue;
        }
        if (entity.kind !== "internal")
          this.fail(
            "External entity references are not allowed in attribute values",
            index,
          );
        index = end + 1;
        continue;
      }
      index++;
    }
    return raw;
  }

  private parseElementDeclaration(): void {
    this.pos += 9; // <!ELEMENT
    this.requireWhitespace("Expected whitespace after <!ELEMENT");
    this.readName();
    this.requireWhitespace(
      "Expected whitespace before the content specification",
    );
    this.parseContentSpec();
    this.skipWhitespace();
    if (this.peek() !== ">") this.fail("Expected '>' after ELEMENT");
    this.pos++;
  }

  private parseContentSpec(): void {
    if (this.startsKeyword("EMPTY")) {
      this.pos += 5;
      return;
    }
    if (this.startsKeyword("ANY")) {
      this.pos += 3;
      return;
    }
    if (this.peek() !== "(")
      this.fail("Expected EMPTY, ANY, or '(' in a content specification");
    this.pos++;
    this.skipWhitespace();
    if (this.text.startsWith("#PCDATA", this.pos)) {
      this.pos += 7;
      this.skipWhitespace();
      let names = false;
      while (this.peek() === "|") {
        names = true;
        this.pos++;
        this.skipWhitespace();
        this.readName();
        this.skipWhitespace();
      }
      if (this.peek() !== ")") this.fail("Unterminated mixed content model");
      this.pos++;
      if (this.peek() === "*") this.pos++;
      else if (names)
        this.fail("Mixed content with element names requires '*'");
      return;
    }
    this.parseContentParticle();
    this.skipWhitespace();
    let separator = "";
    while (this.peek() === "|" || this.peek() === ",") {
      const next = this.peek();
      if (separator === "") separator = next;
      else if (separator !== next)
        this.fail("Cannot mix ',' and '|' in a content model");
      this.pos++;
      this.skipWhitespace();
      this.parseContentParticle();
      this.skipWhitespace();
    }
    if (this.peek() !== ")") this.fail("Unterminated children content model");
    this.pos++;
    this.parseOccurrence();
  }

  private parseContentParticle(): void {
    if (this.peek() === "(") {
      this.pos++;
      this.skipWhitespace();
      this.parseContentParticle();
      this.skipWhitespace();
      let separator = "";
      while (this.peek() === "|" || this.peek() === ",") {
        const next = this.peek();
        if (separator === "") separator = next;
        else if (separator !== next)
          this.fail("Cannot mix ',' and '|' in a content model");
        this.pos++;
        this.skipWhitespace();
        this.parseContentParticle();
        this.skipWhitespace();
      }
      if (this.peek() !== ")") this.fail("Unterminated content model group");
      this.pos++;
    } else {
      this.readName();
    }
    this.parseOccurrence();
  }

  private parseOccurrence(): void {
    const ch = this.peek();
    if (ch === "?" || ch === "*" || ch === "+") this.pos++;
  }

  private stripTextDeclaration(value: string): string {
    const text = value.startsWith("\uFEFF") ? value.slice(1) : value;
    if (!text.startsWith("<?xml")) return text;
    const end = text.indexOf("?>");
    if (end < 0) this.fail("Unterminated external text declaration");
    return text.slice(end + 2);
  }

  private parseNotationDeclaration(): void {
    this.pos += 10; // <!NOTATION
    this.requireWhitespace("Expected whitespace after <!NOTATION");
    const notationName = this.readName();
    if (this.context.namespaceVersion !== null && notationName.includes(":"))
      this.fail("Notation names cannot contain ':' in namespace-aware mode");
    this.requireWhitespace("Expected whitespace after the notation name");
    if (this.text.startsWith("SYSTEM", this.pos)) {
      this.parseExternalId(false);
    } else if (this.text.startsWith("PUBLIC", this.pos)) {
      this.pos += 6;
      this.requireWhitespace("Expected whitespace after PUBLIC");
      this.readPubidLiteral();
      const separated = this.skipWhitespace();
      if (this.peek() === '"' || this.peek() === "'") {
        if (!separated)
          this.fail("Expected whitespace before the system identifier");
        this.readSystemLiteral();
      }
    } else {
      this.fail("Expected SYSTEM or PUBLIC in a notation declaration");
    }
    this.skipWhitespace();
    if (this.peek() !== ">") this.fail("Expected '>' after NOTATION");
    this.pos++;
  }
}

function sniffVersion(input: string, fallback: "1.0" | "1.1"): "1.0" | "1.1" {
  const match = /^\uFEFF?<\?xml[^>]*\bversion\s*=\s*["'](1\.[01])/.exec(input);
  return match ? (match[1] as "1.0" | "1.1") : fallback;
}

function normalize(input: string, version: "1.0" | "1.1"): string {
  let text = input.replace(/\r\n?/g, "\n");
  if (version === "1.1") text = text.replace(/[\u0085\u2028]/g, "\n");
  return text;
}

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
  version: "1.0" | "1.1";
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

export interface XMLParseOptions {
  /** Include comment nodes in element children. Defaults to false. */
  preserveComments?: boolean;
  /** Include processing-instruction nodes. Defaults to false. */
  preserveProcessingInstructions?: boolean;
  /** Maximum number of entity expansions. Defaults to 10000. */
  maxEntityExpansions?: number;
}

type Entity =
  | { kind: "internal"; value: string }
  | { kind: "external" }
  | { kind: "unparsed" };

interface Context {
  entities: Map<string, Entity>;
  parameterEntities: Map<string, string | null>;
  version: "1.0" | "1.1";
  defaults: Map<string, Map<string, string>>;
  expansionStack: string[];
  expansions: number;
  maxEntityExpansions: number;
}

const DEFAULT_MAX_EXPANSIONS = 10000;
const invalidChar =
  /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const nameStart =
  ":A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D" +
  "\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF" +
  "\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}";
const namePattern = new RegExp(
  `[${nameStart}][${nameStart}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040]*`,
  "uy",
);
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
    this.text = normalize(input);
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
        if (value !== "1.0" && value !== "1.1")
          this.fail(`Unsupported XML version '${value}'`);
        declaration.version = value;
        this.context.version = value;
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
        this.decodeAttribute(raw, valueStart),
      );
      this.pos = end + 1;
    }

    this.applyDefaults(name, attributes);
    element.children = this.parseContent(name);
    return element;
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
    if (!entity) this.fail(`Unknown entity '&${name};'`, start);
    if (entity.kind !== "internal")
      this.fail(
        `External or unparsed entity '&${name};' is unsupported`,
        start,
      );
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
    if (!entity || entity.kind !== "internal")
      this.fail(`Unknown entity '&${name};'`, offset);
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
    } finally {
      this.context.expansionStack.pop();
    }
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
    if (!entity) this.fail(`Unknown entity '&${name};'`, start);
    if (entity.kind !== "internal")
      this.fail(
        `External or unparsed entity '&${name};' is unsupported`,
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

  private applyDefaults(
    elementName: string,
    attributes: Record<string, string>,
  ): void {
    const defaults = this.context.defaults.get(elementName);
    if (!defaults) return;
    for (const [name, raw] of defaults)
      if (!Object.hasOwn(attributes, name))
        setEntry(attributes, name, this.decodeAttribute(raw, this.pos));
  }

  // --- DTD ------------------------------------------------------------

  private parseDoctype(): XMLDoctype {
    this.pos += 9; // <!DOCTYPE
    this.requireWhitespace("Expected whitespace after <!DOCTYPE");
    const name = this.readName();
    const doctype: XMLDoctype = { name };
    this.skipWhitespace();
    if (this.text.startsWith("SYSTEM", this.pos)) {
      this.pos += 6;
      this.requireWhitespace("Expected whitespace after SYSTEM");
      doctype.systemId = this.readQuoted();
    } else if (this.text.startsWith("PUBLIC", this.pos)) {
      this.pos += 6;
      this.requireWhitespace("Expected whitespace after PUBLIC");
      doctype.publicId = this.readQuoted();
      this.requireWhitespace(
        "Expected whitespace before the public system identifier",
      );
      doctype.systemId = this.readQuoted();
    }
    this.skipWhitespace();
    if (this.peek() === "[") {
      const subsetStart = ++this.pos;
      this.parseInternalSubset();
      doctype.internalSubset = this.text.slice(subsetStart, this.pos - 1);
      this.skipWhitespace();
    }
    if (this.peek() !== ">") this.fail("Expected '>' after DOCTYPE");
    this.pos++;
    return doctype;
  }

  private parseInternalSubset(): void {
    this.parseInternalSubsetBody(true);
  }

  private parseInternalSubsetFragment(): void {
    this.parseInternalSubsetBody(false);
  }

  private parseInternalSubsetBody(expectBracket: boolean): void {
    while (true) {
      this.skipWhitespace();
      if (this.eof()) {
        if (expectBracket) this.fail("Unterminated internal DTD subset");
        return;
      }
      if (this.peek() === "]") {
        if (!expectBracket)
          this.fail("Unexpected ']' in a parameter entity replacement");
        this.pos++;
        return;
      }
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
        this.skipMarkupDeclaration();
        continue;
      }
      if (this.text.startsWith("<!NOTATION", this.pos)) {
        this.skipMarkupDeclaration();
        continue;
      }
      if (this.peek() === "%") {
        this.expandParameterEntityReference();
        continue;
      }
      this.fail("Unsupported markup declaration in the internal DTD subset");
    }
  }

  private expandParameterEntityReference(): void {
    this.pos++;
    const name = this.readName();
    if (this.peek() !== ";")
      this.fail("Expected ';' after parameter entity reference");
    this.pos++;
    const value = this.context.parameterEntities.get(name);
    if (value === undefined)
      this.fail(`Undefined parameter entity '%${name};'`);
    if (value === null)
      this.fail(`External parameter entity '%${name};' is unsupported`);
    if (this.context.expansionStack.includes(name))
      this.fail(`Recursive parameter entity '%${name};'`);
    this.context.expansions++;
    if (this.context.expansions > this.context.maxEntityExpansions)
      this.fail(
        `Exceeded the maximum entity expansion count of ${this.context.maxEntityExpansions}`,
      );
    this.context.expansionStack.push(name);
    try {
      const parser = new XMLParser(
        value,
        {
          preserveComments: this.preserveComments,
          preserveProcessingInstructions: this.preservePIs,
        },
        true,
        this.context,
      );
      parser.parseInternalSubsetFragment();
    } finally {
      this.context.expansionStack.pop();
    }
  }

  private expandParameterReferences(value: string): string {
    let out = "";
    let index = 0;
    while (index < value.length) {
      if (value[index] !== "%") {
        out += value[index++];
        continue;
      }
      namePattern.lastIndex = index + 1;
      const match = namePattern.exec(value);
      if (!match || value[index + 1 + match[0].length] !== ";") {
        out += "%";
        index++;
        continue;
      }
      const name = match[0];
      const replacement = this.context.parameterEntities.get(name);
      if (replacement === undefined)
        this.fail(`Undefined parameter entity '%${name};'`);
      if (replacement === null)
        this.fail(`External parameter entity '%${name};' is unsupported`);
      if (this.context.expansionStack.includes(name))
        this.fail(`Recursive parameter entity '%${name};'`);
      this.context.expansions++;
      if (this.context.expansions > this.context.maxEntityExpansions)
        this.fail(
          `Exceeded the maximum entity expansion count of ${this.context.maxEntityExpansions}`,
        );
      this.context.expansionStack.push(name);
      try {
        out += this.expandParameterReferences(replacement);
      } finally {
        this.context.expansionStack.pop();
      }
      index += 1 + name.length + 1;
    }
    return out;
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
    this.requireWhitespace("Expected whitespace after the entity name");
    let entity: Entity;
    let parameterValue: string | null | undefined;
    if (this.peek() === '"' || this.peek() === "'") {
      const value = this.expandParameterReferences(this.readQuoted());
      entity = { kind: "internal", value };
      parameterValue = value;
    } else if (this.text.startsWith("SYSTEM", this.pos)) {
      this.pos += 6;
      this.requireWhitespace("Expected whitespace after SYSTEM");
      this.readQuoted();
      entity = { kind: "external" };
      parameterValue = null;
    } else if (this.text.startsWith("PUBLIC", this.pos)) {
      this.pos += 6;
      this.requireWhitespace("Expected whitespace after PUBLIC");
      this.readQuoted();
      this.requireWhitespace(
        "Expected whitespace before the public system identifier",
      );
      this.readQuoted();
      entity = { kind: "external" };
      parameterValue = null;
    } else {
      this.fail("Expected an entity value or external identifier");
    }
    this.skipWhitespace();
    if (!parameter && this.text.startsWith("NDATA", this.pos)) {
      this.pos += 5;
      this.requireWhitespace("Expected whitespace after NDATA");
      this.readName();
      entity = { kind: "unparsed" };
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

  private parseAttlistDeclaration(): void {
    this.pos += 9; // <!ATTLIST
    this.requireWhitespace("Expected whitespace after <!ATTLIST");
    const elementName = this.readName();
    const defaults =
      this.context.defaults.get(elementName) ?? new Map<string, string>();
    this.context.defaults.set(elementName, defaults);
    while (true) {
      this.skipWhitespace();
      if (this.peek() === ">") {
        this.pos++;
        return;
      }
      const attributeName = this.readName();
      this.requireWhitespace("Expected whitespace after the attribute name");
      this.skipWhitespace();
      this.parseAttributeType();
      this.skipWhitespace();
      if (this.text.startsWith("#REQUIRED", this.pos)) {
        this.pos += 9;
      } else if (this.text.startsWith("#IMPLIED", this.pos)) {
        this.pos += 8;
      } else if (this.text.startsWith("#FIXED", this.pos)) {
        this.pos += 6;
        this.requireWhitespace("Expected whitespace after #FIXED");
        const value = this.readQuoted();
        if (!defaults.has(attributeName)) defaults.set(attributeName, value);
      } else if (this.peek() === '"' || this.peek() === "'") {
        const value = this.readQuoted();
        if (!defaults.has(attributeName)) defaults.set(attributeName, value);
      } else {
        this.fail("Expected an attribute default declaration");
      }
    }
  }

  private parseAttributeType(): void {
    if (this.peek() === "(") {
      this.pos++;
      while (!this.eof() && this.peek() !== ")") {
        if (this.peek() === '"' || this.peek() === "'")
          this.fail("Unexpected quoted value in attribute type");
        this.pos++;
      }
      if (this.peek() !== ")") this.fail("Unterminated attribute type");
      this.pos++;
      return;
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
  }

  private skipMarkupDeclaration(): void {
    this.pos += 2; // <!
    while (!this.eof()) {
      if (this.peek() === '"' || this.peek() === "'") {
        this.readQuoted();
        continue;
      }
      if (this.text.startsWith("<!--", this.pos)) {
        this.parseComment();
        continue;
      }
      if (this.peek() === ">") {
        this.pos++;
        return;
      }
      this.pos++;
    }
    this.fail("Unterminated markup declaration");
  }
}

function normalize(input: string): string {
  return input.replace(/\r\n?/g, "\n");
}

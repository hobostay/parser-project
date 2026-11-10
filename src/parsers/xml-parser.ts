import { ParseError } from "../core/errors.js";
import { setEntry } from "../core/records.js";

export type XMLNode = XMLElement | XMLText;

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

const invalidChar =
  /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const namePattern = /[A-Za-z_:][A-Za-z0-9_.:-]*/y;
const whitespace = /[ \t\r\n]*/y;
const declaration =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])[Uu][Tt][Ff]-8\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(["'])(?:yes|no)\3)?[ \t\r\n]*\?>/y;
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function parseXML(input: string): XMLNode {
  let pos = input.startsWith("\uFEFF") ? 1 : 0;

  function fail(message: string, offset = pos): never {
    throw new ParseError("XML", message, input, offset);
  }

  function take(token: string): boolean {
    if (!input.startsWith(token, pos)) return false;
    pos += token.length;
    return true;
  }

  function skipWhitespace(): boolean {
    whitespace.lastIndex = pos;
    whitespace.exec(input);
    const skipped = whitespace.lastIndex > pos;
    pos = whitespace.lastIndex;
    return skipped;
  }

  function readName(): string {
    namePattern.lastIndex = pos;
    const match = namePattern.exec(input);
    if (!match) fail("Expected an XML name");
    pos = namePattern.lastIndex;
    return match[0];
  }

  function readComment(): boolean {
    if (!take("<!--")) return false;
    const end = input.indexOf("--", pos);
    if (end < 0) fail("Unterminated comment");
    if (input[end + 2] !== ">")
      fail("Comment cannot contain '--' or end with '-'", end);
    pos = end + 3;
    return true;
  }

  function skipMisc(): void {
    do {
      skipWhitespace();
    } while (readComment());
  }

  function rejectMarkup(): void {
    if (input.startsWith("<!", pos) || input.startsWith("<?", pos)) {
      fail("Unsupported markup (DTD, CDATA, or processing instruction)");
    }
  }

  function decode(raw: string, start: number, attribute = false): string {
    // Normalize literal whitespace before decoding references.
    const normalize = (chunk: string): string => {
      const normalized = chunk.replace(/\r\n?/g, "\n");
      return attribute ? normalized.replace(/[\t\n]/g, " ") : normalized;
    };
    const pieces: string[] = [];
    let cursor = 0;
    const reference = /&(?:#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/y;
    let amp = raw.indexOf("&");
    while (amp >= 0) {
      pieces.push(normalize(raw.slice(cursor, amp)));
      reference.lastIndex = amp;
      const match = reference.exec(raw);
      if (!match) fail("Malformed entity reference", start + amp);
      const name = match[0].slice(1, -1);
      if (name.startsWith("#")) {
        const hex = name[1] === "x";
        const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (code > 0x10ffff)
          fail("Character reference is out of range", start + amp);
        const char = String.fromCodePoint(code);
        if (invalidChar.test(char))
          fail("Invalid XML character reference", start + amp);
        pieces.push(char);
      } else {
        if (!Object.hasOwn(entities, name))
          fail(`Unknown XML entity '&${name};'`, start + amp);
        pieces.push(entities[name]);
      }
      cursor = reference.lastIndex;
      amp = raw.indexOf("&", cursor);
    }
    pieces.push(normalize(raw.slice(cursor)));
    return pieces.join("");
  }

  function readElement(): XMLElement {
    rejectMarkup();
    if (!take("<")) fail("Expected an opening element tag");
    const name = readName();
    const attributes: Record<string, string> = {};
    const children: XMLNode[] = [];
    const element: XMLElement = { type: "element", name, attributes, children };

    while (true) {
      const separated = skipWhitespace();
      if (take("/>")) return element;
      if (take(">")) break;
      if (!separated)
        fail("Expected whitespace before an attribute or the end of the tag");
      const start = pos;
      const attributeName = readName();
      if (Object.hasOwn(attributes, attributeName))
        fail("Duplicate attribute", start);
      skipWhitespace();
      if (!take("=")) fail("Expected '=' after attribute name");
      skipWhitespace();
      const quote = input[pos];
      if (quote !== '"' && quote !== "'")
        fail("Expected a quoted attribute value");
      const valueStart = ++pos;
      const end = input.indexOf(quote, pos);
      if (end < 0) fail("Unterminated attribute value");
      const raw = input.slice(pos, end);
      const lessThan = raw.indexOf("<");
      if (lessThan >= 0)
        fail("Unescaped '<' in attribute value", valueStart + lessThan);
      setEntry(attributes, attributeName, decode(raw, valueStart, true));
      pos = end + 1;
    }

    while (pos < input.length) {
      const start = pos;
      if (take("</")) {
        const closing = readName();
        if (closing !== name)
          fail(`Expected </${name}>, found </${closing}>`, start);
        skipWhitespace();
        if (!take(">")) fail("Expected '>' after closing tag name");
        return element;
      }
      if (readComment()) continue;
      if (input[pos] === "<") {
        children.push(readElement());
        continue;
      }
      const end = input.indexOf("<", pos);
      pos = end < 0 ? input.length : end;
      const raw = input.slice(start, pos);
      const delimiter = raw.indexOf("]]>");
      if (delimiter >= 0) fail("Unexpected ']]>' in text", start + delimiter);
      children.push({ type: "text", value: decode(raw, start) });
    }
    fail(`Unclosed element <${name}>`);
  }

  const bad = input.search(invalidChar);
  if (bad >= 0) fail("Invalid XML character", bad);
  if (/^<\?xml(?=[ \t\r\n?])/.test(input.slice(pos))) {
    declaration.lastIndex = pos;
    if (!declaration.exec(input))
      fail("Expected a valid XML 1.0 declaration with UTF-8 encoding");
    pos = declaration.lastIndex;
  }
  skipMisc();
  const root = readElement();
  skipMisc();
  rejectMarkup();
  if (pos !== input.length) fail("Unexpected content after the root element");
  return root;
}

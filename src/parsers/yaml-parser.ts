import { ParseError } from "../core/errors.js";
import { setEntry } from "../core/records.js";

type Value =
  | null
  | boolean
  | number
  | string
  | Value[]
  | { [key: string]: Value };
type Line = { indent: number; text: string; offset: number };

// Reject raw control characters and unpaired surrogates.
const invalidChar =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\uD800-\uDFFF\uFFFE\uFFFF]/u;
const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/;
const sequence = /^-(?: +|$)/;
const mappingColon = /:(?= |$)/;
const decimal = /^[+-]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
const escapes: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  n: "\n",
  r: "\r",
  t: "\t",
};

// Quotes only begin a token at the start of a line, item, or mapping value.
function stripComment(text: string): string {
  let tokenStart = true;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "#" && (i === 0 || /[ \t]/.test(text[i - 1]))) {
      return text.slice(0, i).replace(/ +$/, "");
    }
    if (char === " " || char === "\t") continue;
    if (tokenStart && (char === '"' || char === "'")) {
      const match = quoted.exec(text.slice(i));
      if (!match) return text;
      i += match[0].length - 1;
      tokenStart = false;
    } else {
      tokenStart =
        (char === ":" || (char === "-" && tokenStart)) && text[i + 1] === " ";
    }
  }
  return text.replace(/ +$/, "");
}

export function parseYAML(input: string): unknown {
  const lines: Line[] = [];
  let cursor = 0;

  function fail(message: string, offset: number): never {
    throw new ParseError("YAML", message, input, offset);
  }

  function rejectIndicators(text: string, offset: number): void {
    if (
      /^(?:---|\.\.\.)(?: |$)|^[&*!\[\]{}|>%@\x60,]|^[?:-](?: |$)/.test(text)
    ) {
      fail("Unsupported YAML syntax", offset);
    }
  }

  if (input.startsWith("\uFEFF")) fail("UTF-8 BOM is unsupported", 0);

  const bad = input.search(invalidChar);
  if (bad >= 0) fail("Invalid YAML character", bad);

  for (const match of input.matchAll(/[^\r\n]+/g)) {
    const raw = match[0];
    const indent = /^ */.exec(raw)![0].length;
    const offset = match.index + indent;
    const content = raw.slice(indent);
    const tab = content.indexOf("\t");
    if (tab >= 0) fail("Literal tabs are unsupported", offset + tab);
    const text = stripComment(content);
    if (text) lines.push({ indent, text, offset });
  }

  function colonIndex(text: string): number {
    if (text.startsWith('"') || text.startsWith("'")) {
      const match = quoted.exec(text);
      if (!match) return -1;
      const suffix = text.slice(match[0].length);
      const separator = /^ *:(?= |$)/.exec(suffix);
      return separator ? match[0].length + separator[0].length - 1 : -1;
    }
    return text.search(mappingColon);
  }

  function stringValue(text: string, offset: number): string {
    if (text.startsWith('"') || text.startsWith("'")) {
      if (quoted.exec(text)?.[0] !== text) {
        fail("Expected a complete single-line quoted string", offset);
      }
      const body = text.slice(1, -1);
      if (text[0] === "'") return body.replaceAll("''", "'");
      return body.replace(
        /\\(?:u[0-9a-fA-F]{4}|.)/g,
        (token, index: number) => {
          if (token.length === 6)
            return String.fromCharCode(Number.parseInt(token.slice(2), 16));
          const char = token[1];
          if (!Object.hasOwn(escapes, char))
            fail("Unsupported string escape", offset + index + 1);
          return escapes[char];
        },
      );
    }
    rejectIndicators(text, offset);
    if (mappingColon.test(text))
      fail("Unexpected ':' in a plain scalar", offset);
    return text;
  }

  function scalar(text: string, offset: number): Value {
    const value = stringValue(text, offset);
    if (text.startsWith('"') || text.startsWith("'")) return value;
    if (/^null$/i.test(value) || value === "~") return null;
    if (/^true$/i.test(value)) return true;
    if (/^false$/i.test(value)) return false;
    if (decimal.test(value)) {
      const number = Number(value);
      if (!Number.isFinite(number))
        fail("Number is outside the supported range", offset);
      return number;
    }
    if (
      /^[+-]?(?:\.(?:inf|nan|\d.*)|0\d+|\d[\d_]*(?:_[\d_]*|\.)|0[xob][\da-f_]+)$/i.test(
        value,
      )
    ) {
      fail("Unsupported numeric syntax", offset);
    }
    return value;
  }

  function nested(parent: Line): Value {
    const next = lines[cursor];
    return next && next.indent > parent.indent ? block(next.indent) : null;
  }

  function readMapping(indent: number, first: Line): Record<string, Value> {
    const record: Record<string, Value> = {};
    let line = first;
    while (true) {
      const { text, offset } = line;
      const colon = colonIndex(text);
      if (colon < 1 || sequence.test(text))
        fail("Expected a mapping entry", offset);
      const keyText = text.slice(0, colon).replace(/ +$/, "");
      const key = stringValue(keyText, offset);
      if (keyText === "<<") fail("Merge keys are unsupported", offset);
      if (Object.hasOwn(record, key)) fail("Duplicate mapping key", offset);
      const rest = text.slice(colon + 1);
      const value = rest.replace(/^ +/, "");
      setEntry(
        record,
        key,
        value
          ? scalar(value, offset + text.length - value.length)
          : nested(line),
      );
      const next = lines[cursor];
      if (!next || next.indent !== indent) return record;
      cursor++;
      line = next;
    }
  }

  function block(indent: number): Value {
    const first = lines[cursor++];
    if (sequence.test(first.text)) {
      const items: Value[] = [];
      let line = first;
      while (true) {
        const prefix = sequence.exec(line.text);
        if (!prefix) fail("Expected a list item", line.offset);
        const text = line.text.slice(prefix[0].length);
        const offset = line.offset + prefix[0].length;
        if (!text) {
          items.push(nested(line));
        } else if (colonIndex(text) >= 0) {
          items.push(
            readMapping(indent + prefix[0].length, {
              text,
              offset,
              indent: indent + prefix[0].length,
            }),
          );
        } else {
          items.push(scalar(text, offset));
        }
        const next = lines[cursor];
        if (!next || next.indent !== indent) return items;
        cursor++;
        line = next;
      }
    }
    if (colonIndex(first.text) >= 0) return readMapping(indent, first);
    return scalar(first.text, first.offset);
  }

  if (!lines.length) return null;
  if (lines[0].indent !== 0)
    fail("Root must start at column 1", lines[0].offset);
  const result = block(0);
  if (cursor < lines.length) {
    rejectIndicators(lines[cursor].text, lines[cursor].offset);
    fail("Unexpected indentation or extra content", lines[cursor].offset);
  }
  return result;
}

import { ParseError } from "../core/errors.js";
import { setEntry } from "../core/records.js";

type Value =
  | null
  | boolean
  | number
  | string
  | Value[]
  | { [key: string]: Value };

export interface JSONParseOptions {
  /**
   * Maximum number of nested arrays and objects. Defaults to 1000. Use
   * `Infinity` to remove the guard (deeply nested input can then exhaust the
   * JavaScript call stack).
   */
  maxDepth?: number;
  /** Ignore one leading U+FEFF byte order mark. Defaults to false. */
  allowBOM?: boolean;
  /**
   * Return number literals as JavaScript numbers (default) or as their exact
   * source text so no precision is lost.
   */
  numbers?: "number" | "string";
  /** Keep the last duplicate object value (default) or reject duplicates. */
  duplicateKeys?: "last" | "error";
}

const DEFAULT_MAX_DEPTH = 1000;
const whitespace = /[ \t\r\n]*/y;
const numberPattern = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const escapes: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

export function parseJSON(
  input: string,
  options: JSONParseOptions = {},
): unknown {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 0))
    throw new RangeError("maxDepth must be a non-negative integer or Infinity");
  const allowBOM = options.allowBOM ?? false;
  const numberMode = options.numbers ?? "number";
  const duplicateKeys = options.duplicateKeys ?? "last";

  let pos = allowBOM && input.startsWith("\uFEFF") ? 1 : 0;

  function fail(message: string, offset = pos): never {
    throw new ParseError("JSON", message, input, offset);
  }

  function skip(): void {
    whitespace.lastIndex = pos;
    whitespace.exec(input);
    pos = whitespace.lastIndex;
  }

  function take(char: string): boolean {
    if (input[pos] !== char) return false;
    pos++;
    return true;
  }

  function readString(): string {
    pos++;
    const pieces: string[] = [];
    let start = pos;
    while (pos < input.length) {
      const char = input[pos];
      if (char === '"') {
        pieces.push(input.slice(start, pos++));
        return pieces.join("");
      }
      if (char.charCodeAt(0) < 0x20) fail("Unescaped control character");
      if (char !== "\\") {
        pos++;
        continue;
      }

      pieces.push(input.slice(start, pos++));
      const escape = input[pos];
      if (escape === "u") {
        pos++;
        const hex = input.slice(pos, pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex))
          fail("Expected four Unicode hex digits");
        pieces.push(String.fromCharCode(Number.parseInt(hex, 16)));
        pos += 4;
      } else {
        if (!Object.hasOwn(escapes, escape)) fail("Invalid string escape");
        pieces.push(escapes[escape]);
        pos++;
      }
      start = pos;
    }
    fail("Unterminated string");
  }

  function readValue(depth: number): Value {
    skip();
    switch (input[pos]) {
      case '"':
        return readString();
      case "{":
        return readObject(depth);
      case "[":
        return readArray(depth);
    }

    for (const [word, value] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (input.startsWith(word, pos)) {
        pos += word.length;
        return value;
      }
    }

    numberPattern.lastIndex = pos;
    const match = numberPattern.exec(input);
    if (match) {
      pos = numberPattern.lastIndex;
      if (/[0-9.eE]/.test(input[pos] ?? "")) fail("Invalid number");
      return numberMode === "string" ? match[0] : Number(match[0]);
    }
    return fail("Expected a JSON value");
  }

  function enterContainer(depth: number): void {
    if (depth > maxDepth)
      fail(`Exceeded the maximum nesting depth of ${maxDepth}`);
  }

  function readArray(depth: number): Value[] {
    enterContainer(depth);
    pos++;
    skip();
    const items: Value[] = [];
    if (take("]")) return items;
    do {
      items.push(readValue(depth + 1));
      skip();
      if (take("]")) return items;
    } while (take(","));
    return fail("Expected ',' or ']'");
  }

  function readObject(depth: number): Record<string, Value> {
    enterContainer(depth);
    pos++;
    skip();
    const record: Record<string, Value> = {};
    if (take("}")) return record;
    do {
      skip();
      if (input[pos] !== '"') fail("Expected a quoted object key");
      const keyStart = pos;
      const key = readString();
      if (duplicateKeys === "error" && Object.hasOwn(record, key))
        fail("Duplicate object key", keyStart);
      skip();
      if (!take(":")) fail("Expected ':'");
      setEntry(record, key, readValue(depth + 1));
      skip();
      if (take("}")) return record;
    } while (take(","));
    return fail("Expected ',' or '}'");
  }

  const value = readValue(1);
  skip();
  if (pos !== input.length) fail("Unexpected content after the JSON value");
  return value;
}

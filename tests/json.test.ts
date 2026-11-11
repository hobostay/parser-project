import { describe, expect, it } from "vitest";
import { ParseError, parseJSON } from "../src/index.js";

describe("parseJSON", () => {
  it("parses nested containers, literals, and whitespace", () => {
    expect(
      parseJSON(' \t\r\n {"rows":[true, false, null, {"a":[]}, {}]} '),
    ).toEqual({
      rows: [true, false, null, { a: [] }, {}],
    });
  });

  it("decodes all escapes and preserves UTF-16 surrogate units", () => {
    expect(
      parseJSON(String.raw`"\" \\ \/ \b \f \n \r \t \u4e2d\uD83D\uDE00"`),
    ).toBe('" \\ / \b \f \n \r \t 中😀');
    expect(parseJSON(String.raw`"\uD800"`)).toBe("\uD800");
  });

  it("supports JSON numbers with JavaScript number semantics", () => {
    expect(parseJSON("[0,-0,2.5,-3.5e+2,1E-2,1e400]")).toEqual([
      0,
      -0,
      2.5,
      -350,
      0.01,
      Infinity,
    ]);
  });

  it("uses the final duplicate value and stores __proto__ as data", () => {
    const result = parseJSON('{"x":1,"x":2,"__proto__":{"x":3}}');
    expect(result).toEqual({ x: 2, ["__proto__"]: { x: 3 } });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });

  it.each([
    "",
    " \t",
    "\uFEFF1",
    "\u00a01",
    "[1,]",
    '{"a":1,}',
    '{"a" 1}',
    "{a:1}",
    "true false",
    "// comment\nnull",
    "null /* comment */",
    "+1",
    "01",
    "-01",
    ".1",
    "1.",
    "1e+",
    "Infinity",
    "NaN",
    '"\n"',
    '"unterminated',
    String.raw`"\x41"`,
    String.raw`"\u12x4"`,
    '"dangling\\',
  ])("rejects invalid JSON %j", (input) => {
    expect(() => parseJSON(input)).toThrow(ParseError);
  });

  it("reports one-based coordinates in CRLF input", () => {
    expect(() => parseJSON("[\r\n  0,\r\n  ]")).toThrow(
      /JSON line 3, column 3/,
    );
  });

  it("guards nesting depth instead of overflowing the call stack", () => {
    const atLimit = "[".repeat(1000) + "]".repeat(1000);
    expect(() => parseJSON(atLimit)).not.toThrow();
    expect(() => parseJSON("[" + atLimit + "]")).toThrow(
      /maximum nesting depth of 1000/,
    );
    expect(() => parseJSON("[[[0]]]", { maxDepth: 2 })).toThrow(ParseError);
    expect(parseJSON("[[[0]]]", { maxDepth: 3 })).toEqual([[[0]]]);
    expect(parseJSON("0", { maxDepth: 0 })).toBe(0);
    expect(() => parseJSON("[]", { maxDepth: 0 })).toThrow(ParseError);
    expect(() => parseJSON("1", { maxDepth: 1.5 })).toThrow(RangeError);
    expect(() => parseJSON("1", { maxDepth: -1 })).toThrow(RangeError);
  });

  it("optionally skips one leading byte order mark", () => {
    expect(() => parseJSON("\uFEFF{}")).toThrow(ParseError);
    expect(parseJSON("\uFEFF{}", { allowBOM: true })).toEqual({});
    expect(parseJSON("\uFEFF[1]", { allowBOM: true })).toEqual([1]);
    expect(() => parseJSON(" \uFEFF{}", { allowBOM: true })).toThrow(
      ParseError,
    );
    expect(() => parseJSON("\uFEFF\uFEFF{}", { allowBOM: true })).toThrow(
      ParseError,
    );
  });

  it("optionally preserves the exact text of number literals", () => {
    expect(
      parseJSON('[9007199254740993,1.20e+03,-0,1E400,"7"]', {
        numbers: "string",
      }),
    ).toEqual(["9007199254740993", "1.20e+03", "-0", "1E400", "7"]);
    expect(
      parseJSON('{"n":0.00000000000000000001}', { numbers: "string" }),
    ).toEqual({
      n: "0.00000000000000000001",
    });
    expect(parseJSON("[1,2.5]", { numbers: "number" })).toEqual([1, 2.5]);
  });

  it("optionally rejects duplicate object keys", () => {
    expect(parseJSON('{"a":1,"a":2}')).toEqual({ a: 2 });
    expect(() =>
      parseJSON('{"a":1,"a":2}', { duplicateKeys: "error" }),
    ).toThrow(/Duplicate object key/);
    expect(() =>
      parseJSON('{"__proto__":1,"__proto__":2}', { duplicateKeys: "error" }),
    ).toThrow(/Duplicate object key/);
  });
});

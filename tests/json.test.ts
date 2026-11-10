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
});

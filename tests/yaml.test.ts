import { describe, expect, it } from "vitest";
import { ParseError, parseYAML } from "../src/index.js";

describe("parseYAML", () => {
  it("parses compact mapping items, nested lists and maps, and omitted values", () => {
    expect(
      parseYAML(`
# inventory
items:
  - name: first
    values:
      - 2
      - true
      - # omitted item
  -
    name: second
    metadata:
      absent:
ready: FALSE
`),
    ).toEqual({
      items: [
        { name: "first", values: [2, true, null] },
        { name: "second", metadata: { absent: null } },
      ],
      ready: false,
    });
  });

  it("parses quoted keys and strings, comments, and plain URL fragments", () => {
    expect(
      parseYAML(String.raw`"a: #": "one\n\u4e2d # two" # comment
quote: 'it''s # fine'
url: https://example.test/a#fragment # comment
name: O'Brien # comment
quoted: "null"
`),
    ).toEqual({
      "a: #": "one\n中 # two",
      quote: "it's # fine",
      url: "https://example.test/a#fragment",
      name: "O'Brien",
      quoted: "null",
    });
  });

  it.each([
    ["", null],
    ["  \r\n # comment\r\n", null],
    ["~", null],
    ["x: \u00a0text\u00a0 # note", { x: "\u00a0text\u00a0" }],
    ["-2.5e+2", -250],
    ["- -2\n- Null", [-2, null]],
    ["-\n  - 1\n  - 2\n- 3", [[1, 2], 3]],
    ["__proto__: value", { ["__proto__"]: "value" }],
  ])("parses %j", (input, value) => {
    expect(parseYAML(input as string)).toEqual(value);
  });

  it.each([
    "x: 1\nx: 2",
    'x: "bad',
    "a:\n  b: 1\n c: 2",
    "a:\n\tb: 1",
    "a:\tb",
    "a: one: two",
    "a: 1\n  b: 2",
    "a:\n- b",
    "a: 1\n- b",
    "a: &id 2",
    "a: *id",
    "a: !!str 2",
    "a: !custom {k: v}",
    "a: [1, 2]",
    "a: {k: v}",
    "---\na: 1\n---\na: 2",
    "a: 1\n...",
    "%YAML 1.2",
    "a: |\n  line",
    "a: >\n  line",
    "? [one, two]\n: value",
    "<<: a",
    "a: .inf",
    "a: 0x10",
    "a: 1e999",
    String.raw`a: "\q"`,
    "\uFEFFa: 1",
    "- - nested",
    "a: multiline\n  continuation",
    "a: \0",
    "a: \uD800",
  ])("rejects malformed or unsupported YAML %j", (input) => {
    expect(() => parseYAML(input)).toThrow(ParseError);
  });

  it("reports the position of an unsupported scalar", () => {
    expect(() => parseYAML("a:\r\n  b: *missing")).toThrow(
      /YAML line 2, column 6.*Unsupported/,
    );
  });
});

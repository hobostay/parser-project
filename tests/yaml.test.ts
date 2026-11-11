import { describe, expect, it } from "vitest";
import {
  ParseError,
  parseYAML,
  parseYAMLBytes,
  parseYAMLStream,
  parseYAMLStreamBytes,
} from "../src/index.js";

describe("parseYAML block structure", () => {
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

  it("supports indentless sequences and compact nested collections", () => {
    expect(
      parseYAML(`
a:
- b
- c:
    d: 1
- - e
  - f
- g: 2
  h: 3
`),
    ).toEqual({
      a: ["b", { c: { d: 1 } }, ["e", "f"], { g: 2, h: 3 }],
    });
  });

  it("parses explicit keys, empty keys, and alias keys", () => {
    expect(parseYAML("? a\n: 1\n? b\n")).toEqual({ a: 1, b: null });
    expect(parseYAML(": a\n: b")).toEqual({ null: "b" });
    expect(parseYAML("base: &a key\n*a : value")).toEqual({
      base: "key",
      key: "value",
    });
  });

  it("keeps the last duplicate key by default and can reject duplicates", () => {
    expect(parseYAML("x: 1\nx: 2")).toEqual({ x: 2 });
    expect(() => parseYAML("x: 1\nx: 2", { duplicateKeys: "error" })).toThrow(
      /Duplicate mapping key/,
    );
  });

  it("stores __proto__ as an own data property", () => {
    const result = parseYAML("__proto__: value") as Record<string, unknown>;
    expect(result).toEqual({ ["__proto__"]: "value" });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });

  it("folds multi-line plain scalars and rejects nested mapping values", () => {
    expect(parseYAML("a: one\n  two\n\n  three")).toEqual({
      a: "one two\nthree",
    });
    expect(() => parseYAML("a: one: two")).toThrow(ParseError);
    expect(() => parseYAML("a: 1\n  b: 2")).toThrow(ParseError);
  });
});

describe("parseYAML flow collections", () => {
  it("parses nested, multiline, and compact flow nodes", () => {
    expect(
      parseYAML(`
flow: [a,
 b, {c: [1, 2], "d": 3}]
map: {x: 1,
      y: [true, null]}
`),
    ).toEqual({
      flow: ["a", "b", { c: [1, 2], d: 3 }],
      map: { x: 1, y: [true, null] },
    });
  });

  it("supports single-pair entries, empty keys, and adjacent colons", () => {
    expect(parseYAML("[a: b, c]")).toEqual([{ a: "b" }, "c"]);
    expect(parseYAML("[? a : b]")).toEqual([{ a: "b" }]);
    expect(parseYAML("[: empty]")).toEqual([{ null: "empty" }]);
    expect(parseYAML("{: empty}")).toEqual({ null: "empty" });
    expect(parseYAML('{"a":1,"b"::x}')).toEqual({ a: 1, b: ":x" });
    expect(parseYAML("{a:1}")).toEqual({ "a:1": null });
  });

  it("ignores comments and permits trailing commas", () => {
    expect(parseYAML("[a, # note\n b,]")).toEqual(["a", "b"]);
    expect(parseYAML("{a: 1, # note\n b: 2,}")).toEqual({ a: 1, b: 2 });
  });
});

describe("parseYAML scalars", () => {
  it("resolves the YAML 1.2 core schema", () => {
    expect(
      parseYAML(`
nulls: [~, null, Null, NULL]
bools: [true, True, TRUE, false, FALSE]
ints: [0, -0, +12, 0o17, 0x1f]
floats: [1.5, .5, -2.5e+2, 1e3, .inf, -.Inf, .nan]
strings: [yes, on, 2024-01-01, 1_000, "12"]
`),
    ).toEqual({
      nulls: [null, null, null, null],
      bools: [true, true, true, false, false],
      ints: [0, -0, 12, 15, 31],
      floats: [1.5, 0.5, -250, 1000, Infinity, -Infinity, NaN],
      strings: ["yes", "on", "2024-01-01", "1_000", "12"],
    });
  });

  it("can preserve number literals as text", () => {
    expect(
      parseYAML("big: 9007199254740993\nhex: 0x10\nfloat: 1.50\n", {
        numbers: "string",
      }),
    ).toEqual({ big: "9007199254740993", hex: "0x10", float: "1.50" });
  });

  it("decodes quoted strings, escapes, and line folding", () => {
    expect(
      parseYAML(String.raw`
double: "a\nb\t\u4e2d\x41\U0001F600 \ "
single: 'it''s
  folded'
multiline: "one
  two

  three"
`),
    ).toEqual({
      double: "a\nb\t中A😀  ",
      single: "it's folded",
      multiline: "one two\nthree",
    });
  });

  it("parses literal and folded block scalars with chomping", () => {
    expect(
      parseYAML(`
literal: |
  a
    b
clip: >
  a
  b

  c
strip: |-
  a

keep: |+
  a

indented: |2
    x
`),
    ).toEqual({
      literal: "a\n  b\n",
      clip: "a b\nc\n",
      strip: "a",
      keep: "a\n\n",
      indented: "  x\n",
    });
  });

  it("supports folded more-indented lines and root block scalars", () => {
    expect(parseYAML(">\n  a\n    b\n  c\n")).toBe("a\n  b\nc\n");
    expect(parseYAML("--- |\nzero\n")).toBe("zero\n");
  });
});

describe("parseYAML anchors, aliases, tags, and merges", () => {
  it("resolves aliases and permits recursive structures", () => {
    const shared = parseYAML("a: &x [1]\nb: *x") as {
      a: number[];
      b: number[];
    };
    expect(shared.b).toBe(shared.a);
    const value = parseYAML("a: &x [*x]") as { a: unknown[] };
    expect(value.a[0]).toBe(value.a);
  });

  it("applies merge keys from mappings and sequences of mappings", () => {
    expect(
      parseYAML(`
base: &base {a: 1, b: 2}
other: &other {b: 3, c: 4}
merged:
  <<: [*base, *other]
  b: 9
`),
    ).toEqual({
      base: { a: 1, b: 2 },
      other: { b: 3, c: 4 },
      merged: { b: 9, a: 1, c: 4 },
    });
  });

  it("resolves standard tags, custom tags, and non-specific tags", () => {
    expect(
      parseYAML(`
str: !!str 12
int: !!int "0x10"
null: !!null ""
bool: !!bool "true"
float: !!float "1.5"
custom: !custom 5
nonspecific: ! 12
set: !!set {a, b}
`),
    ).toEqual({
      str: "12",
      int: 16,
      null: null,
      bool: true,
      float: 1.5,
      custom: 5,
      nonspecific: "12",
      set: { a: null, b: null },
    });
  });

  it("decodes !!binary into bytes and expands %TAG handles", () => {
    expect(parseYAML("data: !!binary aGVsbG8=")).toEqual({
      data: Uint8Array.from([104, 101, 108, 108, 111]),
    });
    expect(
      parseYAML("%TAG !e! tag:example.com,2000:app/\n---\nvalue: !e!foo 5\n"),
    ).toEqual({ value: 5 });
    expect(
      parseYAML("%TAG !! tag:example.com,2000:app/\n---\nvalue: !!int 1 - 3\n"),
    ).toEqual({ value: "1 - 3" });
  });

  it("stringifies complex mapping keys", () => {
    expect(parseYAML("? [a, b]\n: c")).toEqual({ '["a","b"]': "c" });
  });
});

describe("parseYAML streams and options", () => {
  it("accepts a leading BOM and document markers", () => {
    expect(parseYAML("\uFEFFa: 1")).toEqual({ a: 1 });
    expect(parseYAML("---\na: 1\n...\n")).toEqual({ a: 1 });
    expect(parseYAML("--- foo\n")).toBe("foo");
  });

  it("parses multiple documents only when requested", () => {
    const stream = "---\na: 1\n---\nb: 2\n";
    expect(() => parseYAML(stream)).toThrow(/Multiple documents/);
    expect(parseYAML(stream, { documents: "first" })).toEqual({ a: 1 });
    expect(parseYAML(stream, { documents: "all" })).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
    expect(parseYAMLStream(stream)).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("allows a bare document after an explicit document end", () => {
    expect(parseYAML("a: 1\n...\nb: 2", { documents: "all" })).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
  });

  it("handles directives and rejects duplicates or trailing words", () => {
    expect(parseYAML("%YAML 1.3\n---\nnull")).toBe(null);
    expect(parseYAML('%FOO bar baz\n---\n"ok"')).toBe("ok");
    expect(() => parseYAML("%YAML 1.2\n%YAML 1.2\n---\n")).toThrow(
      /Duplicate %YAML/,
    );
    expect(() => parseYAML("%YAML 1.2 foo\n---\n")).toThrow(ParseError);
  });

  it("enforces nesting depth and alias count limits", () => {
    expect(() => parseYAML("[[[1]]]", { maxDepth: 2 })).toThrow(ParseError);
    expect(parseYAML("[[1]]", { maxDepth: 10 })).toEqual([[1]]);
    expect(() =>
      parseYAML("a: &x 1\nb: [*x, *x]", { maxAliasCount: 1 }),
    ).toThrow(/maximum alias count/);
  });
});

describe("parseYAML errors", () => {
  it.each([
    'x: "bad',
    "a:\n  b: 1\n c: 2",
    "a:\n\tb: 1",
    "a: one: two",
    "a: 1\n- b",
    "a: *missing",
    "a: &x 1\nb: &y *x",
    "a: 1e999",
    String.raw`a: "\q"`,
    "a: \0",
    "a: \uD800",
    "a: !!int nope",
    "a: |0\n  x",
    "flow: [a,\nb]",
    "[ key\n : value ]",
    "[\n---\n]",
    "[-]",
    "@value",
    "%YAML 1.2\n%YAML 1.2\n---\n",
  ])("rejects invalid YAML %j", (input) => {
    expect(() => parseYAML(input)).toThrow(ParseError);
  });

  it("reports undefined alias positions", () => {
    expect(() => parseYAML("a:\r\n  b: *missing")).toThrow(
      /YAML line 2, column 6.*Undefined alias 'missing'/,
    );
  });

  describe("parseYAML schemas and canonical keys", () => {
    it("supports the failsafe and JSON schemas", () => {
      expect(
        parseYAML("a: 1\nb: true\nc: null\nd:\n- 2\n- ~", {
          schema: "failsafe",
        }),
      ).toEqual({ a: "1", b: "true", c: "null", d: ["2", "~"] });
      expect(
        parseYAML("a: 1\nb: TRUE\nc: ~\nd: null\ne: 0x10\nf: 1.5", {
          schema: "json",
        }),
      ).toEqual({ a: 1, b: "TRUE", c: "~", d: null, e: "0x10", f: 1.5 });
      expect(parseYAML("a:\n- ", { schema: "failsafe" })).toEqual({ a: [""] });
      expect(parseYAML("a:\n- ", { schema: "core" })).toEqual({ a: [null] });
    });

    it("canonicalizes complex mapping keys", () => {
      const input = "? {a: 1, b: 2}\n: first\n? {b: 2, a: 1}\n: second";
      expect(parseYAML(input)).toEqual({
        '{"a":1,"b":2}': "first",
        '{"b":2,"a":1}': "second",
      });
      expect(() =>
        parseYAML(input, { canonicalKeys: true, duplicateKeys: "error" }),
      ).toThrow(/Duplicate mapping key/);
    });
  });

  describe("parseYAML byte input and document BOMs", () => {
    it("decodes UTF-16 and UTF-32 byte input", () => {
      const text = "a: 1\n";
      const utf16 = [0xff, 0xfe];
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        utf16.push(code & 0xff, code >> 8);
      }
      expect(parseYAMLBytes(new Uint8Array(utf16))).toEqual({ a: 1 });

      const utf32 = [0x00, 0x00, 0xfe, 0xff];
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        utf32.push(
          (code >>> 24) & 0xff,
          (code >>> 16) & 0xff,
          (code >>> 8) & 0xff,
          code & 0xff,
        );
      }
      expect(parseYAMLBytes(new Uint8Array(utf32))).toEqual({ a: 1 });
      expect(() => parseYAMLBytes(new Uint8Array([0x61, 0x3a, 0xff]))).toThrow(
        ParseError,
      );
    });

    it("accepts a byte order mark at each document start", () => {
      const text = "---\na: 1\n---\n\uFEFFb: 2\n";
      expect(parseYAMLStreamBytes(new TextEncoder().encode(text))).toEqual([
        { a: 1 },
        { b: 2 },
      ]);
      expect(parseYAMLStream(text)).toEqual([{ a: 1 }, { b: 2 }]);
    });
  });
});

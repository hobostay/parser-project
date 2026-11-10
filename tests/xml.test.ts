import { describe, expect, it } from "vitest";
import { ParseError, parseXML } from "../src/index.js";

describe("parseXML", () => {
  it("preserves mixed content order, whitespace, and attribute names", () => {
    expect(
      parseXML(`<?xml version="1.0" encoding="UTF-8"?>
<!--before--><p id='1' __proto__="v"> Hello <b/>world<!-- comment -->! </p><!--after-->`),
    ).toEqual({
      type: "element",
      name: "p",
      attributes: { id: "1", ["__proto__"]: "v" },
      children: [
        { type: "text", value: " Hello " },
        { type: "element", name: "b", attributes: {}, children: [] },
        { type: "text", value: "world" },
        { type: "text", value: "! " },
      ],
    });
  });

  it("decodes entities once and normalizes literal line endings", () => {
    expect(
      parseXML(
        "\uFEFF<root a='x\r\ny\tz&#9;'>&amp;lt;&lt;&gt;&quot;&apos;&#65;&#x1F600;\r\n</root>",
      ),
    ).toEqual({
      type: "element",
      name: "root",
      attributes: { a: "x y z\t" },
      children: [{ type: "text", value: "&lt;<>\"'A😀\n" }],
    });
  });

  it.each([
    "",
    "  ",
    "<!-- only -->",
    "<a><b></a>",
    "<a>",
    "<a/><b/>",
    "<a/>tail",
    "<a v=x/>",
    '<a v="x"v2="y"/>',
    '<a v="x" v="y"/>',
    '<a v="<"/>',
    "<1x/>",
    "<中文/>",
    "<a>]]></a>",
    "<a>\u0000</a>",
    "<a>\uD800</a>",
    "<a>&raw</a>",
    "<a>&unknown;</a>",
    "<a>&#0;</a>",
    "<a>&#xD800;</a>",
    "<a>&#x110000;</a>",
    "<a><!--x--y--></a>",
    "<a><!--x---></a>",
    "<a><!--",
    "<?pi?><a/>",
    "<!DOCTYPE a SYSTEM 'external.dtd'><a/>",
    "<a><![CDATA[x]]></a>",
    '<?xml version="1.1"?><a/>',
    ' <?xml version="1.0"?><a/>',
  ])("rejects malformed or unsupported XML %j", (input) => {
    expect(() => parseXML(input)).toThrow(ParseError);
  });

  it("reports mismatched closing tag coordinates", () => {
    expect(() => parseXML("<root>\n  <item></root>")).toThrow(
      /XML line 2, column 9.*Expected <\/item>, found <\/root>/,
    );
  });
});

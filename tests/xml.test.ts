import { describe, expect, it } from "vitest";
import {
  ParseError,
  parseXML,
  parseXMLBytes,
  parseXMLDocument,
  parseXMLDocumentBytes,
} from "../src/index.js";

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
        "﻿<root a='x\r\ny\tz&#9;'>&amp;lt;&lt;&gt;&quot;&apos;&#65;&#x1F600;\r\n</root>",
      ),
    ).toEqual({
      type: "element",
      name: "root",
      attributes: { a: "x y z\t" },
      children: [{ type: "text", value: "&lt;<>\"'A😀\n" }],
    });
  });

  it("supports Unicode names and namespace-style prefixes", () => {
    expect(parseXML("<中文 属性='值'><x:child/></中文>")).toEqual({
      type: "element",
      name: "中文",
      attributes: { 属性: "值" },
      children: [
        { type: "element", name: "x:child", attributes: {}, children: [] },
      ],
    });
  });

  it("keeps CDATA sections as their own nodes", () => {
    expect(parseXML("<a>x<![CDATA[<b>&amp;]]>y</a>")).toEqual({
      type: "element",
      name: "a",
      attributes: {},
      children: [
        { type: "text", value: "x" },
        { type: "cdata", value: "<b>&amp;" },
        { type: "text", value: "y" },
      ],
    });
  });

  it("can preserve comments and processing instructions", () => {
    expect(parseXML("<a>x<!--c-->y</a>")).toEqual({
      type: "element",
      name: "a",
      attributes: {},
      children: [
        { type: "text", value: "x" },
        { type: "text", value: "y" },
      ],
    });
    expect(
      parseXML("<a>x<!--c--><?pi data?>y</a>", {
        preserveComments: true,
        preserveProcessingInstructions: true,
      }),
    ).toEqual({
      type: "element",
      name: "a",
      attributes: {},
      children: [
        { type: "text", value: "x" },
        { type: "comment", value: "c" },
        {
          type: "processing-instruction",
          target: "pi",
          data: "data",
        },
        { type: "text", value: "y" },
      ],
    });
  });

  it("returns a full document with declaration, misc, and root", () => {
    expect(
      parseXMLDocument(
        '<?xml version="1.0" encoding="UTF-8" standalone="no"?><!--p--><?pi d?><root/><!--e-->',
      ),
    ).toEqual({
      type: "document",
      declaration: {
        version: "1.0",
        encoding: "UTF-8",
        standalone: "no",
      },
      doctype: undefined,
      children: [
        { type: "comment", value: "p" },
        { type: "processing-instruction", target: "pi", data: "d" },
        { type: "element", name: "root", attributes: {}, children: [] },
        { type: "comment", value: "e" },
      ],
    });
  });

  it("accepts XML 1.1 declarations and their character references", () => {
    expect(parseXML('<?xml version="1.1"?><a>&#1;</a>')).toEqual({
      type: "element",
      name: "a",
      attributes: {},
      children: [{ type: "text", value: "\u0001" }],
    });
    expect(() => parseXML("<a>&#1;</a>")).toThrow(ParseError);
  });

  it("expands internal entities, including markup", () => {
    expect(
      parseXML(
        '<!DOCTYPE r [<!ENTITY e "<b>x</b>"><!ENTITY t "a&amp;b">]><r>&e;&t;</r>',
      ),
    ).toEqual({
      type: "element",
      name: "r",
      attributes: {},
      children: [
        {
          type: "element",
          name: "b",
          attributes: {},
          children: [{ type: "text", value: "x" }],
        },
        { type: "text", value: "a&b" },
      ],
    });
  });

  it("applies entity-based attribute defaults from ATTLIST", () => {
    expect(
      parseXML('<!DOCTYPE r [<!ENTITY v "hi"><!ATTLIST r a CDATA "&v;">]><r/>'),
    ).toEqual({
      type: "element",
      name: "r",
      attributes: { a: "hi" },
      children: [],
    });
  });

  it("expands parameter entities in the internal subset", () => {
    expect(
      parseXML(
        "<!DOCTYPE a [<!ENTITY % attrs \"<!ATTLIST a x CDATA 'd'>\"> %attrs;]><a/>",
      ),
    ).toEqual({
      type: "element",
      name: "a",
      attributes: { x: "d" },
      children: [],
    });
  });

  it("accepts external DTD identifiers without fetching them", () => {
    expect(parseXML('<!DOCTYPE r SYSTEM "missing.dtd"><r/>')).toEqual({
      type: "element",
      name: "r",
      attributes: {},
      children: [],
    });
    expect(
      parseXML('<!DOCTYPE r PUBLIC "-//X//EN" "missing.dtd"><r/>').name,
    ).toBe("r");
  });

  it("limits entity expansion", () => {
    expect(() =>
      parseXML('<!DOCTYPE r [<!ENTITY e "x">]><r>&e;&e;</r>', {
        maxEntityExpansions: 1,
      }),
    ).toThrow(/maximum entity expansion count/);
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
    "<a><![CDATA[x</a>",
    "<a><?xml version='1.0'?></a>",
    ' <?xml version="1.0"?><a/>',
    '<?xml version="1.0" encoding="UTF-8" version="1.0"?><a/>',
    '<?xml encoding="UTF-8" version="1.0"?><a/>',
    '<?xml version="1.0" standalone="maybe"?><a/>',
    '<?xml version="2.0"?><a/>',
    '<!DOCTYPE r [<!ENTITY e SYSTEM "e.xml">]><r>&e;</r>',
    '<!DOCTYPE r [<!ENTITY a "&b;"><!ENTITY b "&a;">]><r>&a;</r>',
    '<!DOCTYPE r [<!ENTITY e "<">]><r a="&e;"/>',
    '<!DOCTYPE r [<!ENTITY e "x">]',
    '<!DOCTYPE r [<!ENTITY % p "x"> %p;]><r/>',
  ])("rejects malformed or invalid XML %j", (input) => {
    expect(() => parseXML(input)).toThrow(ParseError);
  });

  it("reports mismatched closing tag coordinates", () => {
    expect(() => parseXML("<root>\n  <item></root>")).toThrow(
      /XML line 2, column 9.*Expected <\/item>, found <\/root>/,
    );
  });

  describe("parseXML external resources", () => {
    it("loads external DTD subsets and external entities through a resolver", () => {
      const files: Record<string, string> = {
        "a.dtd": '<!ELEMENT r (#PCDATA)><!ENTITY e SYSTEM "e.ent">',
        "e.ent": "<b>hello</b>",
      };
      expect(
        parseXML('<!DOCTYPE r SYSTEM "a.dtd"><r>&e;</r>', {
          resolveExternal: (_publicId, systemId) => files[systemId] ?? null,
        }),
      ).toEqual({
        type: "element",
        name: "r",
        attributes: {},
        children: [
          {
            type: "element",
            name: "b",
            attributes: {},
            children: [{ type: "text", value: "hello" }],
          },
        ],
      });
    });

    it("expands external parameter entities declared in the internal subset", () => {
      const files: Record<string, string> = {
        "a.dtd": '<![%mode;[<!ELEMENT r EMPTY><!ATTLIST r x CDATA "v">]]>',
      };
      expect(
        parseXML(
          '<!DOCTYPE r SYSTEM "a.dtd" [<!ENTITY % mode "INCLUDE">]><r/>',
          {
            resolveExternal: (_publicId, systemId) => files[systemId] ?? null,
          },
        ),
      ).toEqual({
        type: "element",
        name: "r",
        attributes: { x: "v" },
        children: [],
      });
    });

    it("requires a resolver for external resources", () => {
      expect(parseXML('<!DOCTYPE r SYSTEM "a.dtd"><r/>').name).toBe("r");
      expect(() =>
        parseXML('<!DOCTYPE r [<!ENTITY e SYSTEM "e.ent">]><r>&e;</r>'),
      ).toThrow(/resolveExternal/);
    });

    it("rejects external entity references in standalone documents", () => {
      expect(() =>
        parseXML(
          '<?xml version="1.0" standalone="yes"?><!DOCTYPE r SYSTEM "a.dtd" [<!ELEMENT r (#PCDATA)>]><r>&e;</r>',
          {
            resolveExternal: () => '<!ELEMENT r (#PCDATA)><!ENTITY e "x">',
          },
        ),
      ).toThrow(/standalone/);
    });
  });

  describe("parseXML byte input and encodings", () => {
    it("decodes UTF-16, ISO-8859-1, and ASCII byte input", () => {
      const text = "<r>中</r>";
      const bytes: number[] = [0xff, 0xfe];
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        bytes.push(code & 0xff, code >> 8);
      }
      expect(parseXMLBytes(new Uint8Array(bytes))).toEqual({
        type: "element",
        name: "r",
        attributes: {},
        children: [{ type: "text", value: "中" }],
      });

      const latin1 = new Uint8Array([
        ...new TextEncoder().encode(
          '<?xml version="1.0" encoding="ISO-8859-1"?><r>',
        ),
        0xe9,
        ...new TextEncoder().encode("</r>"),
      ]);
      expect(parseXMLDocumentBytes(latin1).children[0]).toEqual({
        type: "element",
        name: "r",
        attributes: {},
        children: [{ type: "text", value: "é" }],
      });
      expect(() =>
        parseXMLBytes(new Uint8Array([0x3c, 0x72, 0x3e, 0xff])),
      ).toThrow(ParseError);
    });

    it("applies XML 1.1 line endings and literal character rules", () => {
      expect(parseXML('<?xml version="1.1"?><foo\u0085bar="x"/>')).toEqual({
        type: "element",
        name: "foo",
        attributes: { bar: "x" },
        children: [],
      });
      expect(() => parseXML('<?xml version="1.1"?><r>\u0080</r>')).toThrow(
        ParseError,
      );
    });
  });

  describe("parseXML namespaces", () => {
    it("validates bindings and exposes expanded names", () => {
      expect(
        parseXML('<a xmlns="urn:a" xmlns:p="urn:p"><p:b p:x="1" y="2"/></a>', {
          namespaces: true,
        }),
      ).toEqual({
        type: "element",
        name: "a",
        attributes: { xmlns: "urn:a", "xmlns:p": "urn:p" },
        children: [
          {
            type: "element",
            name: "p:b",
            attributes: { "p:x": "1", y: "2" },
            children: [],
            namespaceURI: "urn:p",
            localName: "b",
            prefix: "p",
            attributeNamespaces: {
              "p:x": { namespaceURI: "urn:p", localName: "x", prefix: "p" },
              y: { namespaceURI: "", localName: "y", prefix: undefined },
            },
          },
        ],
        namespaceURI: "urn:a",
        localName: "a",
        attributeNamespaces: {},
      });
    });

    it("rejects unbound prefixes, bad QNames, and duplicate expanded names", () => {
      expect(() => parseXML("<p:a/>", { namespaces: true })).toThrow(
        /Unbound namespace prefix/,
      );
      expect(() => parseXML("<a:b:c/>", { namespaces: true })).toThrow(
        ParseError,
      );
      expect(() =>
        parseXML('<r xmlns:p="u" xmlns:q="u" p:x="1" q:x="2"/>', {
          namespaces: true,
        }),
      ).toThrow(/Duplicate attribute/);
      expect(() =>
        parseXML("<r><?p:x data?></r>", { namespaces: true }),
      ).toThrow(ParseError);
    });

    it("supports Namespaces 1.1 prefix undeclaration", () => {
      expect(() =>
        parseXML('<r xmlns:p="u"><c xmlns:p=""/></r>', {
          namespaces: "1.0",
        }),
      ).toThrow(/undeclaration/);
      expect(() =>
        parseXML('<r xmlns:p="u"><c xmlns:p=""><p:x/></c></r>', {
          namespaces: "1.1",
        }),
      ).toThrow(/Unbound namespace prefix/);
    });
  });

  describe("parseXML DTD normalization and entity values", () => {
    it("normalizes tokenized attribute values", () => {
      expect(
        parseXML(
          '<!DOCTYPE r [<!ATTLIST r a NMTOKEN #IMPLIED>]><r a="  x   y  "/>',
        ),
      ).toEqual({
        type: "element",
        name: "r",
        attributes: { a: "x y" },
        children: [],
      });
    });

    it("expands character references in entity values before parsing markup", () => {
      expect(
        parseXML('<!DOCTYPE r [<!ENTITY e "&#60;b>x</b>">]><r>&e;</r>'),
      ).toEqual({
        type: "element",
        name: "r",
        attributes: {},
        children: [
          {
            type: "element",
            name: "b",
            attributes: {},
            children: [{ type: "text", value: "x" }],
          },
        ],
      });
    });

    it("accepts XML version numbers in the 1.x series", () => {
      expect(parseXML('<?xml version="1.7"?><r/>').name).toBe("r");
    });
  });
});

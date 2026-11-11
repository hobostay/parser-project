export { ParseError } from "./core/errors.js";
export { parseJSON } from "./parsers/json-parser.js";
export type { JSONParseOptions } from "./parsers/json-parser.js";
export {
  decodeYAMLBytes,
  parseYAML,
  parseYAMLBytes,
  parseYAMLStream,
  parseYAMLStreamBytes,
} from "./parsers/yaml-parser.js";
export type { YAMLParseOptions, YAMLValue } from "./parsers/yaml-parser.js";
export { parseXML, parseXMLDocument } from "./parsers/xml-parser.js";
export type {
  XMLCData,
  XMLComment,
  XMLDeclaration,
  XMLDoctype,
  XMLDocument,
  XMLElement,
  XMLNode,
  XMLParseOptions,
  XMLProcessingInstruction,
  XMLText,
} from "./parsers/xml-parser.js";

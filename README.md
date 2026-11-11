# Parser Project

用 TypeScript 手写 JSON、YAML 和 XML 解析器的学习项目。三个解析器可独立调用，也可通过同一个 CLI 读取 UTF-8 文件。核心解析逻辑没有第三方运行时依赖。

## 安装与开发

项目使用 Node.js 24 LTS、npm 和 ESM，TypeScript 开启 strict 模式。Vitest 负责测试，ESLint 和 Prettier 负责代码检查与格式化。

```sh
cd parser-project
nvm install 24
nvm use
npm ci
npm run typecheck
npm run build
npm test
npm run lint
npm run format:check
```

已安装 Node.js 24 时可以跳过 nvm 命令。使用 `npm run format` 应用格式化，使用 `npm test -- --watch` 在开发时监听测试。构建产物与类型声明位于 `dist/`。

## TypeScript API

在本项目内运行 `npm run build` 后，可用包名自引用。项目内的测试直接导入 `src/index.ts` 对应的 ESM 入口。

```ts
import {
  parseJSON,
  parseYAML,
  parseYAMLBytes,
  parseYAMLStream,
  parseXML,
  parseXMLBytes,
  parseXMLDocument,
  ParseError,
} from "parser-project";
import type { XMLNode } from "parser-project";

const json: unknown = parseJSON('{"ready":true,"values":[1,2]}');
const lossless = parseJSON('{"id":9007199254740993}', {
  numbers: "string",
  duplicateKeys: "error",
  maxDepth: 1000,
});
const yaml: unknown = parseYAML("ready: true\nvalues:\n  - 1\n  - 2");
const losslessYaml = parseYAML("id: 9007199254740993", { numbers: "string" });
const documents = parseYAMLStream("---\na: 1\n---\nb: 2\n");
const yamlFromBytes = parseYAMLBytes(new TextEncoder().encode("a: 1\n"));
const failsafe = parseYAML("answer: 42", { schema: "failsafe" });
const xml: XMLNode = parseXML('<p id="1">Hello <b/> world.</p>');
const document = parseXMLDocument(
  '<?xml version="1.0"?><p><!--c--><![CDATA[x]]></p>',
);
const namespaced = parseXML('<a xmlns="urn:a"><b/></a>', {
  namespaces: true,
});
const fromBytes = parseXMLBytes(new TextEncoder().encode("<r>hello</r>"));

if (xml.type === "element") {
  console.log(xml.name, xml.attributes, xml.children);
}

try {
  parseJSON("[1,]");
} catch (error) {
  if (!(error instanceof ParseError)) throw error;
  console.error(error.format, error.line, error.column, error.message);
}
```

JSON 和 YAML 的返回值应在使用前按业务结构收窄。XML 节点通过 `type` 区分元素和文本，元素包含 `name`、`attributes` 和有序的 `children`，文本包含 `value`。三个解析器的语法错误统一使用 `ParseError`，其 `line` 和 `column` 从 1 开始，`offset` 是从 0 开始的 UTF-16 代码单元偏移。

## CLI

```sh
npm run parse -- --help
npm run parse -- json examples/data.json
npm run parse -- yaml examples/config.yaml
npm run parse -- xml examples/data.xml
```

`npm run parse` 先构建项目，再读取文件并以 Node.js 的对象显示格式输出结果。文件不存在、UTF-8 编码错误、参数错误或解析失败时，CLI 将错误写入 stderr 并返回退出码 1。构建完成后也可以直接运行 `node dist/cli.js json examples/data.json`。

## 解析原理与支持范围

### JSON

扫描游标在原始字符串中跳过 JSON 空白，识别字符串、数字和字面量。递归下降函数根据下一个字符选择值的语法分支，并在对象和数组中检查分隔符。

- 支持对象、数组、字符串、数字、布尔值和 `null`，以及任意类型的根值；空对象和空数组解析为空容器。
- 字符串按 JSON 规则处理转义和 `\uXXXX`，Unicode 转义按 UTF-16 代码单元保留。
- 数字支持小数和指数，默认精度与溢出遵循 JavaScript `number`（`1e400` 为 `Infinity`，`-0` 保留符号）。传入 `{ numbers: "string" }` 时，数字以字面量原文返回，不做精度或范围转换。
- 重复键默认以最后一个值为准；传入 `{ duplicateKeys: "error" }` 时重复键会报错。
- 默认最多嵌套 1000 层对象或数组，超出时抛出 `ParseError`，避免调用栈溢出。可用 `maxDepth` 调整，设为 `Infinity` 关闭该保护（极深输入可能导致 `RangeError`）。
- 默认拒绝 BOM；传入 `{ allowBOM: true }` 时忽略开头的一个 U+FEFF。
- 空输入、注释、尾随逗号、非法数字、根值后的额外内容、非法转义和控制字符会报错。

### YAML

解析器按 YAML 1.2 的结构实现：块式/流式集合共用递归下降解析器，缩进决定块层级，流式节点由括号和逗号定界；标量按所选 schema 解析，锚点、标签和合并键在节点构造时应用。

- 块结构：块映射、块序列、indentless 序列、紧凑嵌套（`- key: value`、`- - item`）、显式键 `? key` / `: value`、空键和空值、注释与空行。
- 流结构：嵌套和多行 `[a, {b: c}]`、单对映射 `[a: b]`、空键/空值、尾随逗号、注释。流式续行必须比所属块缩进更深。
- 标量：支持 `failsafe`（全部为字符串）、`json`（`null`/`true`/`false` 与 JSON 数字，其余为字符串）和 `core`（默认；空值/`~`/`null`、`true`/`false`、十进制与 `0o`/`0x` 整数、小数/指数/`.inf`/`.nan`，其余为字符串）三种 schema。普通、单引号、双引号及多行折叠都支持。双引号支持 `\0 \a \b \t \n \v \f \r \e \" \\ \/ \N \_ \L \P \xXX \uXXXX \UXXXXXXXX` 和转义换行。日期保留为字符串。
- 块标量：`|` 与 `>`，缩进指示符（1-9）与 chomping（`-`/`+`），支持更多缩进行、前导空行和行尾空白规则。
- 锚点/别名：可用于任意节点，别名返回同一引用并支持递归结构；未定义别名报错，使用次数由 `maxAliasCount`（默认 10000）限制。
- 标签：`!!str`、`!!null`、`!!bool`、`!!int`、`!!float`、`!!binary`（返回 `Uint8Array`）以及 `!!seq`/`!!map`/`!!set`/`!!omap`/`!!pairs`；支持 `%TAG` 句柄、`!<verbatim>` 和非特定标签 `!`（标量按字符串处理），未知标签保留底层值。
- 合并键 `<<` 接受映射或映射序列；复杂映射键默认通过 `JSON.stringify` 转成字符串键，`canonicalKeys: true` 时使用排序、类型稳定的规范形式（循环键报错）。
- 文档流：支持 `---`/`...`、`%YAML` 与 `%TAG` 指令、未知指令忽略，以及流开头和每个文档开头的 BOM。默认拒绝多文档；`documents: "first"` 返回第一个文档，`"all"` 返回数组（也可使用 `parseYAMLStream`）。
- 字节输入：`parseYAMLBytes` / `parseYAMLStreamBytes` 识别 UTF-8、UTF-16LE/BE 和 UTF-32LE/BE BOM 并严格解码；无 BOM 时按 UTF-8 处理。
- 选项：`duplicateKeys` 默认 `"last"`（可设 `"error"`），`numbers: "string"` 保留数字原文，`schema` 默认 `"core"`，`canonicalKeys` 默认 `false`，`maxDepth` 默认 1000，`maxAliasCount` 默认 10000。空节点按 schema 解析（core 为 `null`，failsafe/json 为 `""`）。
- 会报错的情况：制表符用作缩进、文档标记出现在引号或流式集合内、流式序列中跨行的隐式键、非法转义、未定义别名、别名节点附加锚点或标签、重复 `%YAML` 指令、`%YAML` 后的多余内容。解析器不读取外部资源。

### XML

解析器执行完整的 XML 良构性检查（XML 1.0 第 5 版名称与字符规则，接受 1.1 声明、1.1 行分隔与字符引用规则），并支持可选的命名空间检查和外部资源回调。

- 文档结构：可选 XML 声明（`version`/`encoding`/`standalone`，接受 `1.x` 版本号）、Misc、至多一个 DOCTYPE、单个根元素、根后 Misc。`parseXML` 返回根元素；`parseXMLDocument` 返回声明、DOCTYPE 和完整子节点序列。
- 字节输入：`parseXMLBytes` / `parseXMLDocumentBytes` 按 BOM、UTF-16 探测和声明中的 encoding 解码，支持 UTF-8/UTF-16/UTF-32 BOM、ISO-8859-1（字节精确映射）、US-ASCII、Shift_JIS/EUC-JP 等 `TextDecoder` 编码；不支持 EBCDIC。
- 名称：完整的 XML 1.0 第 5 版 Unicode 名称字符。默认把冒号作为普通名称字符；启用 `namespaces` 后按 Namespaces 1.0/1.1 校验 QName、绑定、`xml`/`xmlns` 保留前缀、展开名重复和前缀反声明，并在元素上暴露 `namespaceURI` / `localName` / `prefix` / `attributeNamespaces`。
- 元素/属性：常规和自闭合标签、属性去重、混合内容顺序；属性按 XML 规则规范化字面空白，并按 DTD 声明对非 CDATA 类型折叠空白。字符引用产生的空白不受影响。
- 节点：文本、CDATA（`type: "cdata"`）、注释和处理指令。注释/PI 默认跳过，可用 `preserveComments` / `preserveProcessingInstructions` 保留；`parseXMLDocument` 默认保留。
- 引用与实体：五个预定义实体、十进制/十六进制字符引用、内部通用实体（替换文本可包含标记，支持嵌套/循环检测），以及通过 `resolveExternal` 回调提供的外部解析实体。展开次数由 `maxEntityExpansions`（默认 10000）限制。
- DTD：完整解析内部和外部子集中的 `ENTITY`（通用/参数实体、外部标识、NDATA）、`ATTLIST`（类型、默认值、`#REQUIRED`/`#IMPLIED`/`#FIXED`）、`ELEMENT` 内容模型语法和 `NOTATION` 声明；支持参数实体在声明内部/之间的展开、条件段 `INCLUDE`/`IGNORE`、文本声明版本校验和外部子集加载（需 `resolveExternal`）。
- 安全性：没有 `resolveExternal` 时外部 DTD/实体永远不会被读取或联网；引用外部资源会报错。因此默认没有 XXE 或网络访问路径。
- 会报错的情况：重复属性、未声明/未解析/递归实体、实体在属性值中引入 `<`、重复/非法声明、XML 目标 PI、注释中的 `--`、文本中的 `]]>`、未闭合结构、标签不匹配、多根元素、根外内容、standalone 文档引用外部声明、命名空间违规等。
- 边界：非验证型解析器，不执行 DTD 内容模型/属性类型/ID 约束的验证（`invalid` 文档按良构接受）；不支持 EBCDIC；XML 1.1 的完整字符类差异只在 1.0/1.1 行分隔和字符引用规则层面处理。

**一致性验证**：W3C XML Conformance Test Suite（2,457 个核心用例）中 **2,153/2,153** 个非第 4 版专属用例通过；额外 304 个基于 XML 1.0 第 4 版名称表的用例按第 5 版规则接受（当前规范允许这些字符）。Namespaces 1.0/1.1 测试 **56/56** 通过。外部实体/DTD 用例通过 `resolveExternal` 回调提供文件。
三个解析器都在内存中解析完整输入，极深的嵌套受 JavaScript 调用栈限制。

## 源码结构

- `src/parsers/` 包含三个独立的解析模块。
- `src/core/` 提供共享错误类型和字典属性写入逻辑。
- `src/index.ts` 导出公共 API，`src/cli.ts` 提供命令行入口。
- `tests/` 覆盖正常输入、空输入、嵌套、转义、边界和错误。示例输入位于 `examples/`。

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
import { parseJSON, parseYAML, parseXML, ParseError } from "parser-project";
import type { XMLNode } from "parser-project";

const json: unknown = parseJSON('{"ready":true,"values":[1,2]}');
const lossless = parseJSON('{"id":9007199254740993}', {
  numbers: "string",
  duplicateKeys: "error",
  maxDepth: 1000,
});
const yaml: unknown = parseYAML("ready: true\nvalues:\n  - 1\n  - 2");
const xml: XMLNode = parseXML('<p id="1">Hello <b/> world.</p>');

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

预处理把非空、非注释行转成带原始位置和缩进的行记录。块解析器通过缩进决定递归层级，通过 `-` 或映射分隔符决定块类型。标量解析器处理类型转换和引号转义。

- 支持以空格缩进的块映射和块序列，以及单行根标量。根缩进为零，同一块内条目对齐，子块缩进必须大于父条目。支持 `- name: value`，后续键与第一个键对齐。嵌套序列可将子项写在单独的缩进行上。
- 映射键为非空的普通字符串或带引号的字符串，重复键报错。映射冒号后需有空格或位于行尾。普通字符串中的 `#` 仅在行首或前面有空白时开始注释。
- 支持普通字符串、单引号字符串（用两个单引号表示一个单引号）、双引号字符串（支持 `\n`、`\r`、`\t`、`\uXXXX`、反斜杠、双引号和斜杠转义）。支持无前导零的有限十进制数及指数、大小写不敏感的 `true`、`false`、`null`，以及 `~`。空文档、缺省映射值和缺省列表项解析为 `null`。日期等未做类型推断的普通标量保留为字符串。
- 拒绝锚点、别名、标签、合并键、显式复杂键、流式集合、块标量、多行标量、文档标记、指令、多个文档、BOM 和字面制表符。省略子序列缩进和同一行内的紧凑嵌套序列也超出支持范围。

### XML

游标扫描标签、属性和文本。每个元素由一个递归调用处理，调用返回前校验结束标签。文本和子元素按源顺序加入同一个子节点数组。

- 支持单个根元素、常规和自闭合标签、带引号的属性、嵌套元素、文本、注释、可选的 XML 1.0 声明和 UTF-8 BOM。声明中的编码可以省略，或指定 UTF-8。
- 标签和属性名支持 ASCII 字母、下划线和冒号起始，后续可包含数字、点和连字符。名称区分大小写，冒号作为名字的一部分。支持五个预定义实体及十进制、十六进制字符引用。
- 注释被跳过。保留元素内的文本空白和混合内容顺序，按 XML 规则规范化字面换行和属性中的字面空白。重复属性、未知实体、标签不匹配、多根元素和根外的非空白文本会报错。
- DTD、外部实体、CDATA、通用处理指令、非 ASCII 名称和命名空间语义超出支持范围。解析器只读取传入的字符串，外部资源没有解析或网络访问路径。

三个解析器都在内存中解析完整输入，极深的嵌套受 JavaScript 调用栈限制。

## 源码结构

- `src/parsers/` 包含三个独立的解析模块。
- `src/core/` 提供共享错误类型和字典属性写入逻辑。
- `src/index.ts` 导出公共 API，`src/cli.ts` 提供命令行入口。
- `tests/` 覆盖正常输入、空输入、嵌套、转义、边界和错误。示例输入位于 `examples/`。

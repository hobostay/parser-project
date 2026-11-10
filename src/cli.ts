import { readFile } from "node:fs/promises";
import { inspect } from "node:util";
import { parseJSON, parseXML, parseYAML } from "./index.js";

const help = `Usage: npm run parse -- <json|yaml|xml> <file>
       npm run parse -- --help`;

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(help);
    return;
  }

  const [format, path] = args;
  const parser =
    format === "json"
      ? parseJSON
      : format === "yaml"
        ? parseYAML
        : format === "xml"
          ? parseXML
          : undefined;
  if (args.length !== 2 || !parser) throw new Error(help);

  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`File not found: ${path}`);
    }
    throw error;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new Error(`Invalid UTF-8 file: ${path}`);
  }

  console.log(
    inspect(parser(text), {
      depth: null,
      maxArrayLength: null,
      maxStringLength: null,
    }),
  );
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

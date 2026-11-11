import { readFile } from "node:fs/promises";
import { inspect } from "node:util";
import { parseJSON, parseXMLBytes, parseYAML } from "./index.js";

const help = `Usage: npm run parse -- <json|yaml|xml> <file>
       npm run parse -- --help`;

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(help);
    return;
  }

  const [format, path] = args;
  const known = format === "json" || format === "yaml" || format === "xml";
  if (args.length !== 2 || !known) throw new Error(help);

  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`File not found: ${path}`);
    }
    throw error;
  }

  if (format === "xml") {
    console.log(
      inspect(parseXMLBytes(bytes), {
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
      }),
    );
    return;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new Error(`Invalid UTF-8 file: ${path}`);
  }

  const parser = format === "json" ? parseJSON : parseYAML;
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

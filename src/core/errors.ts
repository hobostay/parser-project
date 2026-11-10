export class ParseError extends SyntaxError {
  readonly line: number;
  readonly column: number;

  constructor(
    readonly format: "JSON" | "YAML" | "XML",
    message: string,
    source: string,
    readonly offset: number,
  ) {
    const lines = source.slice(0, offset).split(/\r\n|\r|\n/);
    const line = lines.length;
    const column = lines[lines.length - 1].length + 1;
    super(`${format} line ${line}, column ${column}: ${message}`);
    this.name = "ParseError";
    this.line = line;
    this.column = column;
  }
}

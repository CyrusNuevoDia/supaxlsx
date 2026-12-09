/** Malformed ZIP or ECMA-376 OOXML structure error. */
export class XLSXFormatError extends SyntaxError {
  constructor(message: string) {
    super(message);
    this.name = "XLSXFormatError";
  }
}

/** Security policy violation (ZIP bomb, path traversal, XXE/DOCTYPE, invalid UTF-8). */
export class XLSXSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XLSXSecurityError";
  }
}

/** Configured resource or size limit exceeded. */
export class XLSXLimitError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "XLSXLimitError";
  }
}

/** Rejected input or a violated storage rule. `code` is stable and safe to show to clients. */
export class ValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

export class TsnetError extends Error {
  readonly op: string;
  constructor(op: string, detail: string) {
    super(detail ? `tsnet ${op}: ${detail}` : `tsnet ${op} failed`);
    this.name = "TsnetError";
    this.op = op;
  }
}

// Shared error type for every protocol validator (kept separate so validators can import each other).
export class ProtocolError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "ProtocolError"; }
}

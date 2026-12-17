/**
 * Domain errors carry a stable machine-readable code. HTTP routes and agent
 * tools both surface the same code, so clients and the model see one truth.
 */
export type ErrorCode =
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "VALIDATION_FAILED"
  | "INVALID_SETTINGS"
  | "ORDER_INELIGIBLE"
  | "QUOTE_EXPIRED"
  | "QUOTE_CHANGED"
  | "QUOTE_ALREADY_USED"
  | "IDEMPOTENCY_KEY_REUSED"
  | "INVALID_TRANSITION"
  | "VERSION_CONFLICT"
  | "OPERATION_NOT_PENDING"
  | "OPERATION_EXPIRED";

const STATUS: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  VALIDATION_FAILED: 400,
  INVALID_SETTINGS: 422,
  ORDER_INELIGIBLE: 422,
  QUOTE_EXPIRED: 409,
  QUOTE_CHANGED: 409,
  QUOTE_ALREADY_USED: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  INVALID_TRANSITION: 409,
  VERSION_CONFLICT: 409,
  OPERATION_NOT_PENDING: 409,
  OPERATION_EXPIRED: 409,
};

export class DomainError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "DomainError";
    this.status = STATUS[code];
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, details: this.details ?? null } };
  }
}

export const notFound = (what: string) => new DomainError("NOT_FOUND", `${what} not found`);

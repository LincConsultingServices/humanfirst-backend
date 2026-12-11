// One error type for the whole API. Messages are safe to show to users;
// provider/internal details stay in `cause` (logged, never returned).

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'AI_DISABLED'
  | 'AI_BUSY'
  | 'AI_NOT_CONFIGURED'
  | 'AI_UPSTREAM_ERROR'
  | 'AI_TIMEOUT'
  | 'AI_INVALID_OUTPUT'
  | 'AI_BLOCKED'
  | 'UNCLEAR_INPUT'
  | 'REQUEST_ABORTED'
  | 'INTERNAL'

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_FAILED: 409,
  PAYLOAD_TOO_LARGE: 413,
  AI_BLOCKED: 422,
  UNCLEAR_INPUT: 422,
  RATE_LIMITED: 429,
  QUOTA_EXCEEDED: 429,
  REQUEST_ABORTED: 499,
  INTERNAL: 500,
  AI_UPSTREAM_ERROR: 502,
  AI_INVALID_OUTPUT: 502,
  AI_DISABLED: 503,
  AI_BUSY: 503,
  AI_NOT_CONFIGURED: 503,
  AI_TIMEOUT: 504,
}

export class AppError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly details?: unknown
  readonly retryAfterS?: number

  constructor(code: ErrorCode, message: string, opts: { details?: unknown; cause?: unknown; retryAfterS?: number } = {}) {
    super(message, { cause: opts.cause })
    this.code = code
    this.status = STATUS[code]
    this.details = opts.details
    this.retryAfterS = opts.retryAfterS
  }
}

export const notFound = (what = 'Resource') => new AppError('NOT_FOUND', `${what} not found.`)
export const precondition = (message: string) => new AppError('PRECONDITION_FAILED', message)

const errors = {
  INVALID_REQUEST: [400, "Invalid request."],
  INVALID_QUERY: [400, "Invalid query parameters."],
  INVALID_RUN_ID: [400, "Invalid run identifier."],
  FORBIDDEN: [403, "Host or origin not allowed."],
  ROUTE_NOT_FOUND: [404, "Route not found."],
  RUN_NOT_FOUND: [404, "Run not found."],
  NO_RUNS: [404, "No runs have been recorded."],
  METHOD_NOT_ALLOWED: [405, "Method not allowed."],
  REPORT_NOT_READY: [409, "No report has been recorded for this run."],
  STALE_CURSOR: [409, "Cursor no longer available. Restart from the first page."],
  DATA_UNAVAILABLE: [503, "Reporting data is unavailable."],
  INTERNAL_ERROR: [500, "Internal server error."]
} as const;

export type ErrorCode = keyof typeof errors;
export interface ErrorResponse { error: { code: ErrorCode; message: string } }

export class ApiError extends Error {
  constructor(readonly code: ErrorCode) { super(errors[code][1]); }
}

export function errorResponse(cause: unknown): { status: number; body: ErrorResponse } {
  const code = cause instanceof ApiError ? cause.code : "INTERNAL_ERROR";
  const [status, message] = errors[code];
  return { status, body: { error: { code, message } } };
}

export function requireData(condition: unknown): asserts condition {
  if (!condition) throw new ApiError("DATA_UNAVAILABLE");
}

export async function storage<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    throw new ApiError("DATA_UNAVAILABLE");
  }
}

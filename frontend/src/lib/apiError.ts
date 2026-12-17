/**
 * apiError.ts
 *
 * Shared, typed error handling for every backend API helper (issue #555).
 *
 * The backend error middleware returns one envelope:
 *   { "error": { "code": "...", "message": "...", "details": [{ "field": "...", "issue": "..." }] } }
 *
 * Older routes and proxies can still answer with a bare string, non-JSON text
 * or no body at all. This module normalizes all of those shapes, plus network,
 * timeout and abort failures, into one `ApiError` type. Every helper in
 * `api.ts` throws it, so components always get the same fields and a safe,
 * actionable message.
 */

export interface ApiErrorDetail {
  field?: string;
  issue?: string;
  [key: string]: unknown;
}

export interface ApiErrorPayload {
  code?: string;
  message?: string;
  details?: ApiErrorDetail[];
  requestId?: string;
}

export type ApiErrorKind = "http" | "network" | "timeout" | "abort" | "unknown";

export interface ApiErrorInit {
  status?: number;
  code?: string;
  message: string;
  details?: ApiErrorDetail[];
  requestId?: string;
  kind?: ApiErrorKind;
  retryable?: boolean;
  cause?: unknown;
}

/** Human-readable fallbacks used when a known error code has no message. */
const CODE_MESSAGES: Readonly<Record<string, string>> = {
  BAD_REQUEST: "The request was invalid. Check the form and try again.",
  VALIDATION_ERROR:
    "Some details are missing or invalid. Check the highlighted fields and try again.",
  UNPROCESSABLE_ENTITY:
    "Some details are missing or invalid. Check the highlighted fields and try again.",
  UNAUTHORIZED: "Your session has expired. Reconnect your wallet and try again.",
  FORBIDDEN: "You do not have permission to do that.",
  NOT_FOUND: "The requested record could not be found.",
  CONFLICT: "This record changed or conflicts with the current state. Reload and try again.",
  IDEMPOTENCY_CONFLICT:
    "This request was already submitted with different details. Reload the page and try again.",
  RATE_LIMIT_EXCEEDED: "Too many requests. Wait a moment and try again.",
  UNSUPPORTED_MEDIA_TYPE: "The server does not accept this content type.",
  INVALID_CURSOR: "This list is out of date. Reload it and try again.",
  GATEWAY_TIMEOUT: "The server timed out. Try again in a moment.",
  INTERNAL_SERVER_ERROR: "The server had a problem. Try again in a moment.",
  CONTRACT_ERROR: "The contract rejected this action. Check the details and try again.",
  ERROR: "The request failed. Try again.",
};

const STATUS_CODES: Readonly<Record<number, string>> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  408: "GATEWAY_TIMEOUT",
  409: "CONFLICT",
  415: "UNSUPPORTED_MEDIA_TYPE",
  422: "UNPROCESSABLE_ENTITY",
  429: "RATE_LIMIT_EXCEEDED",
  504: "GATEWAY_TIMEOUT",
};

/** Map an HTTP status to the backend's default error code taxonomy. */
export function defaultCodeForStatus(status: number): string {
  if (STATUS_CODES[status]) return STATUS_CODES[status];
  return status >= 500 ? "INTERNAL_SERVER_ERROR" : "ERROR";
}

/** A consistent, typed failure thrown by every function in `api.ts`. */
export class ApiError extends Error {
  /** HTTP status, or 0 when no response was received. */
  readonly status: number;
  /** Backend error code, or a local code such as NETWORK_ERROR/TIMEOUT/ABORTED. */
  readonly code: string;
  /** Structured validation details from the backend envelope. */
  readonly details: ApiErrorDetail[];
  /** Request id echoed by the server or the instrumentation layer. */
  readonly requestId?: string;
  readonly kind: ApiErrorKind;
  readonly retryable: boolean;
  readonly cause?: unknown;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = "ApiError";
    this.status = init.status ?? 0;
    this.code = init.code ?? "ERROR";
    this.details = init.details ?? [];
    this.requestId = init.requestId;
    this.kind = init.kind ?? "http";
    this.retryable = init.retryable ?? false;
    this.cause = init.cause;
  }

  get isAuthError(): boolean {
    return (
      this.status === 401 ||
      this.code === "UNAUTHORIZED" ||
      this.code === "TOKEN_EXPIRED" ||
      this.code === "TOKEN_REVOKED"
    );
  }

  get isForbiddenError(): boolean {
    return this.status === 403 || this.code === "FORBIDDEN";
  }

  get isValidationError(): boolean {
    return (
      this.status === 400 ||
      this.status === 422 ||
      this.code === "VALIDATION_ERROR" ||
      this.code === "BAD_REQUEST" ||
      this.code === "UNPROCESSABLE_ENTITY" ||
      this.details.length > 0
    );
  }

  get isConflictError(): boolean {
    return (
      this.status === 409 ||
      this.code === "CONFLICT" ||
      this.code === "IDEMPOTENCY_CONFLICT"
    );
  }

  get isContractError(): boolean {
    return this.code.includes("CONTRACT");
  }

  get isRateLimitError(): boolean {
    return this.status === 429 || this.code === "RATE_LIMIT_EXCEEDED";
  }

  /** Short, safe recovery guidance for the UI, based on the error class. */
  get recoveryAction(): string | null {
    if (this.kind === "network" || this.kind === "timeout") {
      return "Check your connection and retry.";
    }
    if (this.isAuthError) return "Reconnect your wallet and try again.";
    if (this.isValidationError) return "Correct the highlighted fields and retry.";
    if (this.isConflictError) return "Reload the latest data and retry.";
    if (this.isRateLimitError) return "Wait a moment and retry.";
    return this.retryable ? "Retry the request." : null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeDetails(value: unknown): ApiErrorDetail[] {
  if (!Array.isArray(value)) return [];
  const details: ApiErrorDetail[] = [];
  for (const item of value) {
    if (isRecord(item)) {
      const field = nonEmptyString(item.field);
      const issue = nonEmptyString(item.issue) ?? nonEmptyString(item.message);
      const detail: ApiErrorDetail = {};
      if (field) detail.field = field;
      if (issue) detail.issue = issue;
      if (field || issue) details.push(detail);
    } else {
      const text = nonEmptyString(item);
      if (text) details.push({ issue: text });
    }
  }
  return details;
}

function formatDetails(details: ApiErrorDetail[]): string {
  return details
    .map((detail) =>
      detail.field && detail.issue
        ? `${detail.field}: ${detail.issue}`
        : (detail.issue ?? detail.field ?? ""),
    )
    .filter((text) => text.length > 0)
    .join(", ");
}

function requestIdFromBody(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const direct = nonEmptyString(body.requestId) ?? nonEmptyString(body.request_id);
  if (direct) return direct;
  if (isRecord(body.error)) {
    return nonEmptyString(body.error.requestId) ?? nonEmptyString(body.error.request_id);
  }
  return undefined;
}

/** Parse the `{ error: { code, message, details } }` envelope or legacy shapes. */
export function parseErrorPayload(payload: unknown): {
  code?: string;
  message?: string;
  details: ApiErrorDetail[];
  requestId?: string;
  legacy: boolean;
} {
  if (!isRecord(payload)) {
    return { details: [], legacy: false };
  }

  const rawError = payload.error;
  if (isRecord(rawError)) {
    const message =
      nonEmptyString(rawError.message) ??
      nonEmptyString(rawError.issue) ??
      nonEmptyString(payload.message);
    return {
      code: nonEmptyString(rawError.code),
      message,
      details: normalizeDetails(rawError.details ?? payload.details),
      requestId: requestIdFromBody(payload),
      legacy: false,
    };
  }

  if (typeof rawError === "string") {
    return {
      message: nonEmptyString(rawError),
      details: [],
      requestId: requestIdFromBody(payload),
      legacy: true,
    };
  }

  const message = nonEmptyString(payload.message) ?? nonEmptyString(payload.error);
  return {
    code: nonEmptyString(payload.code),
    message,
    details: normalizeDetails(payload.details),
    requestId: requestIdFromBody(payload),
    legacy: message !== undefined,
  };
}

/**
 * Extract a user-facing message from an error payload. Kept for callers that
 * only need a string; the standard envelope contributes message + details.
 */
export function errorMessageFromPayload(errorData: unknown, fallback: string): string {
  const parsed = parseErrorPayload(errorData);
  if (!parsed.message) return fallback;
  if (parsed.legacy) return `${fallback}: ${parsed.message}`;
  const details = formatDetails(parsed.details);
  return details ? `${parsed.message}: ${details}` : parsed.message;
}

function messageForError(
  parsed: ReturnType<typeof parseErrorPayload>,
  status: number,
  fallback: string,
): string {
  const details = formatDetails(parsed.details);
  if (parsed.message) {
    if (parsed.legacy) return `${fallback}: ${parsed.message}`;
    return details ? `${parsed.message}: ${details}` : parsed.message;
  }
  if (parsed.code) {
    const mapped = CODE_MESSAGES[parsed.code] ?? CODE_MESSAGES.ERROR;
    return details ? `${mapped}: ${details}` : mapped;
  }
  return details ? `${fallback}: ${details}` : fallback;
}

/**
 * Build an `ApiError` from a failed HTTP response. Reads the body once and
 * tolerates JSON, non-JSON text, and empty responses without masking the
 * original HTTP status.
 */
export async function parseApiError(
  response: Response,
  fallback?: string,
): Promise<ApiError> {
  const status = response.status;
  const resolvedFallback =
    fallback ?? `The request failed (HTTP ${status})`;

  let payload: unknown = undefined;
  try {
    const text = await response.text();
    if (text.trim().length > 0) {
      try {
        payload = JSON.parse(text);
      } catch {
        // Non-JSON bodies (proxy HTML, plain text) stay opaque and safe.
        payload = undefined;
      }
    }
  } catch {
    payload = undefined;
  }

  const parsed = parseErrorPayload(payload);
  const headerRequestId =
    response.headers?.get?.("X-Request-Id") ??
    response.headers?.get?.("x-request-id") ??
    undefined;
  const requestId = nonEmptyString(headerRequestId) ?? parsed.requestId;
  const code = parsed.code ?? defaultCodeForStatus(status);
  const message = messageForError(parsed, status, resolvedFallback);
  const retryable =
    status === 408 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status >= 500;

  return new ApiError({
    status,
    code,
    message,
    details: parsed.details,
    requestId,
    kind: "http",
    retryable,
  });
}

/**
 * Normalize any thrown value (fetch TypeError, AbortError, timeout, or a plain
 * Error from session recovery) into an `ApiError`.
 */
export function apiErrorFromUnknown(
  error: unknown,
  fallback = "The request failed. Please try again.",
): ApiError {
  if (error instanceof ApiError) return error;

  const name = isRecord(error) && typeof error.name === "string" ? error.name : "";
  const rawMessage = error instanceof Error ? error.message : "";
  const lower = rawMessage.toLowerCase();

  if (name === "AbortError" || lower.includes("aborted") || lower.includes("abort")) {
    return new ApiError({
      message: "The request was cancelled.",
      code: "ABORTED",
      kind: "abort",
      retryable: false,
      cause: error,
    });
  }

  if (
    name === "TimeoutError" ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("etimedout")
  ) {
    return new ApiError({
      message: "The request timed out. Check your connection and try again.",
      code: "TIMEOUT",
      kind: "timeout",
      retryable: true,
      cause: error,
    });
  }

  if (
    error instanceof TypeError ||
    lower.includes("failed to fetch") ||
    lower.includes("fetch failed") ||
    lower.includes("network error") ||
    lower.includes("load failed") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound")
  ) {
    return new ApiError({
      message: "Could not connect to the server. Check your connection and try again.",
      code: "NETWORK_ERROR",
      kind: "network",
      retryable: true,
      cause: error,
    });
  }

  return new ApiError({
    message: rawMessage.trim().length > 0 ? rawMessage : fallback,
    code: "CLIENT_ERROR",
    kind: "unknown",
    retryable: false,
    cause: error,
  });
}

/** Throw an `ApiError` for any non-2xx response. */
export async function throwIfNotOk(response: Response, fallback?: string): Promise<void> {
  if (!response.ok) {
    throw await parseApiError(response, fallback);
  }
}

/** Read a successful JSON response, normalizing malformed bodies to ApiError. */
export async function readJsonResponse<T>(
  response: Response,
  fallback = "The server returned an unexpected response.",
): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    throw new ApiError({
      status: response.status,
      code: "INVALID_RESPONSE",
      message: fallback,
      kind: "http",
      cause: error,
    });
  }
}

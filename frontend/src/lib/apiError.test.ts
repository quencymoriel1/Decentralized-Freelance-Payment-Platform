import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  apiErrorFromUnknown,
  parseApiError,
  parseErrorPayload,
} from "./apiError";
import { extractErrorMessage, fetchJobs, submitProposal } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

describe("parseApiError (#555)", () => {
  it("parses the standardized envelope with code, message, details and request id", async () => {
    const response = jsonResponse(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid job details",
          details: [
            { field: "title", issue: "Title is required" },
            { field: "milestones", issue: "Add at least one milestone" },
          ],
        },
      },
      400,
      { "X-Request-Id": "req-abc-123" },
    );

    const error = await parseApiError(response, "Could not create the job (HTTP 400)");

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toBe(
      "Invalid job details: title: Title is required, milestones: Add at least one milestone",
    );
    expect(error.details).toEqual([
      { field: "title", issue: "Title is required" },
      { field: "milestones", issue: "Add at least one milestone" },
    ]);
    expect(error.requestId).toBe("req-abc-123");
    expect(error.kind).toBe("http");
    expect(error.isValidationError).toBe(true);
    expect(error.recoveryAction).toBe("Correct the highlighted fields and retry.");
  });

  it("reads a request id from the body when no header is present", async () => {
    const response = jsonResponse(
      { error: { code: "CONFLICT", message: "Duplicate job", requestId: "body-req-9" } },
      409,
    );

    const error = await parseApiError(response, "fallback");
    expect(error.requestId).toBe("body-req-9");
    expect(error.isConflictError).toBe(true);
    expect(error.recoveryAction).toBe("Reload the latest data and retry.");
  });

  it("keeps the fallback status text and server message for legacy string errors", async () => {
    const response = jsonResponse({ error: "Job not found" }, 404);

    const error = await parseApiError(response, "Could not load job (HTTP 404)");

    expect(error.message).toBe("Could not load job (HTTP 404): Job not found");
    expect(error.code).toBe("NOT_FOUND");
    expect(error.retryable).toBe(false);
  });

  it("does not leak HTML from a non-JSON error body", async () => {
    const response = new Response("<html><body>Bad Gateway</body></html>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    });

    const error = await parseApiError(response, "Could not load jobs (HTTP 502)");

    expect(error.message).toBe("Could not load jobs (HTTP 502)");
    expect(error.message).not.toContain("<html>");
    expect(error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(error.retryable).toBe(true);
  });

  it("handles an empty error body with a safe fallback", async () => {
    const error = await parseApiError(new Response("", { status: 503 }), "Service unavailable");

    expect(error.status).toBe(503);
    expect(error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(error.message).toBe("Service unavailable");
    expect(error.retryable).toBe(true);
  });

  it("maps known codes to actionable messages when the body has no message", async () => {
    const response = jsonResponse({ error: { code: "UNAUTHORIZED" } }, 401);

    const error = await parseApiError(response, "Authentication failed (HTTP 401)");

    expect(error.isAuthError).toBe(true);
    expect(error.message).toBe(
      "Your session has expired. Reconnect your wallet and try again.",
    );
    expect(error.recoveryAction).toBe("Reconnect your wallet and try again.");
  });

  it("maps validation details from payload aliases", () => {
    const parsed = parseErrorPayload({
      error: {
        code: "VALIDATION_ERROR",
        message: "Bad input",
        details: [{ field: "amount", message: "Must be greater than zero" }],
      },
    });

    expect(parsed.code).toBe("VALIDATION_ERROR");
    expect(parsed.details).toEqual([{ field: "amount", issue: "Must be greater than zero" }]);
  });

  it("still returns a message through extractErrorMessage", () => {
    const fallback = "Could not save";
    expect(
      extractErrorMessage(
        { error: { message: "Validation failed", details: [{ field: "email", issue: "Invalid" }] } },
        fallback,
      ),
    ).toBe("Validation failed: email: Invalid");
    expect(extractErrorMessage({ error: "Nope" }, fallback)).toBe("Could not save: Nope");
    expect(extractErrorMessage(null, fallback)).toBe(fallback);
  });
});

describe("apiErrorFromUnknown (#555)", () => {
  it("normalizes network failures into a retryable ApiError", () => {
    const error = apiErrorFromUnknown(new TypeError("Failed to fetch"));

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(0);
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.kind).toBe("network");
    expect(error.retryable).toBe(true);
    expect(error.recoveryAction).toBe("Check your connection and retry.");
  });

  it("normalizes timeout failures", () => {
    const error = apiErrorFromUnknown(new Error("Request timed out"));

    expect(error.code).toBe("TIMEOUT");
    expect(error.kind).toBe("timeout");
    expect(error.retryable).toBe(true);
  });

  it("normalizes abort failures without suggesting a retry", () => {
    const abort = new Error("The operation was aborted");
    abort.name = "AbortError";
    const error = apiErrorFromUnknown(abort);

    expect(error.code).toBe("ABORTED");
    expect(error.kind).toBe("abort");
    expect(error.retryable).toBe(false);
  });

  it("preserves a client-side session error message", () => {
    const error = apiErrorFromUnknown(new Error("Session dismissed"));

    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("CLIENT_ERROR");
    expect(error.message).toBe("Session dismissed");
  });
});

describe("api helpers throw typed ApiError (#555)", () => {
  it("throws a typed network ApiError when fetch rejects", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));

    await expect(fetchJobs()).rejects.toMatchObject({
      name: "ApiError",
      code: "NETWORK_ERROR",
      kind: "network",
      status: 0,
      retryable: true,
    });
  });

  it("routes non-JSON read failures through the shared parser", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("gateway down", { status: 500 })),
    );

    const error = await fetchJobs().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(500);
    expect((error as ApiError).message).toContain("Could not load jobs (HTTP 500)");
    expect((error as ApiError).message).not.toContain("gateway down");
  });

  it("surfaces validation details from a mutation helper", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: "Proposal rejected",
              details: [{ field: "coverLetter", issue: "Too short" }],
            },
          },
          422,
        ),
      ),
    );

    const error = await submitProposal("job-1", { coverLetter: "x" }, "token").catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("VALIDATION_ERROR");
    expect((error as ApiError).details).toEqual([
      { field: "coverLetter", issue: "Too short" },
    ]);
    expect((error as ApiError).message).toBe("Proposal rejected: coverLetter: Too short");
  });

  it("surfaces a 401 as an auth ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Invalid or expired token" } },
          401,
        ),
      ),
    );

    const error = await fetchJobs().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect((error as ApiError).isAuthError).toBe(true);
    expect((error as ApiError).message).toBe("Invalid or expired token");
  });
});

import type { EndpointStatus } from "./types";

export interface ClassificationResult {
  status: EndpointStatus;
  summary: string;
}

/**
 * Classify an HTTP response into an EndpointStatus.
 *
 * Rules:
 *  2xx                       → valid
 *  404, 405, 501             → invalid_endpoint
 *  401, 403                  → insufficient_scopes
 *  400, 422 (bad request)    → error (likely bad params — caller may retry)
 *  everything else           → error
 */
export function classify(
  httpStatus: number | null,
  responseBody: unknown,
  endpointPath: string,
  method: string
): ClassificationResult {
  if (httpStatus === null) {
    return {
      status: "error",
      summary: "No HTTP response received — request failed to complete (network error or timeout).",
    };
  }

  if (httpStatus >= 200 && httpStatus < 300) {
    return {
      status: "valid",
      summary: buildValidSummary(httpStatus, responseBody, endpointPath, method),
    };
  }

  if (httpStatus === 404) {
    const detail = extractErrorMessage(responseBody);
    return {
      status: "invalid_endpoint",
      summary: `404 Not Found — endpoint does not exist in the API${detail ? ": " + detail : "."} Path: ${method} ${endpointPath}`,
    };
  }

  if (httpStatus === 405) {
    return {
      status: "invalid_endpoint",
      summary: `405 Method Not Allowed — ${method} is not supported on ${endpointPath}. The endpoint path may exist but not with this HTTP method.`,
    };
  }

  if (httpStatus === 501) {
    return {
      status: "invalid_endpoint",
      summary: `501 Not Implemented — endpoint is not implemented by the server: ${method} ${endpointPath}.`,
    };
  }

  if (httpStatus === 401) {
    const detail = extractErrorMessage(responseBody);
    return {
      status: "insufficient_scopes",
      summary: `401 Unauthorized — the connected account's credentials are invalid or expired${detail ? ": " + detail : "."}`,
    };
  }

  if (httpStatus === 403) {
    const detail = extractErrorMessage(responseBody);
    const isScopeError = isScopeRelated(responseBody, detail);
    return {
      status: "insufficient_scopes",
      summary: isScopeError
        ? `403 Forbidden — the connected account lacks the required OAuth scopes${detail ? ": " + detail : "."}`
        : `403 Forbidden — access denied${detail ? ": " + detail : "."}`,
    };
  }

  if (httpStatus === 400) {
    const detail = extractErrorMessage(responseBody);
    return {
      status: "error",
      summary: `400 Bad Request — the request was malformed${detail ? ": " + detail : "."}`,
    };
  }

  if (httpStatus === 422) {
    const detail = extractErrorMessage(responseBody);
    return {
      status: "error",
      summary: `422 Unprocessable Entity — the request body was invalid${detail ? ": " + detail : "."}`,
    };
  }

  if (httpStatus >= 500) {
    const detail = extractErrorMessage(responseBody);
    return {
      status: "error",
      summary: `${httpStatus} Server Error — the API returned an internal error${detail ? ": " + detail : "."}`,
    };
  }

  // Catch-all
  const detail = extractErrorMessage(responseBody);
  return {
    status: "error",
    summary: `Unexpected HTTP ${httpStatus}${detail ? ": " + detail : "."}`,
  };
}

/**
 * Build a descriptive summary for a successful (2xx) response.
 */
function buildValidSummary(
  status: number,
  body: unknown,
  path: string,
  method: string
): string {
  if (status === 204) {
    return `204 No Content — ${method} ${path} succeeded with no response body.`;
  }

  if (!body || typeof body !== "object") {
    return `${status} — ${method} ${path} succeeded.`;
  }

  const obj = body as Record<string, unknown>;

  // Single resource response (check before arrays — a resource with an `id` and a
  // small incidental array like `labelIds` should be described as a resource, not a list)
  if (typeof obj.id === "string") {
    return `${status} — Returned resource with id="${obj.id}" from ${path}.`;
  }

  // Look for list responses — prefer primary data arrays over metadata arrays
  const PREFERRED_KEYS = ["items", "messages", "threads", "events", "labels", "calendars", "files", "users", "results", "data"];
  const arrayEntries = Object.entries(obj).filter(([, v]) => Array.isArray(v) && (v as unknown[]).length > 0);

  if (arrayEntries.length > 0) {
    // Pick the first preferred key found, or fall back to the largest array
    const preferred = arrayEntries.find(([k]) => PREFERRED_KEYS.includes(k.toLowerCase()));
    const [key, value] = preferred ?? arrayEntries.sort((a, b) => (b[1] as unknown[]).length - (a[1] as unknown[]).length)[0];
    return `${status} — Returned list of ${key} (${(value as unknown[]).length} item${(value as unknown[]).length !== 1 ? "s" : ""}) from ${path}.`;
  }

  return `${status} — ${method} ${path} succeeded.`;
}

/**
 * Extract a human-readable error message from various response formats.
 */
export function extractErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;

  const obj = body as Record<string, unknown>;

  // Google API error format: { error: { message: "..." } }
  if (obj.error && typeof obj.error === "object") {
    const err = obj.error as Record<string, unknown>;
    if (typeof err.message === "string") return err.message;
  }

  // Simple { message: "..." }
  if (typeof obj.message === "string") return obj.message;

  // { error: "..." }
  if (typeof obj.error === "string") return obj.error;

  // { error_description: "..." }
  if (typeof obj.error_description === "string") return obj.error_description;

  return null;
}

/**
 * Detect if a 403 response is specifically about OAuth scopes.
 */
function isScopeRelated(body: unknown, extractedMessage: string | null): boolean {
  const text = [
    extractedMessage,
    JSON.stringify(body),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return (
    text.includes("scope") ||
    text.includes("permission") ||
    text.includes("insufficient") ||
    text.includes("forbidden")
  );
}

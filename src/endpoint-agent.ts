import { Composio } from "@composio/core";
import type { EndpointDefinition, EndpointReport, EndpointStatus } from "./types";
import { ResourceStore } from "./resource-store";
import { classify, extractErrorMessage } from "./classifier";
import { buildBody, buildQueryParams } from "./body-builder";

interface EndpointAgentParams {
  composio: Composio;
  connectedAccountId: string;
  endpoint: EndpointDefinition;
  store: ResourceStore;
}

/**
 * Test a single endpoint and return its EndpointReport.
 *
 * Flow:
 * 1. Resolve any path parameters (e.g. {messageId}) from the resource store
 * 2. Build query params and request body from parameter definitions
 * 3. Call proxyExecute
 * 4. On 400/422, retry with a stripped-down request
 * 5. Classify the response and extract IDs into the resource store
 */
export async function testEndpoint(
  params: EndpointAgentParams
): Promise<EndpointReport> {
  const { composio, connectedAccountId, endpoint, store } = params;

  // --- Step 1: Resolve path parameters ---
  const { resolvedPath, unresolved } = resolvePath(endpoint.path, endpoint.parameters.path, store);

  // If we couldn't resolve required path params, probe with a dummy ID
  // to learn whether the endpoint exists at all
  if (unresolved.length > 0) {
    return probeWithDummyId(params, resolvedPath, unresolved);
  }

  // --- Step 2: Build query params and body ---
  const queryParams = buildQueryParams(endpoint.parameters.query);
  const body = endpoint.parameters.body
    ? buildBody(endpoint.parameters.body.fields)
    : undefined;

  // --- Step 3: First attempt ---
  let response = await callEndpoint({
    composio,
    connectedAccountId,
    path: resolvedPath,
    method: endpoint.method,
    queryParams,
    body,
  });

  // --- Step 4a: Retry on path-doubling 404 (proxy base-path quirk) ---
  // Some Composio proxies (e.g. Google Calendar) prepend a base path like /calendar/v3
  // so a path of /calendar/v3/... becomes /calendar/v3/calendar/v3/... — a doubled path.
  // Detect this from the HTML 404 body and strip the doubled prefix, then retry.
  if (response.status === 404 && isHtmlResponse(response.data)) {
    const correctedPath = detectAndFixDoublePath(resolvedPath, response.data);
    if (correctedPath && correctedPath !== resolvedPath) {
      const retryResponse = await callEndpoint({
        composio,
        connectedAccountId,
        path: correctedPath,
        method: endpoint.method,
        queryParams,
        body,
      });
      if (isMoreSuccessful(retryResponse.status, response.status)) {
        response = retryResponse;
        // Use corrected path for resource extraction
        if ((retryResponse.status ?? 0) >= 200 && (retryResponse.status ?? 0) < 300) {
          store.extractFromResponse(retryResponse.data, correctedPath);
        }
      }
    }
  }

  // --- Step 4b: Retry on 400/422 with no optional params ---
  if (response.status === 400 || response.status === 422) {
    // Retry with minimal body (required fields only — same as our default, but try without query params too)
    const retryResponse = await callEndpoint({
      composio,
      connectedAccountId,
      path: resolvedPath,
      method: endpoint.method,
      queryParams: [], // drop all query params
      body,           // keep body (already required-only)
    });

    // Only use retry result if it's more successful
    if (isMoreSuccessful(retryResponse.status, response.status)) {
      response = retryResponse;
    }
  }

  // --- Step 5: Classify and extract resources ---
  const { status, summary } = classify(
    response.status ?? null,
    response.data,
    resolvedPath,
    endpoint.method
  );

  // Store discovered resource IDs for use by dependent endpoints
  if (status === "valid" && response.data) {
    store.extractFromResponse(response.data, resolvedPath);
  }

  // Truncate and redact response body
  const safeBody = sanitizeResponseBody(response.data);

  return {
    tool_slug: endpoint.tool_slug,
    method: endpoint.method,
    path: endpoint.path,
    status,
    http_status_code: response.status ?? null,
    response_summary: summary,
    response_body: safeBody,
    required_scopes: endpoint.required_scopes,
    available_scopes: extractAvailableScopes(response.data, response.status),
  };
}

const DUMMY_ID = "__probe_nonexistent_id__";

/**
 * Probe an endpoint with a dummy ID when real IDs aren't available.
 *
 * This lets us distinguish "endpoint doesn't exist" (404) from
 * "endpoint exists but we don't have a valid resource ID" (400/403).
 */
async function probeWithDummyId(
  params: EndpointAgentParams,
  partialPath: string,
  unresolved: string[]
): Promise<EndpointReport> {
  const { composio, connectedAccountId, endpoint } = params;

  // Substitute dummy ID for all unresolved params
  let probePath = partialPath;
  for (const paramName of unresolved) {
    probePath = probePath.replace(`{${paramName}}`, DUMMY_ID);
  }

  const queryParams = buildQueryParams(endpoint.parameters.query);
  const body = endpoint.parameters.body
    ? buildBody(endpoint.parameters.body.fields)
    : undefined;

  const response = await callEndpoint({
    composio,
    connectedAccountId,
    path: probePath,
    method: endpoint.method,
    queryParams,
    body,
  });

  const httpStatus = response.status ?? null;
  const errorMsg = extractErrorMessage(response.data);

  let status: EndpointStatus;
  let summary: string;

  if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
    // Succeeded with dummy ID — endpoint is valid
    status = "valid";
    summary = `${httpStatus} — endpoint responded successfully (probed with dummy ID for unresolved params: ${unresolved.join(", ")}).`;
  } else if (httpStatus === 400 || httpStatus === 422) {
    // Rejected our dummy ID format → endpoint exists, just didn't like the ID
    status = "valid";
    summary = `Probe: ${httpStatus} indicates endpoint exists (rejected dummy ID format). Unresolved params: ${unresolved.join(", ")}. Detail: ${errorMsg ?? "none"}`;
  } else if (httpStatus === 403 || httpStatus === 401) {
    // Permission error → endpoint exists
    const { status: classified, summary: classifiedSummary } = classify(
      httpStatus, response.data, probePath, endpoint.method
    );
    status = classified;
    summary = `Probe: ${classifiedSummary} (probed with dummy ID for unresolved params: ${unresolved.join(", ")})`;
  } else if (httpStatus === 404) {
    // Ambiguous: could be fake endpoint or just bad ID.
    // Lean toward invalid_endpoint since we have no evidence it exists.
    status = "invalid_endpoint";
    summary = `Probe: 404 with dummy ID — likely endpoint does not exist. Unresolved: ${unresolved.join(", ")}. Detail: ${errorMsg ?? "none"}`;
  } else if (httpStatus === 405) {
    status = "invalid_endpoint";
    summary = `Probe: 405 Method Not Allowed — ${endpoint.method} not supported on ${endpoint.path}.`;
  } else {
    status = "error";
    summary = `Probe with dummy ID returned HTTP ${httpStatus ?? "no response"}. Could not resolve: ${unresolved.join(", ")}. Detail: ${errorMsg ?? "none"}`;
  }

  return {
    tool_slug: endpoint.tool_slug,
    method: endpoint.method,
    path: endpoint.path,
    status,
    http_status_code: httpStatus,
    response_summary: summary,
    response_body: sanitizeResponseBody(response.data),
    required_scopes: endpoint.required_scopes,
    available_scopes: extractAvailableScopes(response.data, response.status),
  };
}

/**
 * Make a single proxyExecute call and return the raw response.
 */
async function callEndpoint(params: {
  composio: Composio;
  connectedAccountId: string;
  path: string;
  method: string;
  queryParams: Array<{ in: "query"; name: string; value: unknown }>;
  body?: Record<string, unknown>;
}): Promise<{ status: number | undefined; data: unknown; headers?: Record<string, string> }> {
  try {
    const result = await params.composio.tools.proxyExecute({
      endpoint: params.path,
      method: params.method as "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
      connectedAccountId: params.connectedAccountId,
      parameters: params.queryParams.length > 0 ? params.queryParams : undefined,
      ...(params.body && Object.keys(params.body).length > 0 ? { body: params.body } : {}),
    });
    return result as { status: number | undefined; data: unknown; headers?: Record<string, string> };
  } catch (err) {
    // Network/library error — no HTTP response
    return {
      status: undefined,
      data: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * Resolve path parameters like {messageId} from the resource store.
 *
 * Returns the resolved path and a list of any param names that couldn't be resolved.
 */
function resolvePath(
  pathTemplate: string,
  pathParamDefs: Array<{ name: string; type: string; required: boolean; description: string }>,
  store: ResourceStore
): { resolvedPath: string; unresolved: string[] } {
  const unresolved: string[] = [];
  let resolved = pathTemplate;

  for (const param of pathParamDefs) {
    const placeholder = `{${param.name}}`;
    if (!resolved.includes(placeholder)) continue;

    // Try to find a matching ID in the resource store
    // Strategy: strip "Id" suffix to get resource type (e.g. "messageId" → "message")
    const resourceType = stripIdSuffix(param.name);
    const ids = store.get(resourceType);

    if (ids.length > 0) {
      resolved = resolved.replace(placeholder, ids[0]);
    } else if (!param.required) {
      // Optional path param — remove it
      resolved = resolved.replace("/" + placeholder, "").replace(placeholder, "");
    } else {
      unresolved.push(param.name);
    }
  }

  return { resolvedPath: resolved, unresolved };
}

/**
 * Strip common ID suffixes to derive a resource type.
 * "messageId" → "message", "eventId" → "event", "threadId" → "thread"
 */
function stripIdSuffix(paramName: string): string {
  const lower = paramName.toLowerCase();
  if (lower.endsWith("id")) return lower.slice(0, -2);
  return lower;
}

/**
 * Returns true if newStatus represents a "more successful" result than oldStatus.
 */
function isMoreSuccessful(newStatus: number | undefined, oldStatus: number | undefined): boolean {
  if (newStatus === undefined) return false;
  if (oldStatus === undefined) return true;
  // 2xx beats anything non-2xx
  const newIsSuccess = newStatus >= 200 && newStatus < 300;
  const oldIsSuccess = oldStatus >= 200 && oldStatus < 300;
  if (newIsSuccess && !oldIsSuccess) return true;
  // Prefer a more specific error (404/403 > 400)
  if (!newIsSuccess && !oldIsSuccess && newStatus !== oldStatus) {
    // 404/403 are more informative than 400
    if ((newStatus === 404 || newStatus === 403) && oldStatus === 400) return true;
  }
  return false;
}

/**
 * Truncate large response bodies and redact common sensitive fields.
 */
function sanitizeResponseBody(body: unknown): unknown {
  if (!body || typeof body !== "object") return body;

  // Truncate at the data level: limit arrays to 5 items, then redact
  const trimmed = trimLargeArrays(body, 5);
  return redactSensitiveFields(trimmed);
}

/**
 * Recursively limit arrays to `maxItems` entries to keep response bodies small.
 */
function trimLargeArrays(obj: unknown, maxItems: number): unknown {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    const sliced = obj.slice(0, maxItems).map((item) => trimLargeArrays(item, maxItems));
    if (obj.length > maxItems) {
      sliced.push(`...(${obj.length - maxItems} more items truncated)`);
    }
    return sliced;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    result[key] = trimLargeArrays(value, maxItems);
  }
  return result;
}

const SENSITIVE_FIELDS = new Set([
  "email", "emailaddress", "name", "displayname", "fullname",
  "phonenumber", "phone", "snippet", "body", "raw",
]);

function redactSensitiveFields(obj: unknown): unknown {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(redactSensitiveFields);

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (SENSITIVE_FIELDS.has(key.toLowerCase())) {
      result[key] = "[redacted]";
    } else {
      result[key] = redactSensitiveFields(value);
    }
  }
  return result;
}

/**
 * Try to extract available OAuth scopes from the response.
 * Google APIs sometimes include scope info in 403 error responses.
 */
function extractAvailableScopes(body: unknown, status: number | undefined): string[] {
  if (!body || typeof body !== "object") return [];
  if (status !== 403 && status !== 401) return [];

  const obj = body as Record<string, unknown>;

  // Check for Google API error detail
  if (obj.error && typeof obj.error === "object") {
    const err = obj.error as Record<string, unknown>;
    // Google sometimes returns scopes in error details
    if (Array.isArray(err.details)) {
      for (const detail of err.details) {
        if (detail && typeof detail === "object") {
          const d = detail as Record<string, unknown>;
          if (typeof d.metadata === "object" && d.metadata) {
            const meta = d.metadata as Record<string, unknown>;
            if (typeof meta.consumer === "string" && meta.consumer.includes("scope")) {
              return [meta.consumer];
            }
          }
        }
      }
    }
  }

  return [];
}

/**
 * Returns true if the response body appears to be HTML (e.g. Google's error page).
 */
function isHtmlResponse(body: unknown): boolean {
  if (typeof body === "string") {
    return body.trimStart().startsWith("<!DOCTYPE") || body.trimStart().startsWith("<html");
  }
  return false;
}

/**
 * When a Composio proxy prepends a base path (e.g. /calendar/v3), the endpoint path
 * gets doubled: /calendar/v3/calendar/v3/calendars/primary/events.
 *
 * This function:
 * 1. Parses the actual URL from the HTML 404 body (Google embeds it in a <code> tag)
 * 2. Detects the repeated prefix
 * 3. Returns the corrected path (stripped of the repeated prefix)
 */
function detectAndFixDoublePath(originalPath: string, htmlBody: unknown): string | null {
  if (typeof htmlBody !== "string") return null;

  // Extract the URL from Google's HTML error: <code>/some/doubled/path?...</code>
  const match = htmlBody.match(/<code>([^<]+)<\/code>/);
  if (!match) return null;

  const urlInError = match[1].split("?")[0]; // strip query string

  // Check if the original path appears within the URL in error (after some prefix)
  const idx = urlInError.indexOf(originalPath);
  if (idx <= 0) return null; // no doubling detected

  // The prefix that the proxy added is everything before our path appears
  const proxyPrefix = urlInError.slice(0, idx);

  // The corrected path strips the proxy prefix from the original path
  if (originalPath.startsWith(proxyPrefix)) {
    return originalPath.slice(proxyPrefix.length);
  }

  return null;
}

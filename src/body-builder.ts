import type { ParameterDef } from "./types";

/**
 * Build a minimal valid request body from a list of body parameter definitions.
 *
 * Strategy:
 * - Only populate REQUIRED fields (optional fields risk introducing unexpected errors)
 * - Use type + description to infer appropriate values
 * - Handle known special cases (RFC 2822 emails, RFC3339 datetimes, nested objects)
 */
export function buildBody(
  fields: ParameterDef[]
): Record<string, unknown> {
  const body: Record<string, unknown> = {};

  for (const field of fields) {
    if (!field.required) continue; // skip optional fields to minimize risk
    body[field.name] = buildFieldValue(field);
  }

  return body;
}

/**
 * Build a value for a single parameter field based on its type and description.
 */
function buildFieldValue(field: ParameterDef): unknown {
  const desc = field.description.toLowerCase();
  const name = field.name.toLowerCase();

  switch (field.type) {
    case "string":
      return buildStringValue(name, desc);

    case "integer":
    case "number":
      return 1;

    case "boolean":
      return false;

    case "array":
      return [];

    case "object":
      return buildObjectValue(name, desc);

    default:
      return buildStringValue(name, desc);
  }
}

/**
 * Build a string value, handling known special formats.
 */
function buildStringValue(name: string, desc: string): string {
  // RFC 2822 email encoded as base64url (any API requiring this format)
  if (name === "raw" || desc.includes("rfc 2822") || desc.includes("base64url")) {
    return buildBase64Email();
  }

  // RFC3339 datetime
  if (
    name.includes("datetime") ||
    name.includes("date_time") ||
    desc.includes("rfc3339") ||
    desc.includes("datetime") ||
    name === "start" ||
    name === "end"
  ) {
    return getFutureDatetime();
  }

  // Timezone
  if (name.includes("timezone") || name.includes("time_zone") || desc.includes("timezone")) {
    return "UTC";
  }

  // Email address
  if (name.includes("email") || desc.includes("email address")) {
    return "test@example.com";
  }

  // Summary/title
  if (name === "summary" || name === "title" || name === "subject") {
    return "API Test";
  }

  // Description
  if (name === "description" || name === "body") {
    return "Automated API endpoint test";
  }

  // ID fields
  if (name.endsWith("id") || name.endsWith("_id")) {
    return "test-id";
  }

  // Default
  return "test";
}

/**
 * Build an object value based on field name/description.
 * Handles well-known nested structures (datetime ranges, encoded message bodies).
 */
function buildObjectValue(name: string, desc: string): Record<string, unknown> {
  // Calendar event start/end time object
  if (name === "start" || name === "end" || desc.includes("datetimezone") || desc.includes("datetime") && desc.includes("timezone")) {
    const offset = name === "end" ? 1 : 0;
    return {
      dateTime: getFutureDatetime(offset),
      timeZone: "UTC",
    };
  }

  // Message object containing a raw encoded email body (e.g. draft/send endpoints)
  if (name === "message" && (desc.includes("raw") || desc.includes("rfc 2822") || desc.includes("base64"))) {
    return {
      raw: buildBase64Email(),
    };
  }

  // Default: empty object (better than guessing wrong fields)
  return {};
}

/**
 * Build a minimal valid RFC 2822 email encoded as base64url.
 * Used by any API that expects a "raw" base64url-encoded email field.
 */
function buildBase64Email(): string {
  const emailContent = [
    "From: test@example.com",
    "To: test@example.com",
    "Subject: API Endpoint Test",
    "Content-Type: text/plain",
    "",
    "This is an automated API endpoint validation test.",
  ].join("\r\n");

  // base64url encode (URL-safe base64: + → -, / → _, no padding =)
  const base64 = Buffer.from(emailContent).toString("base64");
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Returns an RFC3339 datetime string offset by `hourOffset` hours from now.
 */
function getFutureDatetime(hourOffset = 0): string {
  const d = new Date();
  d.setHours(d.getHours() + 1 + hourOffset);
  d.setMinutes(0, 0, 0);
  return d.toISOString().replace(".000Z", "Z");
}

/**
 * Build query parameters, only including required ones.
 */
export function buildQueryParams(
  queryDefs: ParameterDef[]
): Array<{ in: "query"; name: string; value: unknown }> {
  return queryDefs
    .filter((p) => p.required)
    .map((p) => ({
      in: "query" as const,
      name: p.name,
      value: buildFieldValue(p),
    }));
}

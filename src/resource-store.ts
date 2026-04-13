/**
 * ResourceStore — shared store of resource IDs/objects discovered during endpoint testing.
 *
 * As endpoints succeed (especially list endpoints), their responses are parsed and IDs
 * are stored here keyed by resource type (e.g. "message", "event"). Dependent endpoints
 * then look up this store to resolve path parameters like {messageId}.
 */
export class ResourceStore {
  private store = new Map<string, string[]>();

  /**
   * Add one or more IDs for a resource type.
   */
  add(resourceType: string, ids: string[]): void {
    const key = resourceType.toLowerCase();
    const existing = this.store.get(key) ?? [];
    const merged = Array.from(new Set([...existing, ...ids]));
    this.store.set(key, merged);
  }

  /**
   * Get stored IDs for a resource type. Returns [] if none found.
   */
  get(resourceType: string): string[] {
    return this.store.get(resourceType.toLowerCase()) ?? [];
  }

  /**
   * Check if any IDs exist for a resource type.
   */
  has(resourceType: string): boolean {
    const ids = this.store.get(resourceType.toLowerCase());
    return ids !== undefined && ids.length > 0;
  }

  /**
   * Extract and store resource IDs from a successful API response body.
   *
   * Strategy:
   * 1. Recursively scan for arrays of objects containing ID-like fields.
   * 2. Tag them using the array field name (singularized) as resource type.
   * 3. Also cross-reference with the endpoint path to store under path-inferred types.
   * 4. Handle single-resource responses (top-level object with an ID field).
   */
  extractFromResponse(responseBody: unknown, endpointPath: string): void {
    if (!responseBody || typeof responseBody !== "object") return;

    const body = responseBody as Record<string, unknown>;
    const pathType = inferResourceTypeFromPath(endpointPath);

    // Scan for arrays of objects with ID fields (up to 2 levels deep)
    const idsFromArrays = this.extractIdsFromArrays(body, 0);

    for (const { arrayKey, ids } of idsFromArrays) {
      const keyType = singularize(arrayKey);
      this.add(keyType, ids);

      // Also store under path-inferred type if different
      // e.g. { items: [...] } from /events → store as both "item" and "event"
      if (pathType && pathType !== keyType) {
        this.add(pathType, ids);
      }
    }

    // Handle single-resource responses (e.g. POST /events returns { id: "..." })
    const topId = extractId(body);
    if (topId && pathType) {
      this.add(pathType, [topId]);
    }
  }

  /**
   * Recursively scan an object for arrays of objects containing ID fields.
   * Returns array of { arrayKey, ids } pairs. Limits depth to avoid deep recursion.
   */
  private extractIdsFromArrays(
    obj: Record<string, unknown>,
    depth: number
  ): Array<{ arrayKey: string; ids: string[] }> {
    if (depth > 2) return [];

    const results: Array<{ arrayKey: string; ids: string[] }> = [];

    for (const [key, value] of Object.entries(obj)) {
      if (Array.isArray(value)) {
        const ids: string[] = [];
        for (const item of value) {
          const id = extractId(item);
          if (id) ids.push(id);
        }
        if (ids.length > 0) {
          results.push({ arrayKey: key, ids });
        }
      } else if (value && typeof value === "object" && depth < 2) {
        // Recurse into nested objects (e.g. { data: { items: [...] } })
        const nested = this.extractIdsFromArrays(
          value as Record<string, unknown>,
          depth + 1
        );
        results.push(...nested);
      }
    }

    return results;
  }
}

/**
 * Extract an ID from an object, checking common ID field names.
 * Returns the first string ID found, or null.
 */
function extractId(item: unknown): string | null {
  if (!item || typeof item !== "object") return null;
  const obj = item as Record<string, unknown>;

  // Check common ID field names in priority order
  for (const field of ID_FIELDS) {
    const val = obj[field];
    if (typeof val === "string" && val.length > 0) return val;
    if (typeof val === "number") return String(val);
  }

  return null;
}

const ID_FIELDS = ["id", "_id", "Id", "ID", "uuid", "key", "slug"];

/**
 * Infer a resource type from a path like /gmail/v1/users/me/messages/abc123
 * Returns the last meaningful path segment (singularized).
 */
export function inferResourceTypeFromPath(path: string): string | null {
  const segments = path.split("/").filter(Boolean);
  // Walk backwards to find the last meaningful resource segment
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    // Skip path param placeholders
    if (seg.startsWith("{")) continue;
    // Skip version segments like v1, v2, v3
    if (/^v\d+$/.test(seg)) continue;
    // Skip common non-resource segments
    if (NON_RESOURCE_SEGMENTS.has(seg.toLowerCase())) continue;
    // Skip if it looks like a pure numeric ID
    if (/^\d+$/.test(seg)) continue;
    // Skip if it looks like a resolved ID (contains many digits/hex chars, e.g. "19d25f6808c369a4")
    if (/^[a-f0-9-]{16,}$/i.test(seg)) continue;
    return singularize(seg);
  }
  return null;
}

const NON_RESOURCE_SEGMENTS = new Set([
  "me", "users", "primary", "api", "rest", "public", "private", "admin",
]);

/**
 * Simple singularization: handles common English plural patterns.
 */
export function singularize(word: string): string {
  const lower = word.toLowerCase();

  // Don't singularize words that aren't plural
  if (UNCOUNTABLE.has(lower)) return lower;

  // "statuses" → "status", "addresses" → "address"
  if (lower.endsWith("sses")) return lower.slice(0, -2);
  // "categories" → "category", "entries" → "entry"
  if (lower.endsWith("ies") && lower.length > 4) return lower.slice(0, -3) + "y";
  // "indices" → "index" (special case)
  if (lower.endsWith("ices")) return lower.slice(0, -4) + "ex";
  // "buses" → "bus", "cases" → "case"
  if (lower.endsWith("ses") && !lower.endsWith("sses")) return lower.slice(0, -1);
  // "fixes" → "fix", "patches" → "patch"
  if (lower.endsWith("xes") || lower.endsWith("ches") || lower.endsWith("shes")) return lower.slice(0, -2);
  // General: "messages" → "message", "events" → "event"
  if (lower.endsWith("s") && !lower.endsWith("ss") && !lower.endsWith("us") && !lower.endsWith("is")) {
    return lower.slice(0, -1);
  }

  return lower;
}

const UNCOUNTABLE = new Set([
  "data", "media", "metadata", "info", "feedback", "status", "cache", "trash",
]);

import type { EndpointDefinition } from "./types";
import { singularize, inferResourceTypeFromPath } from "./resource-store";

/**
 * Build execution levels from a dependency graph of endpoints.
 *
 * Level 0: endpoints with no path params (can run immediately)
 * Level 1: endpoints whose path params can be provided by level-0 endpoints
 * Level N: endpoints whose path params can be provided by levels 0..N-1
 * Final level: endpoints whose params can never be resolved (will be probed with dummy IDs)
 *
 * Uses Kahn's algorithm (topological sort by layers).
 */
export function buildExecutionLevels(
  endpoints: EndpointDefinition[]
): EndpointDefinition[][] {
  // Compute needs and provides for each endpoint
  const needs = new Map<string, Set<string>>(); // tool_slug → set of resource types needed
  const provides = new Map<string, Set<string>>(); // tool_slug → set of resource types produced

  for (const ep of endpoints) {
    needs.set(ep.tool_slug, getNeeds(ep));
    provides.set(ep.tool_slug, getProvides(ep));
  }

  const remaining = new Set(endpoints.map((e) => e.tool_slug));
  const satisfied = new Set<string>(); // resource types available so far
  const levels: EndpointDefinition[][] = [];

  while (remaining.size > 0) {
    // Find all endpoints whose needs are fully satisfied
    const currentLevel: EndpointDefinition[] = [];

    for (const slug of remaining) {
      const epNeeds = needs.get(slug)!;
      const allSatisfied =
        epNeeds.size === 0 || [...epNeeds].every((n) => satisfied.has(n));
      if (allSatisfied) {
        currentLevel.push(endpoints.find((e) => e.tool_slug === slug)!);
      }
    }

    if (currentLevel.length === 0) {
      // Remaining endpoints have unsatisfiable dependencies — put them all in the final level
      // (they'll be probed with dummy IDs)
      const finalLevel = [...remaining].map(
        (slug) => endpoints.find((e) => e.tool_slug === slug)!
      );
      levels.push(finalLevel);
      break;
    }

    // Add this level's provides to the satisfied set
    for (const ep of currentLevel) {
      const epProvides = provides.get(ep.tool_slug)!;
      for (const p of epProvides) {
        satisfied.add(p);
      }
      remaining.delete(ep.tool_slug);
    }

    levels.push(currentLevel);
  }

  return levels;
}

/**
 * What resource types does this endpoint need? (from path params)
 * e.g. {messageId} → needs "message"
 */
function getNeeds(ep: EndpointDefinition): Set<string> {
  const result = new Set<string>();
  for (const param of ep.parameters.path) {
    if (param.required) {
      result.add(stripIdSuffix(param.name));
    }
  }
  // Also check for path placeholders not listed in parameters.path
  const placeholders = ep.path.match(/\{([^}]+)\}/g) ?? [];
  for (const ph of placeholders) {
    const name = ph.slice(1, -1);
    result.add(stripIdSuffix(name));
  }
  return result;
}

/**
 * What resource types might this endpoint produce?
 *
 * Inferred from the endpoint path:
 * - GET /users/me/messages → provides "message"
 * - POST /calendars/primary/events → provides "event"
 * - GET /users/me/labels → provides "label"
 */
function getProvides(ep: EndpointDefinition): Set<string> {
  const result = new Set<string>();

  // Infer from the last meaningful path segment (same logic as ResourceStore)
  const resourceType = inferResourceTypeFromPath(ep.path);
  if (resourceType) {
    result.add(resourceType);
  }

  // Also infer from path segments that look like resource collections
  const segments = ep.path.split("/").filter(Boolean);
  for (const seg of segments) {
    // Skip placeholders, version segments, known non-resource segments
    if (seg.startsWith("{") || /^v\d+$/.test(seg) || seg === "me" || seg === "users" || seg === "primary") {
      continue;
    }
    // If the segment ends in 's' it might be a collection
    if (seg.endsWith("s") && seg.length > 2) {
      result.add(singularize(seg));
    }
  }

  return result;
}

function stripIdSuffix(paramName: string): string {
  const lower = paramName.toLowerCase();
  if (lower.endsWith("id")) return lower.slice(0, -2);
  return lower;
}

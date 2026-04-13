import { Composio } from "@composio/core";
import type { EndpointDefinition, EndpointReport, TestReport } from "./types";
import { ResourceStore } from "./resource-store";
import { testEndpoint } from "./endpoint-agent";
import { buildExecutionLevels } from "./dag";
import { runWithLimit } from "./concurrency";

const MAX_CONCURRENCY = 5;

/**
 * Main orchestrator: test all endpoints and return a TestReport.
 *
 * Architecture:
 * ─────────────
 * 1. Resolve connected account IDs (toolkit slug → ca_xxx mapping).
 * 2. Build a dependency graph (DAG) of endpoints based on which path
 *    parameters each endpoint needs and which resource types each can provide.
 * 3. Execute endpoints level-by-level in topological order, with concurrency
 *    capped at MAX_CONCURRENCY per level. Each successful response feeds
 *    discovered IDs into a shared ResourceStore for later levels.
 * 4. Endpoints whose dependencies can never be resolved are placed in the
 *    final level and probed with dummy IDs to determine if they exist.
 *
 * This approach generalises to any app — we never hardcode resource types.
 */
export async function runAgent(params: {
  composio: Composio;
  connectedAccountId: string;
  endpoints: EndpointDefinition[];
}): Promise<TestReport> {
  const { composio, connectedAccountId, endpoints } = params;
  const store = new ResourceStore();

  // ── Step 1: Resolve real connected account IDs ─────────────────────────
  const accountMap = await resolveAccountMap(composio, connectedAccountId);
  console.log(`[agent] Account map resolved: ${JSON.stringify(Object.fromEntries(accountMap))}`);

  const resolveAccountId = (endpointPath: string): string =>
    pickAccountId(endpointPath, accountMap, connectedAccountId);

  // ── Step 2: Build dependency graph and execution levels ────────────────
  const levels = buildExecutionLevels(endpoints);
  console.log(
    `[agent] ${endpoints.length} total endpoints across ${levels.length} execution level(s): ` +
      levels.map((l, i) => `L${i}[${l.length}]`).join(", ")
  );

  // ── Step 3: Execute level by level ─────────────────────────────────────
  const allResults: EndpointReport[] = [];

  for (let i = 0; i < levels.length; i++) {
    const level = levels[i];
    console.log(
      `[agent] Level ${i}: executing ${level.length} endpoint(s) (concurrency: ${Math.min(MAX_CONCURRENCY, level.length)})`
    );

    const levelResults = await runWithLimit(
      level.map((endpoint) => () =>
        testEndpoint({
          composio,
          connectedAccountId: resolveAccountId(endpoint.path),
          endpoint,
          store,
        })
      ),
      MAX_CONCURRENCY
    );

    allResults.push(...levelResults);
    console.log(`[agent] Level ${i} complete. Resource store: ${describeStore(store, endpoints)}`);
  }

  // ── Step 4: Assemble report ────────────────────────────────────────────
  for (const r of allResults) {
    console.log(`[agent] ${r.tool_slug}: ${r.status} (HTTP ${r.http_status_code ?? "n/a"})`);
  }

  const summary = {
    valid: allResults.filter((r) => r.status === "valid").length,
    invalid_endpoint: allResults.filter((r) => r.status === "invalid_endpoint").length,
    insufficient_scopes: allResults.filter((r) => r.status === "insufficient_scopes").length,
    error: allResults.filter((r) => r.status === "error").length,
  };

  return {
    timestamp: new Date().toISOString(),
    total_endpoints: endpoints.length,
    results: allResults,
    summary,
  };
}

/**
 * List all connected accounts and build a map of toolkit slug → connectedAccountId.
 */
async function resolveAccountMap(
  composio: Composio,
  fallbackId: string
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const result = await composio.connectedAccounts.list({});
    const accounts = (result as { items?: Array<{ id: string; status?: string; toolkit?: { slug?: string } }> }).items ?? [];
    for (const account of accounts) {
      if (account.status !== "ACTIVE") continue;
      const slug = account.toolkit?.slug;
      if (slug && account.id) {
        map.set(slug.toLowerCase(), account.id);
      }
    }
  } catch (e) {
    console.warn(`[agent] Could not list connected accounts: ${e}. Will use fallback ID.`);
  }
  return map;
}

/**
 * Pick the right connectedAccountId for an endpoint path.
 */
function pickAccountId(
  endpointPath: string,
  accountMap: Map<string, string>,
  fallback: string
): string {
  const segments = endpointPath.toLowerCase().split("/").filter(Boolean);
  const leadSegment = segments[0] ?? "";

  // Pass 1: exact match on any segment
  for (const [toolkit, accountId] of accountMap) {
    if (segments.some((seg) => seg === toolkit)) return accountId;
  }

  // Pass 2: leading segment substring match (e.g. "calendar" ↔ "googlecalendar")
  for (const [toolkit, accountId] of accountMap) {
    if (leadSegment && (toolkit.includes(leadSegment) || leadSegment.includes(toolkit))) {
      return accountId;
    }
  }

  return fallback;
}

/**
 * Describe the current state of the resource store for logging.
 */
function describeStore(store: ResourceStore, endpoints: EndpointDefinition[]): string {
  const resourceTypes = new Set<string>();
  for (const e of endpoints) {
    for (const p of e.parameters.path) {
      const lower = p.name.toLowerCase();
      const type = lower.endsWith("id") ? lower.slice(0, -2) : lower;
      resourceTypes.add(type);
    }
  }

  const parts: string[] = [];
  for (const type of resourceTypes) {
    const ids = store.get(type);
    if (ids.length > 0) {
      parts.push(`${type}[${ids.length}]`);
    }
  }

  return parts.length > 0 ? parts.join(", ") : "no IDs yet";
}

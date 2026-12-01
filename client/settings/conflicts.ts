import type { PluginPaseoApi } from "@getpaseo/plugin/client";

export interface ProviderCheck {
  provider: string;
  label: string;
  /** "checked": `commands` is the provider's list in `project`. */
  status: "checked" | "not-checked" | "error";
  project?: string;
  error?: string;
  commands: { name: string; kind: "command" | "skill" }[];
}

export interface Conflict {
  provider: string;
  label: string;
  project?: string;
  kind: "command" | "skill";
}

const LOADED_STATUSES = ["idle", "running", "error", "initializing"] as const;
const PAGE_LIMIT = 200;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Asks one loaded agent per enabled provider for its slash commands and skills. Closed and
 * archived agents are skipped, because asking a closed agent would reload it.
 */
export async function checkProviders(paseo: PluginPaseoApi): Promise<ProviderCheck[]> {
  const snapshot = await paseo.providers.snapshot();
  const providers = snapshot.entries.filter((entry) => entry.enabled !== false);
  const chosen = new Map<string, { agentId: string; project?: string }>();
  const wanted = new Set(providers.map((entry) => entry.provider));

  let cursor: string | undefined;
  while (chosen.size < wanted.size) {
    const page = await paseo.agents.list({
      filter: { includeArchived: false, statuses: [...LOADED_STATUSES] },
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent, project } of page.entries) {
      if (!wanted.has(agent.provider) || chosen.has(agent.provider)) continue;
      if (agent.status === "closed" || agent.archivedAt) continue;
      chosen.set(agent.provider, { agentId: agent.id, project: project?.projectName });
    }
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (!page.pageInfo.hasMore || !cursor) break;
  }

  return Promise.all(
    providers.map(async (entry): Promise<ProviderCheck> => {
      const base = { provider: entry.provider, label: entry.label ?? entry.provider, commands: [] };
      const target = chosen.get(entry.provider);
      if (!target) return { ...base, status: "not-checked" };
      try {
        const result = await paseo.agents.ref(target.agentId).commands();
        if (result.error) return { ...base, status: "error", project: target.project, error: result.error };
        return {
          ...base,
          status: "checked",
          project: target.project,
          commands: result.commands.map((command) => ({
            name: command.name.replace(/^\//, ""),
            kind: command.kind === "skill" ? "skill" : "command",
          })),
        };
      } catch (error) {
        return { ...base, status: "error", project: target.project, error: message(error) };
      }
    }),
  );
}

/** Provider commands and skills that a plugin command with the same name hides. */
export function conflictsByName(checks: readonly ProviderCheck[]): Map<string, Conflict[]> {
  const byName = new Map<string, Conflict[]>();
  for (const check of checks) {
    if (check.status !== "checked") continue;
    for (const command of check.commands) {
      const list = byName.get(command.name) ?? [];
      list.push({ provider: check.provider, label: check.label, project: check.project, kind: command.kind });
      byName.set(command.name, list);
    }
  }
  return byName;
}

export function describeConflict(name: string, conflict: Conflict): string {
  const where = conflict.project ? ` (checked in ${conflict.project})` : "";
  return `Hides ${conflict.label}'s /${name} ${conflict.kind}${where}`;
}

import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { errorMessage } from "../../shared/errors";
import { formatCommandNames } from "./names";

export interface ProviderCheck {
  provider: string;
  label: string;
  /** "checked": `commands` is the provider's list in `project`. */
  status: "checked" | "not-checked" | "error";
  project?: string;
  error?: string;
  commands: { name: string; kind: "command" | "skill" }[];
}

const LOADED_STATUSES = ["idle", "running", "error", "initializing"] as const;
const PAGE_LIMIT = 200;

function message(error: unknown): string {
  const text = errorMessage(error);
  return text.trim() ? text : "unknown error";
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
        if (result.error != null) {
          return {
            ...base,
            status: "error",
            project: target.project,
            error: message(result.error),
          };
        }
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

/** Match checked inventories against the full runnable catalog in catalog order. */
export function analyzeChecks(checks: readonly ProviderCheck[], runnableNames: readonly string[]) {
  const warningsByName = new Map<string, string[]>(runnableNames.map((name) => [name, []]));
  const providers = checks.map((check) => {
    if (check.status !== "checked") return { ...check, matches: [] };
    const matches = new Set<string>();
    const where = check.project ? ` (checked in ${check.project})` : "";
    for (const { name, kind } of check.commands) {
      const warnings = warningsByName.get(name);
      if (!warnings) continue;
      const warning = `Hides ${check.label}'s /${name} ${kind}${where}`;
      if (!warnings.includes(warning)) warnings.push(warning);
      matches.add(name);
    }
    return { ...check, matches: runnableNames.filter((name) => matches.has(name)) };
  });
  const conflicting = runnableNames.filter((name) => warningsByName.get(name)?.length);
  const hasCommands = runnableNames.length > 0;
  const headline = summarizeChecks(checks, hasCommands, conflicting);
  return { providers, warningsByName, headline, hasCommands };
}

export function checkedCount(commands: readonly ProviderCheck["commands"][number][]): string {
  const kind = commands[0]?.kind;
  if (kind && commands.every((command) => command.kind === kind)) {
    return `${commands.length} ${kind}${commands.length === 1 ? "" : "s"}`;
  }
  return `${commands.length} commands and skills`;
}

interface CheckSummary {
  tone: "muted" | "warning" | "success";
  text: string;
  indicator?: "⚠" | "✓";
}

function summarizeChecks(
  checks: readonly ProviderCheck[],
  hasCommands: boolean,
  conflicting: readonly string[],
): CheckSummary {
  if (checks.length === 0) return { tone: "muted", text: "No enabled providers." };
  const checked = checks.filter((check) => check.status === "checked");
  if (checked.length === 0) {
    const headline = checks.some((check) => check.status === "error")
      ? "Couldn't check any provider."
      : "Nothing checked.";
    const hint = checks.some((check) => check.status === "not-checked")
      ? " Open an agent, then check again."
      : "";
    return { tone: "warning", text: headline + hint };
  }
  if (!hasCommands) return { tone: "muted", text: "No commands to check." };
  const partial = checked.length < checks.length;
  const coverage = partial ? ` (${checked.length} of ${checks.length} providers checked)` : "";
  if (conflicting.length > 0) {
    const count =
      conflicting.length === 1 ? "1 command conflicts" : `${conflicting.length} commands conflict`;
    return {
      tone: "warning",
      indicator: "⚠",
      text: `${count}: ${formatCommandNames(conflicting)}${coverage}`,
    };
  }
  if (partial) return { tone: "muted", text: `No conflicts found${coverage}` };
  return { tone: "success", indicator: "✓", text: "No conflicts found" };
}

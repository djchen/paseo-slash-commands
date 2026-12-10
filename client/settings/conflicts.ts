import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { errorText, formatCommandNames, inlineReason } from "./names";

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
      chosen.set(agent.provider, {
        agentId: agent.id,
        project: project?.projectName?.trim() || undefined,
      });
    }
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (!page.pageInfo.hasMore || !cursor) break;
  }

  return Promise.all(
    // Each provider gets fresh result objects; sharing and mutating `base` would save nothing here.
    // oxlint-disable-next-line oxc/no-map-spread -- a handful of providers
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
            error: errorText(result.error),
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
        return { ...base, status: "error", project: target.project, error: errorText(error) };
      }
    }),
  );
}

type Tone = "muted" | "warning" | "success";

interface Headline {
  tone: Tone;
  text: string;
  indicator?: string;
}

export interface ProviderReport {
  provider: string;
  label: string;
  /** Short accessible name for the chip: the label and status, without the detail. */
  name: string;
  /** Tooltip and expanded text; starts with the label. */
  detail: string;
  /** A `warning` tone also gives the chip a warning border and a warning expanded detail. */
  status: { icon: string; tone: Tone; count?: number };
  /** No eligible agent: muted label and dimmed provider icon. */
  skipped: boolean;
}

export interface CheckReport {
  headline: Headline;
  providers: ProviderReport[];
  projectNote?: string;
  warningsByName: Map<string, string[]>;
}

/** ⚠ with the text-presentation selector, so it takes the warning color instead of an emoji. */
const WARNING_SIGN = "\u26a0\ufe0e";
const OPEN_AGENT_HINT = " Open an agent, then check again.";
const NO_COMMANDS = "You have no slash commands to compare.";

/**
 * Matches checked inventories against the full runnable catalog in catalog order and builds the
 * report. `stale`: the latest refresh failed, so these are the previous check's results.
 */
export function analyzeChecks(
  checks: readonly ProviderCheck[],
  runnableNames: readonly string[],
  { stale = false }: { stale?: boolean } = {},
): CheckReport {
  const hasCommands = runnableNames.length > 0;
  const warningsByName = new Map<string, string[]>(runnableNames.map((name) => [name, []]));
  const checkedProjects = new Set<string>();
  const providers = checks.map((check): ProviderReport => {
    const { provider, label, project } = check;
    const where = project ? ` in ${project}` : "";
    let state: { name: string; detail: string; status: ProviderReport["status"] };
    if (check.status === "not-checked") {
      state = {
        name: "not checked",
        detail: `not checked (no open agent).${stale ? "" : OPEN_AGENT_HINT}`,
        status: { icon: "Minus", tone: "muted" },
      };
    } else if (check.status === "error") {
      state = {
        name: "couldn't check",
        // Provider errors often end with a period already.
        detail: `couldn't check${where} (${inlineReason(check.error)}).`,
        status: { icon: "CircleAlert", tone: "warning" },
      };
    } else {
      if (project) checkedProjects.add(project);
      const found = new Set<string>();
      const warningWhere = project ? ` (checked in ${project})` : "";
      for (const { name, kind } of check.commands) {
        const warnings = warningsByName.get(name);
        if (!warnings) continue;
        const warning = `Hides ${label}'s /${name} ${kind}${warningWhere}`;
        if (!warnings.includes(warning)) warnings.push(warning);
        found.add(name);
      }
      const matches = runnableNames.filter((name) => found.has(name));
      const checked = `${checkedCount(check.commands)}${where}`;
      // An empty inventory reads "found no …" rather than "checked 0 commands and skills".
      const none = check.commands.length > 0 ? null : `no commands or skills${where}`;
      if (!hasCommands) {
        state = {
          name: "checked",
          detail: `${none ? `found ${none}` : `checked ${checked}`}. ${NO_COMMANDS}`,
          status: { icon: "Info", tone: "muted" },
        };
      } else if (matches.length > 0) {
        state = {
          name: matches.length === 1 ? "1 conflict" : `${matches.length} conflicts`,
          detail: `conflicts with ${formatCommandNames(matches)}. Checked ${checked}.`,
          status: { icon: "TriangleAlert", tone: "warning", count: matches.length },
        };
      } else {
        state = {
          name: "no conflicts",
          detail: `no conflicts. ${none ? `Found ${none}` : `Checked ${checked}`}.`,
          status: stale ? { icon: "History", tone: "muted" } : { icon: "Check", tone: "success" },
        };
      }
    }
    return {
      provider,
      label,
      name: `${label}: ${state.name}${stale ? " (previous check)" : ""}`,
      detail: `${label}: ${state.detail}${stale ? " From the previous check." : ""}`,
      status: state.status,
      skipped: check.status === "not-checked",
    };
  });
  const conflicting = runnableNames.filter((name) => warningsByName.get(name)?.length);
  return {
    headline: summarizeChecks(checks, hasCommands, conflicting, stale),
    providers,
    projectNote: describeProjects(
      checks.some((check) => check.status === "checked"),
      [...checkedProjects],
    ),
    warningsByName,
  };
}

export function checkedCount(commands: readonly ProviderCheck["commands"][number][]): string {
  const kind = commands[0]?.kind;
  if (kind && commands.every((command) => command.kind === kind)) {
    return `${commands.length} ${kind}${commands.length === 1 ? "" : "s"}`;
  }
  return `${commands.length} commands and skills`;
}

function summarizeChecks(
  checks: readonly ProviderCheck[],
  hasCommands: boolean,
  conflicting: readonly string[],
  stale: boolean,
): Headline {
  if (checks.length === 0) return { tone: "muted", text: "No enabled providers." };
  const checked = checks.filter((check) => check.status === "checked").length;
  const errored = checks.filter((check) => check.status === "error").length;
  const skipped = checks.some((check) => check.status === "not-checked");
  const hint = stale ? "" : OPEN_AGENT_HINT;
  if (checked === 0) {
    if (errored > 0) {
      return { tone: "warning", text: `Couldn't check any provider.${skipped ? hint : ""}` };
    }
    return { tone: "warning", text: `No open agents to check.${hint}` };
  }
  if (!hasCommands) return { tone: "muted", text: NO_COMMANDS };
  if (conflicting.length > 0) {
    const count =
      conflicting.length === 1
        ? "1 of your commands hides a provider command or skill"
        : `${conflicting.length} of your commands hide provider commands or skills`;
    // Chips show coverage too, but screen readers hear only the headline.
    const coverage =
      checked < checks.length ? ` (${checked} of ${checks.length} providers checked)` : "";
    return {
      tone: "warning",
      indicator: WARNING_SIGN,
      text: `${count}: ${formatCommandNames(conflicting)}${coverage}.`,
    };
  }
  if (errored > 0) {
    const providers = errored === 1 ? "1 provider" : `${errored} providers`;
    return {
      tone: "warning",
      text: `No conflicts in checked providers; couldn't check ${providers}.`,
    };
  }
  if (skipped) return { tone: "muted", text: "No conflicts in checked providers." };
  if (stale) return { tone: "muted", text: "No conflicts." };
  return { tone: "success", indicator: "✓", text: "No conflicts." };
}

const PROJECT_CAVEAT = "Command lists vary by project, so other projects may differ.";

/**
 * Where successful inventories came from, plus the caveat that other projects may differ, whenever
 * any inventory was checked. Display names only, so equal names count once.
 */
function describeProjects(anyChecked: boolean, projects: readonly string[]): string | undefined {
  if (!anyChecked) return undefined;
  if (projects.length === 0) return PROJECT_CAVEAT;
  return `Checked in ${listProjects(projects)}. ${PROJECT_CAVEAT}`;
}

/** "a", "a and b", or "a, b, and c". */
function listProjects(projects: readonly string[]): string {
  if (projects.length === 1) return projects[0]!;
  if (projects.length === 2) return `${projects[0]} and ${projects[1]}`;
  return `${projects.slice(0, -1).join(", ")}, and ${projects.at(-1)}`;
}

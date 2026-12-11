import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import { assignmentKey, type CoreState, type QueryResult } from "../contracts/index.ts";
import { requestedAccess, resultStatus, steerTarget } from "../ui/projection.ts";
import { uiText } from "../ui/text.ts";
import { preview } from "./receipts.ts";
import type { RuntimeSource } from "../sources/runtime.ts";
import { matchingRuns, parseMention } from "./mentions.ts";

type MentionFleet = {
  current: RuntimeSource;
  workers: ReadonlyMap<RuntimeSource, ReadonlySet<string>>;
};

type Agents = Extract<QueryResult, { kind: "definitions" }>;

function agentDescription(
  { definition }: Agents["definitions"][number],
  launch?: Agents["launch"],
): string {
  const missing =
    launch &&
    ((definition.pinata.access === "write" && launch.grants.access !== "write") ||
      definition.tools.some((tool) => !launch.grants.tools.includes(tool)));
  const capability = requestedAccess(definition) + (missing ? " (not granted)" : "");
  return ["Agent", capability, preview(definition.handoffDescription, 90)].join(uiText(" · "));
}

function workerDescription(name: string, state: CoreState): string {
  const worker = state.workers[name];
  const ref = steerTarget(state, name) ?? {
    worker: name,
    run: state.run,
    assignment: state.latest[name],
  };
  const assignment = state.assignments[assignmentKey(ref)];
  if (!assignment || !worker) return "Worker";
  const execution = assignment.execution;
  const status =
    execution.phase === "ended" && execution.cleanup === "unconfirmed"
      ? "cleanup unconfirmed"
      : resultStatus(execution);
  const tools = worker.tools
    .filter((tool) => tool === "bash" || tool === "powershell")
    .map((tool) => (tool === "bash" ? "Bash" : "PowerShell"));
  const access = [worker.access + " access", ...tools].join(" + ");
  return [`Worker #${ref.assignment} ${status}`, access, preview(assignment.task, 70)].join(
    uiText(" · "),
  );
}

export function mentionAutocomplete(
  base: AutocompleteProvider,
  fleet: () => MentionFleet | undefined,
): AutocompleteProvider {
  const addresses = new WeakSet<AutocompleteItem>();
  let previous: { source: RuntimeSource; prefix: string; agents: Agents } | undefined;

  async function discoverAgents(source: RuntimeSource, prefix: string, signal: AbortSignal) {
    // Narrow the open menu without rereading every agent file for each character.
    if (
      previous?.source === source &&
      prefix !== previous.prefix &&
      prefix.startsWith(previous.prefix)
    ) {
      previous.prefix = prefix;
      return previous.agents;
    }
    previous = undefined;
    const reply = await source.request({ method: "query", input: { kind: "definitions" } }, signal);
    if (
      reply.status !== "ok" ||
      reply.response.method !== "query" ||
      reply.response.result.kind !== "definitions"
    )
      return;
    const agents = reply.response.result;
    if (!signal.aborted) previous = { source, prefix, agents };
    return agents;
  }

  return {
    triggerCharacters: base.triggerCharacters,
    async getSuggestions(lines, line, col, options) {
      const hostSuggestions = base.getSuggestions(lines, line, col, options);
      const firstLine = lines[0] ?? "";
      if (line !== 0 || /^\S/.test(firstLine.slice(col))) return hostSuggestions;
      const prefix = firstLine.slice(0, col);
      const match = /^@(?:([A-Za-z0-9._-]+):)?((?:[a-z][a-z0-9-]{0,31})?)$/.exec(prefix);
      if (!match || options.signal.aborted) return hostSuggestions;
      const visible = fleet();
      if (!visible) return hostSuggestions;
      const [, selector, partial] = match;
      const runs = matchingRuns([...visible.workers.keys()], selector);
      const target = selector ? runs[0] : visible.current;
      if (!target || (selector && runs.length !== 1)) return hostSuggestions;
      const [host, agents] = await Promise.all([
        hostSuggestions,
        discoverAgents(target, prefix, options.signal),
      ]);
      if (options.signal.aborted) return null;
      const workers = new Map<string, RuntimeSource[]>();
      for (const run of runs) {
        for (const name of visible.workers.get(run) ?? []) {
          if (name.startsWith(partial)) workers.set(name, [...(workers.get(name) ?? []), run]);
        }
      }
      const items: AutocompleteItem[] = [];
      function add(value: string, description: string) {
        const item = { value, label: value, description };
        items.push(item);
        addresses.add(item);
      }
      const states = new Map<RuntimeSource, CoreState>();
      for (const [name, owners] of workers) {
        for (const owner of owners) {
          const qualifier =
            selector ?? (owners.length > 1 && owner !== visible.current ? owner.run : undefined);
          const value = qualifier ? `@${qualifier}:${name}` : `@${name}`;
          if (!parseMention(value)) continue;
          const state = states.get(owner) ?? owner.snapshot().snapshot;
          states.set(owner, state);
          add(value, workerDescription(name, state));
        }
      }
      for (const agent of agents?.definitions ?? []) {
        const name = agent.definition.name;
        if (!workers.has(name) && name.startsWith(partial))
          add(
            selector ? `@${selector}:${name}` : `@${name}`,
            agentDescription(agent, agents?.launch),
          );
      }
      if (!items.length) return host;
      items.sort((a, b) => a.value.localeCompare(b.value));
      return { prefix: host?.prefix ?? prefix, items: [...items, ...(host?.items ?? [])] };
    },
    applyCompletion(lines, line, col, item, prefix) {
      if (!addresses.has(item)) {
        // Pi can offer a root file with exactly the same spelling as an agent.
        // Qualify that file so the input router still sees a path on submission.
        if (
          line === 0 &&
          lines[0].slice(0, col) === prefix &&
          item.value === "@" + item.label &&
          item.description === item.label &&
          parseMention(item.value)
        )
          return base.applyCompletion(
            lines,
            line,
            col,
            { ...item, value: "@./" + item.label },
            prefix,
          );
        return base.applyCompletion(lines, line, col, item, prefix);
      }
      const after = lines[line].slice(col);
      const rest = /^\s/.test(after) ? after : " " + after;
      return {
        lines: [item.value + rest, ...lines.slice(1)],
        cursorLine: line,
        cursorCol: item.value.length + 1,
      };
    },
    shouldTriggerFileCompletion: base.shouldTriggerFileCompletion?.bind(base),
  };
}

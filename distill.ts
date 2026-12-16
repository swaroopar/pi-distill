import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

type Pattern = { kind: string; step: number; detail: string; afterCompaction: boolean };

type SessionFacts = {
  file: string;
  id: string;
  project: string;
  name: string;
  isSubagent: boolean;
  start: string;
  end: string;
  durationMin: number;
  models: Record<string, number>;
  mainModel: string;
  userMessages: number;
  assistantTurns: number;
  toolCalls: number;
  toolsByName: Record<string, number>;
  toolErrors: number;
  stopReasons: Record<string, number>;
  endState: string;
  maxContextTokens: number;
  contextWindow: number | null;
  maxContextPct: number | null;
  compactions: { step: number; tokensBefore: number | null }[];
  loopPolice: Record<string, number>;
  patterns: Pattern[];
  parentSession: string;
  harness: Record<string, any> | null;
  harnessVersions: string[];
  harnessInherited: boolean;
  firstContextTokens: number;
  editCalls: number;
  editErrors: number;
  loopBlocks: number;
  blockResends: number;
  timeBudgetS: number;
  timeBudgetEvents: string[];
  handoverAfterLimit: boolean;
  handover: boolean;
  isContinuation: boolean;
  continuationSpawns: number;
};

const POST_COMPACTION_STEPS = 15;
const REPEAT_WINDOW = 20;
const REPEAT_MIN = 3;
const CONTEXT_PRESSURE_PCT = 0.8;

const LOOP_POLICE_RE = /⚠️\s*([A-Z][A-Z -]*[A-Z])/;
const MALFORMED_RE = /^Validation failed for tool|Tool "?[\w-]+"? not found|invalid row script|row appears before an operation|Invalid JSON|Failed to parse tool/i;
const LOOP_KINDS = new Set(["repeat_same_result", "repeat_same_error", "alternation"]);

function parseArgs(argv: string[]) {
  const opts = {
    sessions: path.join(os.homedir(), ".pi/agent/sessions"),
    models: path.join(os.homedir(), ".pi/agent/models.json"),
    out: path.join(process.cwd(), "out", new Date().toISOString().slice(0, 10)),
    since: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "");
    if (key in opts) (opts as Record<string, string>)[key] = argv[++i];
    else throw new Error(`unknown option ${argv[i]} (use --sessions, --models, --out, --since YYYY-MM-DD)`);
  }
  return opts;
}

function loadContextWindows(file: string): Map<string, number> {
  const windows = new Map<string, number>();
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const provider of Object.values<any>(config.providers ?? {})) {
      for (const model of provider.models ?? []) {
        if (model.id && model.contextWindow) windows.set(model.id, model.contextWindow);
      }
    }
  } catch {}
  return windows;
}

function listSessionFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSessionFiles(full));
    else if (entry.name.endsWith(".jsonl")) files.push(full);
  }
  return files.sort();
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("");
}

function hash(value: unknown): string {
  return crypto.createHash("sha1").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 12);
}

export function normalizeError(text: string): string {
  return (text.split("\n").find((line) => line.trim()) ?? "")
    .replace(/(~|\/)[^\s'"`:,)]+/g, "<path>")
    .replace(/\d+/g, "N")
    .slice(0, 100);
}

function inc(map: Record<string, number>, key: string, by = 1) {
  map[key] = (map[key] ?? 0) + by;
}

function stripProvider(model: string): string {
  return model.replace(/^[^/]+\//, "");
}

export function distillSession(file: string, lines: string[], windows: Map<string, number>): SessionFacts | null {
  const facts: SessionFacts = {
    file, id: "", project: "", name: "", isSubagent: false, start: "", end: "", durationMin: 0,
    models: {}, mainModel: "", userMessages: 0, assistantTurns: 0, toolCalls: 0, toolsByName: {},
    toolErrors: 0, stopReasons: {}, endState: "empty", maxContextTokens: 0, contextWindow: null,
    maxContextPct: null, compactions: [], loopPolice: {}, patterns: [],
    parentSession: "", harness: null, harnessVersions: [], harnessInherited: false,
    firstContextTokens: 0, editCalls: 0, editErrors: 0, loopBlocks: 0, blockResends: 0,
    timeBudgetS: 0, timeBudgetEvents: [], handoverAfterLimit: false,
    handover: false, isContinuation: false, continuationSpawns: 0,
  };
  let sawUser = false;
  let lastBlockedSig: string | null = null;
  const calls = new Map<string, { sig: string; name: string; step: number }>();
  const history: { sig: string; result: string; isError: boolean; step: number }[] = [];
  const reported = new Set<string>();
  let lastCompactionStep = -Infinity;
  let lastStop = "";

  const addPattern = (kind: string, step: number, detail: string) => {
    facts.patterns.push({ kind, step, detail, afterCompaction: step - lastCompactionStep <= POST_COMPACTION_STEPS });
  };

  for (const line of lines) {
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.timestamp && typeof entry.timestamp === "string") {
      if (!facts.start) facts.start = entry.timestamp;
      facts.end = entry.timestamp;
    }
    switch (entry.type) {
      case "session":
        facts.id = entry.id ?? "";
        facts.project = entry.cwd ?? "";
        facts.isSubagent ||= Boolean(entry.parentSession);
        facts.parentSession = entry.parentSession ?? "";
        break;
      case "session_info":
        facts.name = entry.name ?? facts.name;
        break;
      case "custom":
        if (String(entry.customType).startsWith("pi-subagent:thread")) facts.isSubagent = true;
        if (entry.customType === "time-budget" && entry.data?.event) {
          facts.timeBudgetS ||= entry.data.budgetS ?? 0;
          if (!facts.timeBudgetEvents.includes(entry.data.event)) facts.timeBudgetEvents.push(entry.data.event);
        }
        if (entry.customType === "harness-stamp" && entry.data?.version) {
          // Use the stamp active when the first assistant turn ran (a model switch at startup re-stamps).
          if (!facts.harness || facts.assistantTurns === 0) facts.harness = entry.data;
          if (!facts.harnessVersions.includes(entry.data.version)) facts.harnessVersions.push(entry.data.version);
        }
        break;
      case "compaction":
        facts.compactions.push({ step: facts.toolCalls, tokensBefore: entry.tokensBefore ?? null });
        lastCompactionStep = facts.toolCalls;
        break;
      case "custom_message":
        if (entry.customType === "loop-police") {
          const label = LOOP_POLICE_RE.exec(textOf(entry.content))?.[1] ?? "UNKNOWN";
          inc(facts.loopPolice, label);
          addPattern(`loop_police:${label}`, facts.toolCalls, "");
        }
        break;
      case "message": {
        const msg = entry.message ?? {};
        if (msg.role === "user") {
          facts.userMessages++;
          if (!sawUser) facts.isContinuation = /^\s*CONTINUE FROM HANDOVER:/.test(textOf(msg.content));
          sawUser = true;
        }
        if (msg.role === "assistant") {
          facts.assistantTurns++;
          if (msg.model) inc(facts.models, msg.model);
          if (msg.stopReason === "stop") {
            const reply = (Array.isArray(msg.content) ? msg.content : []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("").trim();
            facts.handover = reply.startsWith("HANDOVER:");
            if (facts.timeBudgetEvents.includes("limit")) facts.handoverAfterLimit = true;
          }
          if (msg.stopReason) {
            inc(facts.stopReasons, msg.stopReason);
            lastStop = msg.stopReason;
            if (msg.stopReason === "error") addPattern("provider_error", facts.toolCalls, normalizeError(msg.errorMessage ?? ""));
            if (msg.stopReason === "length") addPattern("length_stop", facts.toolCalls, "");
          }
          const usage = msg.usage ?? {};
          const context = (usage.input ?? 0) + (usage.cacheRead ?? 0);
          if (context > facts.maxContextTokens) facts.maxContextTokens = context;
          if (context && !facts.firstContextTokens) facts.firstContextTokens = context;
          for (const part of Array.isArray(msg.content) ? msg.content : []) {
            if (part?.type !== "toolCall") continue;
            facts.toolCalls++;
            inc(facts.toolsByName, part.name ?? "?");
            if (part.name === "agent_spawn" && /^\s*CONTINUE FROM HANDOVER:/.test(String(part.arguments?.task ?? ""))) facts.continuationSpawns++;
            calls.set(part.id, { sig: `${part.name}:${hash(part.arguments)}`, name: part.name, step: facts.toolCalls });
          }
        }
        if (msg.role === "toolResult") {
          const call = calls.get(msg.toolCallId);
          const text = textOf(msg.content);
          const step = call?.step ?? facts.toolCalls;
          const loopLabel = text.startsWith("⚠️") ? LOOP_POLICE_RE.exec(text)?.[1] : undefined;
          if (lastBlockedSig !== null && call) {
            if (call.sig === lastBlockedSig) facts.blockResends++;
            lastBlockedSig = null;
          }
          if (loopLabel === "TOOL CALL LOOP" || loopLabel === "TOOL LOOP") {
            facts.loopBlocks++;
            lastBlockedSig = call?.sig ?? null;
          }
          if (msg.toolName === "edit" && !loopLabel) {
            facts.editCalls++;
            if (msg.isError) facts.editErrors++;
          }
          if (loopLabel) {
            inc(facts.loopPolice, loopLabel);
            addPattern(`loop_police:${loopLabel}`, step, msg.toolName ?? "");
            break;
          }
          if (msg.isError) {
            facts.toolErrors++;
            const norm = normalizeError(text);
            addPattern("tool_error", step, `${msg.toolName}: ${norm}`);
            if (MALFORMED_RE.test(text)) addPattern("malformed_tool_call", step, `${msg.toolName}: ${norm}`);
          }
          if (!call) break;
          history.push({ sig: call.sig, result: hash(text), isError: Boolean(msg.isError), step });
          detectRepeats(history, reported, addPattern, call.name);
        }
        break;
      }
    }
  }

  if (!facts.id) return null;
  facts.endState = lastStop === "stop" ? "finished" : lastStop === "toolUse" ? "cut_off" : lastStop || "empty";
  facts.durationMin = facts.start ? Math.round((Date.parse(facts.end) - Date.parse(facts.start)) / 600) / 100 : 0;
  facts.mainModel = Object.entries(facts.models).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const window = windows.get(facts.mainModel) ?? windows.get(stripProvider(facts.mainModel));
  if (window) {
    facts.contextWindow = window;
    facts.maxContextPct = Math.round((facts.maxContextTokens / window) * 100) / 100;
    if (facts.maxContextPct >= CONTEXT_PRESSURE_PCT) addPattern("context_pressure", facts.toolCalls, `${Math.round(facts.maxContextPct * 100)}%`);
  }
  if (facts.patterns.some((p) => p.afterCompaction && (LOOP_KINDS.has(p.kind) || p.kind.startsWith("loop_police:")))) {
    addPattern("loop_after_compaction", facts.patterns.find((p) => p.afterCompaction)!.step, "");
  }
  return facts;
}

function detectRepeats(
  history: { sig: string; result: string; isError: boolean; step: number }[],
  reported: Set<string>,
  addPattern: (kind: string, step: number, detail: string) => void,
  name: string,
) {
  const last = history[history.length - 1];
  const window = history.slice(-REPEAT_WINDOW);
  const same = window.filter((h) => h.sig === last.sig && h.result === last.result);
  const key = `${last.sig}|${last.result}`;
  if (last.isError && same.length >= 2 && !reported.has(`err|${key}`)) {
    reported.add(`err|${key}`);
    addPattern("repeat_same_error", last.step, name);
  } else if (!last.isError && same.length >= REPEAT_MIN && !reported.has(`ok|${key}`)) {
    reported.add(`ok|${key}`);
    addPattern("repeat_same_result", last.step, name);
  }
  const tail = history.slice(-6).map((h) => h.sig);
  if (tail.length === 6 && tail[0] !== tail[1] && tail.every((s, i) => s === tail[i % 2])) {
    const altKey = `alt|${[tail[0], tail[1]].sort().join("|")}`;
    if (!reported.has(altKey)) {
      reported.add(altKey);
      addPattern("alternation", last.step, name);
    }
  }
}

function pct(n: number, d: number): string {
  return d ? `${Math.round((n / d) * 100)}%` : "-";
}

function table(headers: string[], rows: (string | number)[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `|${headers.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, "\\|")).join(" | ")} |`),
  ].join("\n");
}

export function buildReport(sessions: SessionFacts[], sessionsDir: string): string {
  const total = sessions.length;
  const byPattern = new Map<string, { sessions: Set<SessionFacts>; events: number; afterCompaction: number }>();
  for (const s of sessions) {
    for (const p of s.patterns) {
      const kind = p.kind.startsWith("loop_police:") ? p.kind : p.kind;
      const row = byPattern.get(kind) ?? { sessions: new Set(), events: 0, afterCompaction: 0 };
      row.sessions.add(s);
      row.events++;
      if (p.afterCompaction) row.afterCompaction++;
      byPattern.set(kind, row);
    }
  }
  const patternRows = [...byPattern.entries()]
    .sort((a, b) => b[1].sessions.size - a[1].sessions.size)
    .map(([kind, r]) => [kind, r.sessions.size, pct(r.sessions.size, total), r.events, pct(r.afterCompaction, r.events)]);

  const byModel = new Map<string, SessionFacts[]>();
  for (const s of sessions) byModel.set(s.mainModel || "?", [...(byModel.get(s.mainModel || "?") ?? []), s]);
  const isLoopy = (s: SessionFacts) => s.patterns.some((p) => LOOP_KINDS.has(p.kind) || p.kind.startsWith("loop_police:"));
  const modelRows = [...byModel.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([model, list]) => {
      const calls = list.reduce((n, s) => n + s.toolCalls, 0);
      const errors = list.reduce((n, s) => n + s.toolErrors, 0);
      const ends: Record<string, number> = {};
      for (const s of list) inc(ends, s.endState);
      return [model, list.length, Math.round(calls / list.length), pct(errors, calls), pct(list.filter(isLoopy).length, list.length),
        Object.entries(ends).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ")];
    });

  const withCompaction = sessions.filter((s) => s.compactions.length > 0);
  const loopyWith = withCompaction.filter(isLoopy).length;
  const without = sessions.filter((s) => s.compactions.length === 0);
  const loopyWithout = without.filter(isLoopy).length;

  const errorCounts = new Map<string, { count: number; sessions: Set<string> }>();
  for (const s of sessions) for (const p of s.patterns) {
    if (p.kind !== "tool_error") continue;
    const row = errorCounts.get(p.detail) ?? { count: 0, sessions: new Set() };
    row.count++;
    row.sessions.add(s.file);
    errorCounts.set(p.detail, row);
  }
  const errorRows = [...errorCounts.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 20)
    .map(([detail, r]) => [r.count, r.sessions.size, `\`${detail}\``]);

  const examples: string[] = [];
  for (const [kind, r] of [...byPattern.entries()].sort((a, b) => b[1].sessions.size - a[1].sessions.size)) {
    if (kind === "tool_error") continue;
    examples.push(`### ${kind}\n`);
    const top = [...r.sessions].sort((a, b) => countKind(b, kind) - countKind(a, kind)).slice(0, 5);
    for (const s of top) {
      const steps = s.patterns.filter((p) => p.kind === kind).map((p) => p.step).slice(0, 8).join(", ");
      examples.push(`- \`${path.relative(sessionsDir, s.file)}\` — ${s.mainModel}, ${countKind(s, kind)}× at steps ${steps}, end: ${s.endState}`);
    }
    examples.push("");
  }

  const versionRows = harnessRows(sessions, isLoopy);
  const dates = sessions.map((s) => s.start).filter(Boolean).sort();
  return [
    `# pi-distill report`,
    ``,
    `- Generated: ${new Date().toISOString()}`,
    `- Sessions: ${total} (${sessions.filter((s) => s.isSubagent).length} subagent), ${dates[0]?.slice(0, 10)} → ${dates.at(-1)?.slice(0, 10)}`,
    `- Source: \`${sessionsDir}\``,
    ``,
    `## By harness version`,
    ``,
    `Sessions grouped by the \`harness-stamp\` entry (pi-setup extension). Subagent sessions inherit their parent's stamp. "changed" lists components that differ from the previous version.`,
    ``,
    table(["version", "first seen", "sessions", "start ctx p50", "loops /100 turns", "edit errors", "re-send after block", "malformed sessions", "changed"], versionRows),
    ``,
    `## Subagent runtime`,
    ``,
    `All subagent sessions by wall-clock duration. The time budget columns count only sessions with \`time-budget\` entries (pi-setup extension).`,
    ``,
    table(["duration", "sessions", "with loops", "loops /100 turns", "budgeted", "warned", "hit limit", "handover after limit", "aborted"], subagentRows(sessions, isLoopy)),
    ``,
    `## Handovers`,
    ``,
    table(["finished in buffer", "subagents with HANDOVER", "continuation spawns", "continuations", "continuations that handed over again", "stopped without handover"], [handoverRow(sessions)]),
    ``,
    `## Failure patterns`,
    ``,
    `"After compaction" = share of events within ${POST_COMPACTION_STEPS} tool calls after a compaction.`,
    ``,
    table(["pattern", "sessions", "% sessions", "events", "after compaction"], patternRows),
    ``,
    `## By model`,
    ``,
    table(["model", "sessions", "avg tool calls", "tool error rate", "sessions with loops", "end states"], modelRows),
    ``,
    `## Loops vs compaction`,
    ``,
    table(["sessions", "count", "with loops"], [
      ["with compaction", withCompaction.length, pct(loopyWith, withCompaction.length)],
      ["without compaction", without.length, pct(loopyWithout, without.length)],
    ]),
    ``,
    `## Top tool errors`,
    ``,
    table(["count", "sessions", "error (normalized)"], errorRows),
    ``,
    `## Examples`,
    ``,
    ...examples,
  ].join("\n");
}

function median(values: number[]): number {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

function harnessRows(sessions: SessionFacts[], isLoopy: (s: SessionFacts) => boolean): (string | number)[][] {
  const groups = new Map<string, SessionFacts[]>();
  for (const s of sessions) {
    const key = s.harness?.version ?? "unstamped";
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  const ordered = [...groups.entries()].sort((a, b) => {
    const first = (list: SessionFacts[]) => list.map((s) => s.start).sort()[0] ?? "";
    return a[0] === "unstamped" ? -1 : b[0] === "unstamped" ? 1 : first(a[1]).localeCompare(first(b[1]));
  });
  let previous: Record<string, string> | null = null;
  return ordered.map(([version, list]) => {
    const sum = (f: (s: SessionFacts) => number) => list.reduce((n, s) => n + f(s), 0);
    const loopEvents = sum((s) => s.patterns.filter((p) => p.kind.startsWith("loop_police:") || LOOP_KINDS.has(p.kind)).length);
    const components: Record<string, string> | null = list[0].harness?.components ?? null;
    const changed = components && previous
      ? Object.keys(components).filter((k) => components[k] !== previous![k]).join(", ") || "-"
      : "-";
    if (components) previous = components;
    return [
      version,
      list.map((s) => s.start).sort()[0]?.slice(0, 16).replace("T", " ") ?? "",
      list.length,
      median(list.filter((s) => !s.isSubagent).map((s) => s.firstContextTokens)),
      (100 * loopEvents / Math.max(1, sum((s) => s.assistantTurns))).toFixed(1),
      `${pct(sum((s) => s.editErrors), sum((s) => s.editCalls))} of ${sum((s) => s.editCalls)}`,
      `${pct(sum((s) => s.blockResends), sum((s) => s.loopBlocks))} of ${sum((s) => s.loopBlocks)}`,
      pct(list.filter((s) => s.patterns.some((p) => p.kind === "malformed_tool_call")).length, list.length),
      changed,
    ];
  });
}

function subagentRows(sessions: SessionFacts[], isLoopy: (s: SessionFacts) => boolean): (string | number)[][] {
  const subagents = sessions.filter((s) => s.isSubagent && s.assistantTurns > 0);
  const buckets: [string, number, number][] = [["< 10 min", 0, 10], ["10–30 min", 10, 30], ["30–60 min", 30, 60], ["> 60 min", 60, Infinity]];
  return buckets.map(([label, lo, hi]) => {
    const list = subagents.filter((s) => s.durationMin >= lo && s.durationMin < hi);
    const turns = list.reduce((n, s) => n + s.assistantTurns, 0);
    const events = list.reduce((n, s) => n + s.patterns.filter((p) => p.kind.startsWith("loop_police:") || LOOP_KINDS.has(p.kind)).length, 0);
    const budgeted = list.filter((s) => s.timeBudgetS > 0);
    const had = (event: string) => budgeted.filter((s) => s.timeBudgetEvents.includes(event)).length;
    const limited = budgeted.filter((s) => s.timeBudgetEvents.includes("limit"));
    return [
      label,
      list.length,
      pct(list.filter(isLoopy).length, list.length),
      (100 * events / Math.max(1, turns)).toFixed(1),
      budgeted.length,
      pct(had("warn"), budgeted.length),
      pct(limited.length, budgeted.length),
      pct(limited.filter((s) => s.handoverAfterLimit).length, limited.length),
      pct(had("abort"), budgeted.length),
    ];
  });
}

function handoverRow(sessions: SessionFacts[]): (string | number)[] {
  const continuations = sessions.filter((s) => s.isContinuation);
  return [
    sessions.filter((s) => s.timeBudgetEvents.includes("buffer") && !s.timeBudgetEvents.includes("limit") && !s.handover && s.endState === "finished").length,
    sessions.filter((s) => s.isSubagent && s.handover).length,
    sessions.reduce((n, s) => n + s.continuationSpawns, 0),
    continuations.length,
    continuations.filter((s) => s.handover).length,
    sessions.filter((s) => s.timeBudgetEvents.includes("abort") && !s.handover).length,
  ];
}

function inheritHarness(sessions: SessionFacts[]) {
  const byFile = new Map(sessions.map((s) => [s.file, s]));
  for (const s of sessions) {
    let parent = s.harness ? undefined : byFile.get(s.parentSession);
    for (let depth = 0; parent && !parent.harness && depth < 5; depth++) parent = byFile.get(parent.parentSession);
    if (parent?.harness) {
      s.harness = parent.harness;
      s.harnessInherited = true;
    }
  }
}

function countKind(s: SessionFacts, kind: string): number {
  return s.patterns.filter((p) => p.kind === kind).length;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const windows = loadContextWindows(opts.models);
  const sessions: SessionFacts[] = [];
  for (const file of listSessionFiles(opts.sessions)) {
    const facts = distillSession(file, fs.readFileSync(file, "utf8").split("\n"), windows);
    if (facts && (!opts.since || facts.start >= opts.since)) sessions.push(facts);
  }
  inheritHarness(sessions);
  fs.mkdirSync(opts.out, { recursive: true });
  fs.writeFileSync(path.join(opts.out, "sessions.jsonl"), sessions.map((s) => JSON.stringify(s)).join("\n") + "\n");
  fs.writeFileSync(path.join(opts.out, "report.md"), buildReport(sessions, opts.sessions));
  console.log(`${sessions.length} sessions → ${path.join(opts.out, "report.md")}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();

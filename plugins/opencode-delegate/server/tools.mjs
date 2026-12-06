// Описания MCP-инструментов и их исполнение (без протокола: его ведёт index.mjs).
import fs from "node:fs";
import { delegate, formatResult, readRunLog } from "./delegate.mjs";
import { resolveModel, isFree, FREE_NO_TRAINING, PolicyError, efforts } from "./policy.mjs";

export const TOOLS = [
  {
    name: "delegate_task",
    description:
      "Hand a self-contained task to an OpenCode executor (DeepSeek V4.1 Flash 1017 from the OpenCode Go subscription, or the free model of the same revision) instead of a Claude subagent. " +
      "The executor does not see this chat: put goal, exact file paths, contracts, constraints and the build/test commands into `task`. " +
      "Modes: build (writes code, runs tests, leaves changes uncommitted), explore (read-only investigation), verify (independent read-only review of the current uncommitted changes). " +
      "Effort: default is high (low for explore). Use effort=max for hard bugs, races, protocol work, or after a high attempt failed. " +
      "For code where a mistake is costly (security, crypto, keys, VPN routing/leaks, user data, money, irreversible migrations) pass criticality=critical: it builds at max and then runs an independent high-effort review in a fresh session. " +
      "Long runs move to the background automatically. Always pass `cwd`. Review `git diff` yourself afterwards: the reports are claims.",
    inputSchema: {
      type: "object",
      required: ["task"],
      properties: {
        task: { type: "string", description: "Self-contained task description in English." },
        cwd: { type: "string", description: "Absolute path of the project root. Defaults to the server's project directory." },
        mode: { type: "string", enum: ["build", "explore", "verify"], description: "Default build." },
        effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], description: "Override the reasoning effort. Unsupported values are mapped to the nearest supported one." },
        criticality: { type: "string", enum: ["normal", "critical"], description: "critical = build at max effort + automatic independent review at high effort." },
        verify: { type: "boolean", description: "Run the independent review after a normal build too." },
        model: { type: "string", description: "Optional override: a canonical id (deepseek/deepseek-v4.1-flash-1017), opencode-go/<id> or a free opencode/<id>. Any other provider is refused." },
        session_id: { type: "string", description: "Continue an earlier executor session (send follow-up instructions with the warm cache)." },
        files: { type: "array", items: { type: "string" }, description: "Paths the executor should read first." },
        worktree: { type: "string", description: "Run in a separate git worktree with this name (cannot be combined with verification)." },
        title: { type: "string", description: "Short session title." },
      },
    },
  },
  {
    name: "list_models",
    description: "Show which model the plugin will use right now (pinned revision → Go or free), the effort defaults, the allowed alternatives (Go without training, free without training) and any new Go models.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_run_log",
    description: "Tail of the full event log of an earlier delegate_task run (tool calls, messages, token usage). Use it when a report looks wrong or incomplete.",
    inputSchema: {
      type: "object",
      required: ["run_id"],
      properties: { run_id: { type: "string" }, tail: { type: "number", description: "Number of last events, default 40, max 400." } },
    },
  },
];

function resolveCwd(args, ctx) {
  const dir = args.cwd || ctx.cwd;
  let st;
  try {
    st = fs.statSync(dir);
  } catch {
    throw new PolicyError(`cwd «${dir}» не существует.`, "bad_input");
  }
  if (!st.isDirectory()) throw new PolicyError(`cwd «${dir}» не каталог.`, "bad_input");
  return dir;
}

async function listModels(ctx) {
  const { cfg, env, catalog } = ctx;
  const cat = await catalog.load();
  const lines = [];
  lines.push(`Pinned model (setting "model"): ${cfg.model}`);
  try {
    const r = resolveModel({ model: cfg.model, installed: cat.installed, go: cat.go, zen: cat.zen, cfg, env, forceNoGo: env.OCD_FORCE_NO_GO === "1" });
    lines.push(`Resolves to: ${r.primary.ref} (${r.primary.source === "go" ? "Go subscription" : "free"}), revision ${r.primary.canonical_id}`);
    lines.push(`Efforts supported: ${r.primary.efforts ? r.primary.efforts.join(", ") : "none (model has no effort variants)"}`);
    lines.push(`On Go limit falls back to: ${r.fallback ? r.fallback.ref : cfg.fallback_to_free ? "nothing (no free twin of this revision)" : "disabled (fallback_to_free=false)"}`);
    for (const n of r.notes) lines.push(`Note: ${n}`);
    const goEntry = cat.go.find((m) => m.canonical_id === r.canonical);
    const fresh = catalog.takeNewModels(cat.go, { currentFamily: goEntry?.family, allowTraining: cfg.allow_training_models });
    if (fresh.length) lines.push(`New in Go since last check: ${fresh.slice(0, 8).map((m) => `${m.canonical_id ?? m.id}${m.sameFamily ? " (same family)" : ""}`).join(", ")}`);
  } catch (e) {
    if (!(e instanceof PolicyError)) throw e;
    lines.push(`PROBLEM: ${e.message}`);
  }
  lines.push(`Defaults: build ${cfg.build_effort} | explore ${cfg.explore_effort} | verify ${cfg.verify_effort} | critical build ${cfg.critical_build_effort} | verify_model ${cfg.verify_model || "(same model)"} | max ${cfg.max_minutes} min | parallel ${cfg.max_parallel}`);
  lines.push(`Training models allowed: ${cfg.allow_training_models ? "YES" : "no"}`);

  const known = cat.installed;
  const goOk = cat.go.filter((m) => (m.type === undefined || m.type === "chat") && (cfg.allow_training_models || m.go?.training !== true) && (!known || known.has(`opencode-go/${m.id}`)));
  lines.push("", "Allowed via Go subscription:");
  for (const m of goOk) lines.push(`  opencode-go/${m.id}  ${m.canonical_id ?? "-"}  efforts: ${efforts(m)?.join("/") ?? "-"}`);
  if (!goOk.length) lines.push("  (none: Go is not connected?)");
  const freeOk = cat.zen.filter((m) => isFree(m) && (cfg.allow_training_models || FREE_NO_TRAINING.includes(m.id)) && (!known || known.has(`opencode/${m.id}`)));
  lines.push("", "Allowed free (no training on requests):");
  for (const m of freeOk) lines.push(`  opencode/${m.id}  ${m.canonical_id ?? "-"}  efforts: ${efforts(m)?.join("/") ?? "-"}`);
  lines.push("", "Never used: any other provider (dslab/*, anthropic/*, ...) and paid Zen models.");
  if (cat.warnings.length) lines.push("", ...cat.warnings.map((w) => `Warning: ${w}`));
  return lines.join("\n");
}

/** @returns {Promise<{text: string, isError: boolean}>} */
export async function callTool(name, args, ctx, hooks = {}) {
  try {
    if (name === "delegate_task") {
      const cwd = resolveCwd(args || {}, ctx);
      const result = await delegate(args || {}, { ...ctx, cwd, onProgress: hooks.onProgress, signal: hooks.signal });
      return { text: formatResult(result), isError: false };
    }
    if (name === "list_models") return { text: await listModels(ctx), isError: false };
    if (name === "get_run_log") return { text: readRunLog({ dataDir: ctx.dataDir, runId: args?.run_id, tail: args?.tail ?? 40 }), isError: false };
    return { text: `Неизвестный инструмент: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof PolicyError) return { text: `REFUSED (${e.code}): ${e.message}`, isError: true };
    return { text: `Внутренняя ошибка плагина: ${e?.stack || e}`, isError: true };
  }
}

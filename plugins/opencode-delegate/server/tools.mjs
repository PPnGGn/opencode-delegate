// Описания MCP-инструментов и их исполнение (без протокола: его ведёт index.mjs).
import fs from "node:fs";
import { delegate, formatResult, readRunLog } from "./delegate.mjs";
import { resolveModel, isFree, FREE_NO_TRAINING, PolicyError, efforts } from "./policy.mjs";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

// Claude Code запускает параллельно только инструменты с readOnlyHint: true.
// Поэтому чтение и проверка вынесены в отдельный инструмент, а сборка умеет работать в фоне (background).
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const commonProps = {
  task: { type: "string", description: "Self-contained task description in English." },
  cwd: { type: "string", description: "Absolute path of the project root. Defaults to the server's project directory." },
  effort: { type: "string", enum: EFFORTS, description: "Override the reasoning effort. Unsupported values are mapped to the nearest supported one." },
  model: { type: "string", description: "Optional override: a canonical id (deepseek/deepseek-v4.1-flash-1017), opencode-go/<id> or a free opencode/<id>. Any other provider is refused." },
  session_id: { type: "string", description: "Continue an earlier executor session (send follow-up instructions with the warm cache)." },
  files: { type: "array", items: { type: "string" }, description: "Paths the executor should read first." },
  title: { type: "string", description: "Short session title." },
  background: { type: "boolean", description: "Return immediately with a job_id; fetch the report later with get_result. Several background jobs run concurrently (up to the max_parallel setting)." },
};

export const TOOLS = [
  {
    name: "delegate_task",
    description:
      "Hand a self-contained coding task to an OpenCode executor (DeepSeek V4.1 Flash 1017 from the OpenCode Go subscription, or the free model of the same revision) instead of a Claude subagent. " +
      "The executor does not see this chat: put goal, exact file paths, contracts, constraints and the build/test commands into `task`. " +
      "mode=build (default) writes code, runs tests and leaves changes uncommitted. " +
      "Effort: default is high. Use effort=max for hard bugs, races, protocol work, or after a high attempt failed. " +
      "For code where a mistake is costly (security, crypto, keys, VPN routing/leaks, user data, money, irreversible migrations) pass criticality=critical: it builds at max and then runs an independent high-effort review in a fresh session. " +
      "Calls to this tool run one after another. To run several builds at once pass background=true on each (they return a job_id immediately), then collect reports with get_result; give parallel builds disjoint files. " +
      "For read-only investigation or review use delegate_readonly instead: its calls run in parallel. Always pass `cwd`. Review `git diff` yourself afterwards: the reports are claims.",
    annotations: { title: "Delegate a coding task to OpenCode", ...WRITES },
    inputSchema: {
      type: "object",
      required: ["task"],
      properties: {
        ...commonProps,
        mode: { type: "string", enum: ["build", "explore", "verify"], description: "Default build. Prefer delegate_readonly for explore and verify." },
        criticality: { type: "string", enum: ["normal", "critical"], description: "critical = build at max effort + automatic independent review at high effort." },
        verify: { type: "boolean", description: "Run the independent review after a normal build too." },
        worktree: { type: "string", description: "Run in a separate git worktree with this name (cannot be combined with verification)." },
      },
    },
  },
  {
    name: "delegate_readonly",
    description:
      "Hand a READ-ONLY task to an OpenCode executor (DeepSeek V4.1 Flash 1017): mode=explore investigates the code and answers with file:line references; mode=verify gives an independent review of the current uncommitted changes (VERDICT: pass|fail). " +
      "The executor cannot edit files. Several calls in one message run in parallel, so use this to survey many areas at once. " +
      "The executor does not see this chat: put the question, where to look and the expected report shape into `task`. Always pass `cwd`. The full report is returned.",
    annotations: { title: "Delegate a read-only task to OpenCode", ...READ_ONLY },
    inputSchema: {
      type: "object",
      required: ["task"],
      properties: {
        ...commonProps,
        mode: { type: "string", enum: ["explore", "verify"], description: "Default explore." },
      },
    },
  },
  {
    name: "get_result",
    description:
      "Collect the report of a background job started with background=true. Waits up to wait_seconds (default 60, max 100) and returns either the full report or the job's current status. Without job_id lists all jobs. Calls to this tool run in parallel.",
    annotations: { title: "Get a background job result", ...READ_ONLY },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        wait_seconds: { type: "number", description: "How long to wait for completion, default 60, max 100." },
      },
    },
  },
  {
    name: "list_models",
    description: "Show which model the plugin will use right now (pinned revision → Go or free), the effort defaults, the allowed alternatives (Go without training, free without training) and any new Go models.",
    annotations: { title: "List allowed models", ...READ_ONLY },
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_run_log",
    description: "Tail of the full event log of an earlier run (tool calls, messages, token usage). Use it when a report looks wrong or incomplete.",
    annotations: { title: "Read an executor run log", ...READ_ONLY },
    inputSchema: {
      type: "object",
      required: ["run_id"],
      properties: { run_id: { type: "string" }, tail: { type: "number", description: "Number of last events, default 40, max 400." } },
    },
  },
];

// ---------- фоновые задачи ----------

export function createJobs() {
  const map = new Map();
  let counter = 0;
  return {
    start(title, fn) {
      const id = `job-${Date.now().toString(36)}-${++counter}`;
      const ac = new AbortController();
      const job = { id, title, startedAt: Date.now(), finishedAt: null, status: "running", lastProgress: null, result: null, ac };
      job.promise = fn({ signal: ac.signal, onProgress: (m) => (job.lastProgress = m) }).then(
        (r) => ((job.status = "done"), (job.result = r), (job.finishedAt = Date.now())),
        (e) => ((job.status = "failed"), (job.result = { text: `Внутренняя ошибка задачи: ${e?.stack || e}`, isError: true }), (job.finishedAt = Date.now())),
      );
      map.set(id, job);
      if (map.size > 60) for (const [k, j] of map) if (j.status !== "running" && map.size > 40) map.delete(k);
      return job;
    },
    get: (id) => map.get(id),
    list: () => [...map.values()],
    abortAll() {
      for (const j of map.values()) if (j.status === "running") j.ac.abort();
    },
    settled: () => Promise.allSettled([...map.values()].filter((j) => j.status === "running").map((j) => j.promise)),
  };
}

// ---------- исполнение ----------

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

async function runDelegate(args, ctx, hooks) {
  try {
    const cwd = resolveCwd(args, ctx);
    const result = await delegate(args, { ...ctx, cwd, onProgress: hooks.onProgress, signal: hooks.signal });
    return { text: formatResult(result), isError: false };
  } catch (e) {
    if (e instanceof PolicyError) return { text: `REFUSED (${e.code}): ${e.message}`, isError: true };
    return { text: `Внутренняя ошибка плагина: ${e?.stack || e}`, isError: true };
  }
}

function startBackground(args, ctx) {
  // Быстрая проверка до запуска: неверные аргументы должны ошибиться сразу, а не в фоне.
  resolveCwd(args, ctx);
  const title = String(args.title || args.task).split("\n")[0].slice(0, 80);
  const job = ctx.jobs.start(title, (hooks) => runDelegate(args, ctx, hooks));
  return {
    text: `STARTED job_id=${job.id} | mode: ${args.mode ?? "build"} | ${title}\nRuns concurrently with other background jobs (limit: max_parallel, the rest wait in a queue). Collect the report with get_result(job_id="${job.id}").`,
    isError: false,
  };
}

async function getResult(args, ctx, hooks) {
  const jobs = ctx.jobs;
  if (!args.job_id) {
    const all = jobs.list();
    if (!all.length) return { text: "No background jobs in this session.", isError: false };
    return {
      text: all.map((j) => `${j.id} | ${j.status}${j.status === "running" ? ` ${Math.round((Date.now() - j.startedAt) / 1000)}s` : ""} | ${j.title}`).join("\n"),
      isError: false,
    };
  }
  const job = jobs.get(args.job_id);
  if (!job) return { text: `REFUSED (unknown_job): job «${args.job_id}» не найден (сервер мог перезапуститься).`, isError: true };
  if (job.status === "running") {
    const wait = Math.min(Math.max(Number(args.wait_seconds ?? 60), 0), 100) * 1000;
    let timer;
    await Promise.race([job.promise, new Promise((r) => (timer = setTimeout(r, wait))), new Promise((r) => hooks.signal?.addEventListener?.("abort", r, { once: true }))]);
    clearTimeout(timer);
  }
  if (job.status === "running") {
    return {
      text: `RUNNING job_id=${job.id} | ${Math.round((Date.now() - job.startedAt) / 1000)}s | ${job.title}\nLast activity: ${job.lastProgress ?? "starting"}\nCall get_result again to keep waiting.`,
      isError: false,
    };
  }
  return { text: `JOB ${job.id} (${job.title}) finished in ${Math.round((job.finishedAt - job.startedAt) / 1000)}s\n${job.result.text}`, isError: job.result.isError };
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
  args = args || {};
  try {
    if (name === "delegate_task") {
      if (args.background) return startBackground(args, ctx);
      return await runDelegate(args, ctx, hooks);
    }
    if (name === "delegate_readonly") {
      const mode = args.mode ?? "explore";
      if (!["explore", "verify"].includes(mode)) throw new PolicyError(`delegate_readonly: mode должен быть explore или verify, получено «${mode}». Для сборки используйте delegate_task.`, "bad_input");
      const safe = { ...args, mode, criticality: undefined, verify: undefined, worktree: undefined };
      if (safe.background) return startBackground(safe, ctx);
      return await runDelegate(safe, ctx, hooks);
    }
    if (name === "get_result") return await getResult(args, ctx, hooks);
    if (name === "list_models") return { text: await listModels(ctx), isError: false };
    if (name === "get_run_log") return { text: readRunLog({ dataDir: ctx.dataDir, runId: args.run_id, tail: args.tail ?? 40 }), isError: false };
    return { text: `Неизвестный инструмент: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof PolicyError) return { text: `REFUSED (${e.code}): ${e.message}`, isError: true };
    return { text: `Внутренняя ошибка плагина: ${e?.stack || e}`, isError: true };
  }
}

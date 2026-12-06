#!/usr/bin/env node
// MCP stdio-сервер opencode-delegate: JSON-RPC, одна строка = одно сообщение. Без зависимостей.
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { loadConfig, dataDir as resolveDataDir, opencodeAgentsDir } from "./config.mjs";
import { createCatalog } from "./catalog.mjs";
import { createLimiter } from "./delegate.mjs";
import { installAgents } from "./agents.mjs";
import { TOOLS, callTool, createJobs } from "./tools.mjs";

const SERVER_INFO = { name: "opencode-delegate", version: "0.1.0" };
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const here = path.dirname(fileURLToPath(import.meta.url));

const env = process.env;
const cfg = loadConfig(env);
const dataDir = resolveDataDir(env);
const catalog = createCatalog({ env, dataDir });
const ctx = {
  cfg,
  env,
  dataDir,
  cwd: env.OCD_PROJECT_DIR || env.CLAUDE_PROJECT_DIR || process.cwd(),
  catalog,
  limiter: createLimiter(cfg.max_parallel),
  jobs: createJobs(),
  progressEveryMs: Number(env.OCD_PROGRESS_MS) > 0 ? Number(env.OCD_PROGRESS_MS) : undefined, // для тестов
};

const log = (m) => process.stderr.write(`[opencode-delegate] ${m}\n`);

// Агенты OpenCode (права исполнителя) кладём при старте; сбой не фатален.
try {
  const r = installAgents({ srcDir: path.join(here, "..", "opencode-agents"), destDir: opencodeAgentsDir(env) });
  if (r.installed.length) log(`агенты установлены/обновлены: ${r.installed.join(", ")}`);
  if (r.skipped.length) log(`ВНИМАНИЕ: ${r.skipped.join(", ")} уже существуют как ваши файлы (без маркера плагина), не перезаписаны`);
  for (const e of r.errors) log(`ошибка установки агентов: ${e}`);
} catch (e) {
  log(`установка агентов не удалась: ${e.message}`);
}

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const inflight = new Map();

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;

  if (method === "initialize") {
    const asked = params?.protocolVersion;
    return send({
      id,
      result: {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Executor for bounded work on OpenCode (DeepSeek V4.1 Flash 1017 via the Go subscription or its free twin); it does not use your Claude quota. " +
          "DEFAULT ROUTE: do not survey code yourself with Bash/Read/Grep when the question spans several areas, platforms, modules or repositories (\"how is X built\", \"what is this project\", \"where is Y used\", \"review this diff\") " +
          "or when the task is a bounded build with a clear definition of done. Call delegate_readonly for investigation and review (send all such calls in ONE message: they run in parallel), " +
          "delegate_task for implementation (background:true + get_result for several builds at once). Pass cwd and write the brief in English. " +
          "Do the work yourself only for a single small lookup, for design decisions, or when the user's request needs this conversation's context. " +
          "See the delegate skill for effort and criticality.",
      },
    });
  }
  if (method === "notifications/initialized") return;
  if (method === "notifications/cancelled") {
    inflight.get(params?.requestId)?.abort();
    return;
  }
  if (method === "ping") return send({ id, result: {} });
  if (method === "tools/list") return send({ id, result: { tools: TOOLS } });

  if (method === "tools/call") {
    const ac = new AbortController();
    inflight.set(id, ac);
    const token = params?._meta?.progressToken;
    let n = 0;
    const onProgress = (message) => {
      if (token === undefined) return;
      n += 1;
      send({ method: "notifications/progress", params: { progressToken: token, progress: n, message } });
    };
    try {
      const r = await callTool(params?.name, params?.arguments || {}, ctx, { onProgress, signal: ac.signal });
      send({ id, result: { content: [{ type: "text", text: r.text }], isError: r.isError } });
    } finally {
      inflight.delete(id);
    }
    return;
  }

  if (isRequest) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const rl = readline.createInterface({ input: process.stdin });
const pending = new Set();
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  const p = handle(msg)
    .catch((e) => {
      log(`ошибка обработки ${msg.method}: ${e?.stack || e}`);
      if (msg.id !== undefined && msg.id !== null) send({ id: msg.id, error: { code: -32603, message: String(e?.message || e) } });
    })
    .finally(() => pending.delete(p));
  pending.add(p);
});
// Закрытый stdin = клиент ушёл (сессия закончилась): останавливаем исполнителей и выходим.
rl.on("close", async () => {
  for (const ac of inflight.values()) ac.abort();
  ctx.jobs.abortAll();
  await Promise.race([Promise.allSettled([...pending, ctx.jobs.settled()]), new Promise((r) => setTimeout(r, 7000))]);
  process.exit(0);
});

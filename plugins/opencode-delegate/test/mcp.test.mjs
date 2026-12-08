import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, "..", "server", "index.mjs");

function startServer(extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-mcp-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo });
  g("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g("add", ".");
  g("commit", "-q", "-m", "init");
  const agentsHome = path.join(root, "oc-config");
  const child = spawn(process.execPath, [SERVER], {
    cwd: repo,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      OCD_OPENCODE_BIN: path.join(here, "fake-opencode.mjs"),
      OCD_GO_URL: path.join(here, "fixtures", "go-models.json"),
      OCD_ZEN_URL: path.join(here, "fixtures", "zen-models.json"),
      OCD_DATA_DIR: path.join(root, "data"),
      OCD_OPENCODE_CONFIG_DIR: agentsHome,
      OCD_PROJECT_DIR: repo,
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = new Map();
  const notifications = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      } else notifications.push(msg);
    }
  });
  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 20000);
      waiters.set(id, (m) => (clearTimeout(t), resolve(m)));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  const stop = () =>
    new Promise((resolve) => {
      child.on("close", resolve);
      child.stdin.end();
    });
  return { rpc, notify, stop, notifications, repo, agentsHome, child, nextIdPeek: () => nextId };
}

test("initialize, tools/list, ping, неизвестный метод", async () => {
  const s = startServer();
  try {
    const init = await s.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.serverInfo.name, "opencode-delegate");
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.ok(init.result.capabilities.tools);
    s.notify("notifications/initialized");
    const list = await s.rpc("tools/list", {});
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ["delegate_readonly", "delegate_task", "get_result", "get_run_log", "list_models"]);
    const ro = Object.fromEntries(list.result.tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
    assert.deepEqual(ro, { delegate_task: false, delegate_readonly: true, get_result: true, list_models: true, get_run_log: true });
    const dt = list.result.tools.find((t) => t.name === "delegate_task");
    assert.deepEqual(dt.inputSchema.required, ["task"]);
    assert.ok(dt.inputSchema.properties.criticality && dt.inputSchema.properties.effort && dt.inputSchema.properties.cwd);
    assert.deepEqual((await s.rpc("ping", {})).result, {});
    assert.equal((await s.rpc("nope", {})).error.code, -32601);
  } finally {
    await s.stop();
  }
});

test("делегирование только по слэш-команде пользователя", async () => {
  const s = startServer();
  try {
    const init = await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.match(init.result.instructions, /ONLY after the user has invoked \/opencode-delegate:delegate/);
    assert.doesNotMatch(init.result.instructions, /DEFAULT ROUTE/);
    const skill = fs.readFileSync(path.join(here, "..", "skills", "delegate", "SKILL.md"), "utf8");
    const frontmatter = skill.split("---")[1];
    assert.match(frontmatter, /^disable-model-invocation: true$/m);
    assert.doesNotMatch(frontmatter, /proactively|without being asked/i);
  } finally {
    await s.stop();
  }
});

test("агенты OpenCode устанавливаются при старте", async () => {
  const s = startServer();
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    const files = fs.readdirSync(path.join(s.agentsHome, "agents")).sort();
    assert.deepEqual(files, ["claude-explorer.md", "claude-reviewer.md", "claude-worker.md"]);
    assert.match(fs.readFileSync(path.join(s.agentsHome, "agents", "claude-worker.md"), "utf8"), /ocd-managed:[0-9a-f]{12}/);
  } finally {
    await s.stop();
  }
});

test("list_models: закреплённая ревизия, Go → free, dslab нет в разрешённых", async () => {
  const s = startServer();
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    const r = await s.rpc("tools/call", { name: "list_models", arguments: {} });
    const text = r.result.content[0].text;
    assert.equal(r.result.isError, false);
    assert.match(text, /Pinned model.*deepseek\/deepseek-v4\.1-flash-1017/);
    assert.match(text, /Resolves to: opencode-go\/deepseek-v4\.1-flash/);
    assert.match(text, /falls back to: opencode\/deepseek-v4\.1-flash-free/);
    assert.ok(!text.split("\n").some((l) => l.trim().startsWith("dslab/")));
    assert.ok(!/opencode-go\/beam-contributor/.test(text.split("Allowed via Go")[1] ?? ""), "обучающая модель не в списке");
  } finally {
    await s.stop();
  }
});

test("delegate_task через MCP: результат, сессия, правки", async () => {
  const s = startServer();
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    const r = await s.rpc("tools/call", { name: "delegate_task", arguments: { task: "create a file", cwd: s.repo } });
    const text = r.result.content[0].text;
    assert.equal(r.result.isError, false);
    assert.match(text, /STATUS: OK/);
    assert.match(text, /opencode-go\/deepseek-v4\.1-flash#high \(deepseek\/deepseek-v4\.1-flash-1017\)/);
    assert.match(text, /fake-change\.txt/);
    assert.match(text, /Session: ses_fake/);
    assert.match(text, /needs_attention: no/);
  } finally {
    await s.stop();
  }
});

test("запрещённый провайдер и неверный cwd → isError", async () => {
  const s = startServer();
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    const a = await s.rpc("tools/call", { name: "delegate_task", arguments: { task: "x", model: "dslab/deepseek-v4.1-flash" } });
    assert.equal(a.result.isError, true);
    assert.match(a.result.content[0].text, /REFUSED \(forbidden_provider\)/);
    const b = await s.rpc("tools/call", { name: "delegate_task", arguments: { task: "x", cwd: "/definitely/not/here" } });
    assert.equal(b.result.isError, true);
    assert.match(b.result.content[0].text, /cwd/);
  } finally {
    await s.stop();
  }
});

test("progress-уведомления идут при progressToken", async () => {
  const s = startServer({ FAKE_SCENARIO: "slow", OCD_MAX_MINUTES: "0.04", OCD_PROGRESS_MS: "200" });
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    const r = await s.rpc("tools/call", { name: "delegate_task", arguments: { task: "x" }, _meta: { progressToken: "tok1" } });
    assert.match(r.result.content[0].text, /STATUS: TIMEOUT/);
    const prog = s.notifications.filter((n) => n.method === "notifications/progress");
    assert.ok(prog.length >= 1);
    assert.equal(prog[0].params.progressToken, "tok1");
    assert.match(prog[0].params.message, /\[build\]/);
    assert.ok(prog.every((p, i) => i === 0 || p.params.progress > prog[i - 1].params.progress));
  } finally {
    await s.stop();
  }
});

test("notifications/cancelled останавливает исполнителя", async () => {
  const s = startServer({ FAKE_SCENARIO: "slow" });
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    const id = s.nextIdPeek();
    const pending = s.rpc("tools/call", { name: "delegate_task", arguments: { task: "x" } });
    await new Promise((r) => setTimeout(r, 700));
    s.notify("notifications/cancelled", { requestId: id });
    const t0 = Date.now();
    const r = await pending;
    assert.ok(Date.now() - t0 < 8000);
    assert.match(r.result.content[0].text, /STATUS: ABORTED/);
  } finally {
    await s.stop();
  }
});

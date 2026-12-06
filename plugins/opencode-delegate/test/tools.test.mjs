import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { callTool, createJobs } from "../server/tools.mjs";
import { createLimiter } from "../server/delegate.mjs";
import { createCatalog } from "../server/catalog.mjs";
import { DEFAULTS } from "../server/config.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

function setup({ env = {}, cfg = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-tools-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo });
  g("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g("add", ".");
  g("commit", "-q", "-m", "init");
  const fullEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    OCD_OPENCODE_BIN: path.join(here, "fake-opencode.mjs"),
    OCD_GO_URL: path.join(here, "fixtures", "go-models.json"),
    OCD_ZEN_URL: path.join(here, "fixtures", "zen-models.json"),
    ...env,
  };
  const dataDir = path.join(root, "data");
  const mergedCfg = { ...DEFAULTS, ...cfg };
  const ctx = {
    cfg: mergedCfg,
    env: fullEnv,
    dataDir,
    cwd: repo,
    catalog: createCatalog({ env: fullEnv, dataDir }),
    limiter: createLimiter(mergedCfg.max_parallel),
    jobs: createJobs(),
  };
  return { ctx, repo };
}

test("полный отчёт исполнителя возвращается без обрезки", async () => {
  const { ctx, repo } = setup({ env: { FAKE_BIG: "3000" } }); // ~25 тыс. символов
  const r = await callTool("delegate_readonly", { task: "report a lot", cwd: repo }, ctx);
  assert.equal(r.isError, false);
  assert.match(r.text, /line 0\n/);
  assert.match(r.text, /line 2999\nEND-OF-REPORT/);
  assert.ok(!/truncated/.test(r.text));
});

test("delegate_readonly: explore и verify; build запрещён; правки и критичность игнорируются", async () => {
  const { ctx, repo } = setup();
  const a = await callTool("delegate_readonly", { task: "look", cwd: repo }, ctx);
  assert.match(a.text, /mode: explore/);
  const b = await callTool("delegate_readonly", { task: "look", cwd: repo, mode: "verify" }, ctx);
  assert.match(b.text, /mode: verify/);
  const c = await callTool("delegate_readonly", { task: "x", cwd: repo, mode: "build" }, ctx);
  assert.equal(c.isError, true);
  assert.match(c.text, /bad_input/);
  const d = await callTool("delegate_readonly", { task: "look", cwd: repo, criticality: "critical", worktree: "w" }, ctx);
  assert.equal(d.isError, false);
  assert.match(d.text, /mode: explore/);
});

test("несколько вызовов delegate_readonly одновременно выполняются параллельно (лимит 3)", async () => {
  const { ctx, repo } = setup({ env: { FAKE_DELAY_MS: "700" } });
  const t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: 3 }, (_, i) => callTool("delegate_readonly", { task: `q${i}`, cwd: repo }, ctx)));
  const dt = Date.now() - t0;
  assert.ok(rs.every((r) => /STATUS: OK/.test(r.text)));
  assert.ok(dt < 1800, `параллельно ожидалось ~0.9с, было ${dt}мс`);
});

test("при превышении max_parallel лишние ждут в очереди", async () => {
  const { ctx, repo } = setup({ env: { FAKE_DELAY_MS: "600" }, cfg: { max_parallel: 1 } });
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 3 }, (_, i) => callTool("delegate_readonly", { task: `q${i}`, cwd: repo }, ctx)));
  assert.ok(Date.now() - t0 >= 1800, "три прогона по 0.6с при лимите 1 идут друг за другом");
});

test("background: сразу job_id, потом get_result с полным отчётом", async () => {
  const { ctx, repo } = setup({ env: { FAKE_DELAY_MS: "500" } });
  const t0 = Date.now();
  const s = await callTool("delegate_task", { task: "create file", cwd: repo, background: true, title: "bg build" }, ctx);
  assert.ok(Date.now() - t0 < 300, "ответ приходит сразу");
  const id = /job_id=(job-[\w-]+)/.exec(s.text)[1];
  const list = await callTool("get_result", {}, ctx);
  assert.match(list.text, new RegExp(`${id} \\| running \\d+s \\|`));
  const running = await callTool("get_result", { job_id: id, wait_seconds: 0 }, ctx);
  assert.match(running.text, /RUNNING/);
  const done = await callTool("get_result", { job_id: id, wait_seconds: 20 }, ctx);
  assert.match(done.text, /JOB .* finished/);
  assert.match(done.text, /STATUS: OK/);
  assert.match(done.text, /fake-change\.txt/);
  assert.equal(done.isError, false);
  const again = await callTool("get_result", { job_id: id }, ctx); // повторное чтение работает
  assert.match(again.text, /STATUS: OK/);
});

test("три фоновые сборки идут параллельно, get_result собирает все", async () => {
  const { ctx, repo } = setup({ env: { FAKE_DELAY_MS: "700" } });
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const s = await callTool("delegate_task", { task: `t${i}`, cwd: repo, background: true }, ctx);
    ids.push(/job_id=(job-[\w-]+)/.exec(s.text)[1]);
  }
  const rs = await Promise.all(ids.map((id) => callTool("get_result", { job_id: id, wait_seconds: 20 }, ctx)));
  assert.ok(rs.every((r) => /STATUS: OK/.test(r.text)));
  assert.ok(Date.now() - t0 < 1800);
});

test("background: ошибки аргументов видны сразу, ошибки политики — в get_result", async () => {
  const { ctx, repo } = setup();
  const bad = await callTool("delegate_task", { task: "x", cwd: "/no/such/dir", background: true }, ctx);
  assert.equal(bad.isError, true);
  const s = await callTool("delegate_task", { task: "x", cwd: repo, background: true, model: "dslab/deepseek-v4.1-flash" }, ctx);
  const id = /job_id=(job-[\w-]+)/.exec(s.text)[1];
  const r = await callTool("get_result", { job_id: id, wait_seconds: 10 }, ctx);
  assert.equal(r.isError, true);
  assert.match(r.text, /forbidden_provider/);
  assert.equal((await callTool("get_result", { job_id: "job-nope" }, ctx)).isError, true);
});

test("abortAll останавливает фоновые прогоны", async () => {
  const { ctx, repo } = setup({ env: { FAKE_SCENARIO: "slow" } });
  const s = await callTool("delegate_task", { task: "x", cwd: repo, background: true }, ctx);
  const id = /job_id=(job-[\w-]+)/.exec(s.text)[1];
  await new Promise((r) => setTimeout(r, 600));
  ctx.jobs.abortAll();
  const r = await callTool("get_result", { job_id: id, wait_seconds: 15 }, ctx);
  assert.match(r.text, /STATUS: ABORTED/);
});

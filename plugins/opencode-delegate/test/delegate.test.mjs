import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { delegate, createLimiter, formatResult, parseVerdict, buildPrompt, trimMessage, readRunLog } from "../server/delegate.mjs";
import { createCatalog } from "../server/catalog.mjs";
import { DEFAULTS } from "../server/config.mjs";
import { PolicyError } from "../server/policy.mjs";
import { RunState, childEnv, buildArgs } from "../server/runner.mjs";
import { installAgents } from "../server/agents.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => path.join(here, "fixtures", n);
const FAKE = path.join(here, "fake-opencode.mjs");

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function setup({ env = {}, cfg = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-test-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const dataDir = path.join(root, "data");
  const callsFile = path.join(root, "calls.jsonl");
  const fullEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    OCD_OPENCODE_BIN: FAKE,
    OCD_GO_URL: fx("go-models.json"),
    OCD_ZEN_URL: fx("zen-models.json"),
    FAKE_LOG: callsFile,
    ...env,
  };
  const catalog = createCatalog({ env: fullEnv, dataDir });
  const progress = [];
  const ctx = {
    cfg: { ...DEFAULTS, ...cfg },
    env: fullEnv,
    dataDir,
    cwd: repo,
    catalog,
    limiter: createLimiter(3),
    onProgress: (m) => progress.push(m),
  };
  const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { ctx, repo, root, calls, progress };
}

test("build: Go, ревизия 1017, effort high, агент claude-worker, правки без коммита", async () => {
  const { ctx, repo, calls } = setup();
  const r = await delegate({ task: "add a file" }, ctx);
  assert.equal(r.main.ok, true);
  assert.equal(r.main.model, "opencode-go/deepseek-v4.1-flash");
  assert.equal(r.main.canonical_id, "deepseek/deepseek-v4.1-flash-1017");
  assert.equal(r.main.effort, "high");
  assert.match(r.main.session_id, /^ses_/);
  const [c] = calls();
  assert.equal(c.agent, "claude-worker");
  assert.equal(c.model, "opencode-go/deepseek-v4.1-flash#high");
  for (const f of ["--auto", "--archived", "--format"]) assert.ok(c.argv.includes(f), f);
  assert.ok(r.changes.status.some((s) => s.includes("fake-change.txt")));
  assert.equal(git(repo, "rev-list", "--count", "HEAD").trim(), "1"); // коммитов не добавилось
  assert.equal(r.needs_attention, false);
  assert.match(formatResult(r), /STATUS: OK/);
});

test("секреты окружения не попадают в процесс исполнителя, OPENCODE_* проходит", async () => {
  const { ctx, calls } = setup({ env: { DSLAB_API_KEY: "x", ANTHROPIC_API_KEY: "y", GITHUB_TOKEN: "z", OPENCODE_TEST: "1" } });
  await delegate({ task: "t" }, ctx);
  assert.deepEqual(calls()[0].leaked, []);
  assert.equal(calls()[0].hasOpencodeEnv, true);
});

test("explore: effort low и агент claude-explorer", async () => {
  const { ctx, calls } = setup();
  const r = await delegate({ task: "where is X?", mode: "explore" }, ctx);
  assert.equal(r.main.effort, "low");
  assert.equal(calls()[0].agent, "claude-explorer");
  assert.equal(r.changes, undefined);
});

test("effort можно поднять до max аргументом вызова", async () => {
  const { ctx, calls } = setup();
  const r = await delegate({ task: "hard bug", effort: "max" }, ctx);
  assert.equal(r.main.effort, "max");
  assert.equal(calls()[0].model, "opencode-go/deepseek-v4.1-flash#max");
});

test("critical: сборка на max, затем проверка на high в НОВОЙ сессии агентом claude-reviewer; fail → needs_attention", async () => {
  const { ctx, calls } = setup({ env: { FAKE_VERDICT: "fail" } });
  const r = await delegate({ task: "touch routing", criticality: "critical" }, ctx);
  const cs = calls();
  assert.equal(cs.length, 2);
  assert.equal(cs[0].agent, "claude-worker");
  assert.equal(cs[0].model, "opencode-go/deepseek-v4.1-flash#max");
  assert.equal(cs[1].agent, "claude-reviewer");
  assert.equal(cs[1].model, "opencode-go/deepseek-v4.1-flash#high");
  assert.equal(cs[1].session, undefined); // не продолжает сессию исполнителя
  assert.equal(r.verify.verdict, "fail");
  assert.equal(r.needs_attention, true);
  assert.match(formatResult(r), /independent verification/);
  assert.match(formatResult(r), /needs_attention: YES/);
});

test("critical: VERDICT pass → needs_attention false", async () => {
  const { ctx } = setup({ env: { FAKE_VERDICT: "pass" } });
  const r = await delegate({ task: "x", criticality: "critical" }, ctx);
  assert.equal(r.verify.verdict, "pass");
  assert.equal(r.needs_attention, false);
});

test("verify: true включает проверку и для обычной задачи; verify_model берёт другую модель Go", async () => {
  const { ctx, calls } = setup({ cfg: { verify_model: "opencode-go/hy4-flash" } });
  const r = await delegate({ task: "x", verify: true }, ctx);
  const cs = calls();
  assert.equal(cs[0].model, "opencode-go/deepseek-v4.1-flash#high");
  assert.equal(cs[1].model, "opencode-go/hy4-flash#high");
  assert.equal(r.verify.model, "opencode-go/hy4-flash");
});

test("проверяющий, изменивший дерево, помечается", async () => {
  const { ctx } = setup({ env: { FAKE_REVIEWER_WRITES: "1" } });
  const r = await delegate({ task: "x", criticality: "critical" }, ctx);
  assert.equal(r.verify.reviewer_modified_files, true);
  assert.equal(r.needs_attention, true);
});

test("mode=verify: отдельная проверка текущих правок", async () => {
  const { ctx, calls } = setup({ env: { FAKE_VERDICT: "pass" } });
  const r = await delegate({ task: "review my change", mode: "verify" }, ctx);
  assert.equal(calls()[0].agent, "claude-reviewer");
  assert.equal(r.verdict, "pass");
  assert.equal(r.needs_attention, false);
});

test("лимит Go → один повтор на free той же ревизии", async () => {
  const { ctx, calls } = setup({ env: { FAKE_SCENARIO: "limit" } });
  const r = await delegate({ task: "x" }, ctx);
  const cs = calls();
  assert.equal(cs.length, 2);
  assert.equal(cs[0].model, "opencode-go/deepseek-v4.1-flash#high");
  assert.equal(cs[1].model, "opencode/deepseek-v4.1-flash-free#high");
  assert.equal(cs[1].session, undefined);
  assert.equal(r.main.ok, true);
  assert.equal(r.main.fallback_used, true);
  assert.equal(r.main.canonical_id, "deepseek/deepseek-v4.1-flash-1017");
  assert.match(r.notes.join(" "), /бесплатн/);
  assert.match(cs[1].argv.at(-1), /previous attempt/);
});

test("fallback_to_free=false: при лимите нет повтора, needs_attention", async () => {
  const { ctx, calls } = setup({ env: { FAKE_SCENARIO: "limit" }, cfg: { fallback_to_free: false } });
  const r = await delegate({ task: "x" }, ctx);
  assert.equal(calls().length, 1);
  assert.equal(r.main.ok, false);
  assert.equal(r.main.limit_hit, true);
  assert.equal(r.needs_attention, true);
  assert.match(formatResult(r), /STATUS: LIMIT/);
});

test("Go недоступен (OCD_FORCE_NO_GO) → бесплатная модель", async () => {
  const { ctx, calls } = setup({ env: { OCD_FORCE_NO_GO: "1" } });
  const r = await delegate({ task: "x" }, ctx);
  assert.equal(calls()[0].model, "opencode/deepseek-v4.1-flash-free#high");
  assert.equal(r.main.source, "free");
});

test("запрещённый провайдер в аргументе model: ошибка, opencode не вызывался", async () => {
  const { ctx, calls } = setup();
  await assert.rejects(delegate({ task: "x", model: "dslab/deepseek-v4.1-flash" }, ctx), (e) => e instanceof PolicyError && e.code === "forbidden_provider");
  assert.equal(calls().length, 0);
});

test("настройка model переключает ревизию без правки кода", async () => {
  const { ctx } = setup({ cfg: { model: "deepseek/deepseek-v4-pro" } });
  const r = await delegate({ task: "x" }, ctx);
  assert.equal(r.main.model, "opencode-go/deepseek-v4-pro");
  assert.equal(r.main.canonical_id, "deepseek/deepseek-v4-pro");
});

test("effort, которого нет у модели, заменяется ближайшим и это видно", async () => {
  const { ctx, calls } = setup({ cfg: { model: "opencode-go/hy4-flash" } });
  const r = await delegate({ task: "x", effort: "max" }, ctx);
  assert.equal(calls()[0].model, "opencode-go/hy4-flash#high");
  assert.equal(r.main.effort_adjusted, true);
  assert.match(r.notes.join(" "), /max/);
});

test("таймаут: процесс убивается, статус TIMEOUT, ожидание коротко", async () => {
  const { ctx } = setup({ env: { FAKE_SCENARIO: "slow" }, cfg: { max_minutes: 0.01 } });
  const t0 = Date.now();
  const r = await delegate({ task: "x" }, ctx);
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(r.main.timed_out, true);
  assert.equal(r.main.ok, false);
  assert.match(formatResult(r), /STATUS: TIMEOUT/);
});

test("прогресс шлётся во время работы", async () => {
  const { ctx, progress } = setup({ env: { FAKE_SCENARIO: "slow" }, cfg: { max_minutes: 0.03 } });
  ctx.progressEveryMs = 150;
  await delegate({ task: "x" }, ctx);
  assert.ok(progress.length >= 1);
  assert.match(progress[0], /\[build\]/);
});

test("падение opencode: ошибка и stderr попадают в результат", async () => {
  const { ctx } = setup({ env: { FAKE_SCENARIO: "fail" } });
  const r = await delegate({ task: "x" }, ctx);
  assert.equal(r.main.ok, false);
  assert.equal(r.needs_attention, true);
  assert.match(formatResult(r), /boom/);
});

test("валидация входа", async () => {
  const { ctx } = setup();
  await assert.rejects(delegate({ task: "  " }, ctx), (e) => e.code === "bad_input");
  await assert.rejects(delegate({ task: "x", mode: "fly" }, ctx), (e) => e.code === "bad_input");
  await assert.rejects(delegate({ task: "x", effort: "turbo" }, ctx), (e) => e.code === "bad_input");
  await assert.rejects(delegate({ task: "x", mode: "explore", criticality: "critical" }, ctx), (e) => e.code === "bad_input");
  await assert.rejects(delegate({ task: "x", criticality: "critical", worktree: true }, ctx), (e) => e.code === "bad_input");
});

test("лог запуска читается по run_id, чужие пути не принимаются", async () => {
  const { ctx } = setup();
  const r = await delegate({ task: "x" }, ctx);
  const log = readRunLog({ dataDir: ctx.dataDir, runId: r.main.run_id });
  assert.match(log, /tool shell/);
  assert.match(log, /text: done by claude-worker/);
  assert.throws(() => readRunLog({ dataDir: ctx.dataDir, runId: "../etc/passwd" }), (e) => e.code === "bad_input");
});

test("новые модели Go сообщаются один раз", async () => {
  const { ctx } = setup();
  const go = JSON.parse(fs.readFileSync(fx("go-models.json"), "utf8")).data;
  ctx.catalog.takeNewModels(go); // первый снимок
  go.push({ id: "deepseek-v4.5-flash", canonical_id: "deepseek/deepseek-v4.5-flash", type: "chat", family: "deepseek-flash", go: { training: false } });
  const first = ctx.catalog.takeNewModels(go, { currentFamily: "deepseek-flash" });
  assert.equal(first[0].id, "deepseek-v4.5-flash");
  assert.deepEqual(ctx.catalog.takeNewModels(go, { currentFamily: "deepseek-flash" }), []);
});

test("лимитер ограничивает параллельность", async () => {
  const lim = createLimiter(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      lim.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
      }),
    ),
  );
  assert.equal(peak, 2);
});

test("RunState разбирает реальный вывод opencode (фикстура probe-run)", () => {
  const st = new RunState();
  for (const l of fs.readFileSync(fx("probe-run.ndjson"), "utf8").split("\n").filter(Boolean)) st.ingest(JSON.parse(l));
  assert.equal(st.sessionId, "ses_db37387d3ffeGMy6DkqiaWa06T");
  assert.equal(st.finalMessage(), "0");
  assert.equal(st.finishReason, "stop");
  assert.equal(st.toolCalls, 1);
  assert.equal(st.tokens.input, 10286 + 105);
  assert.match(st.lastAction, /^shell: ls -1/);
});

test("parseVerdict, trimMessage, buildPrompt, buildArgs, childEnv", () => {
  assert.equal(parseVerdict("VERDICT: pass\nok"), "pass");
  assert.equal(parseVerdict("**VERDICT: FAIL**\nx"), "fail");
  assert.equal(parseVerdict("no verdict"), null);
  const t = trimMessage("a".repeat(5000), 3000);
  assert.equal(t.truncated, true);
  assert.ok(t.text.length < 3200);
  assert.equal(trimMessage("a".repeat(5000)).truncated, false); // по умолчанию отчёт возвращается целиком
  assert.match(buildPrompt("build", "do it", ["src/a.go"]), /Never commit/);
  assert.match(buildPrompt("build", "do it", ["src/a.go"]), /- src\/a\.go/);
  assert.match(buildPrompt("explore", "find", []), /Read-only/);
  const a = buildArgs({ agent: "claude-worker", model: "m#high", title: "t", sessionId: "ses_1", worktree: "w", prompt: "P" });
  assert.deepEqual(a.slice(-1), ["P"]);
  assert.ok(a.includes("--worktree=w") && a.includes("--session"));
  const e = childEnv({ A: "1", FOO_API_KEY: "s", OPENCODE_API_KEY: "keep", AWS_SECRET_ACCESS_KEY: "s", GITHUB_TOKEN: "s", PATH: "/bin" });
  assert.deepEqual(Object.keys(e).sort(), ["A", "OPENCODE_API_KEY", "PATH"]);
});

test("installAgents: ставит, не трогает чужие файлы, обновляет свои", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-agents-"));
  const src = path.join(root, "src");
  const dest = path.join(root, "dest");
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, "a.md"), "---\ndescription: a\n---\nbody v1\n");
  fs.writeFileSync(path.join(src, "b.md"), "---\ndescription: b\n---\nbody\n");
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, "b.md"), "my own agent\n");
  let r = installAgents({ srcDir: src, destDir: dest });
  assert.deepEqual(r.installed, ["a.md"]);
  assert.deepEqual(r.skipped, ["b.md"]);
  assert.equal(fs.readFileSync(path.join(dest, "b.md"), "utf8"), "my own agent\n");
  r = installAgents({ srcDir: src, destDir: dest });
  assert.deepEqual(r.unchanged, ["a.md"]);
  fs.writeFileSync(path.join(src, "a.md"), "---\ndescription: a\n---\nbody v2\n");
  r = installAgents({ srcDir: src, destDir: dest });
  assert.deepEqual(r.installed, ["a.md"]);
  assert.match(fs.readFileSync(path.join(dest, "a.md"), "utf8"), /body v2[\s\S]*ocd-managed:[0-9a-f]{12}/);
});

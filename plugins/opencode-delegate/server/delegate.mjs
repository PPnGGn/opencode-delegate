// Оркестрация: выбор модели и effort, запуск исполнителя, fallback на free, цепочка critical (build → независимая проверка).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveModel, pickEffort, modelArg, PolicyError, EFFORT_ORDER } from "./policy.mjs";
import { buildArgs, runOpencode, changeSummary, treeFingerprint } from "./runner.mjs";

export const AGENTS = Object.freeze({ build: "claude-worker", explore: "claude-explorer", verify: "claude-reviewer" });
const MAX_MESSAGE = 40000;

export function createLimiter(max) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < max && queue.length) {
      const { fn, resolve, reject } = queue.shift();
      active += 1;
      fn()
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };
  return { run: (fn) => new Promise((resolve, reject) => (queue.push({ fn, resolve, reject }), pump())) };
}

// ---------- промпты (на английском: исполнитель отвечает по-английски) ----------

function filesBlock(files) {
  const list = (files || []).map((f) => String(f).trim()).filter(Boolean);
  return list.length ? `\nRelevant files (read these first):\n${list.map((f) => `- ${f}`).join("\n")}\n` : "";
}

export function buildPrompt(mode, task, files, { retry = false } = {}) {
  const retryNote = retry
    ? "\nNOTE: a previous attempt on another model was interrupted and may have partially modified the working tree. Run `git status` and `git diff` first, keep what is correct, and finish the task.\n"
    : "";
  if (mode === "explore") {
    return [
      task.trim(),
      filesBlock(files),
      "--- Rules (added by opencode-delegate) ---",
      "- Read-only investigation. You cannot and must not modify anything.",
      "- Answer concisely with exact file:line references. Quote only the lines that matter.",
      "- Separate facts you verified in the code from guesses.",
      "- Do not suggest a commit message; you change nothing.",
      "- Final report: as long as needed to be complete, but no padding.",
    ].join("\n");
  }
  return [
    task.trim(),
    filesBlock(files),
    retryNote,
    "--- Rules (added by opencode-delegate) ---",
    "- Work only inside the current project directory. Never touch files outside it.",
    "- Never commit, push, merge, rebase, pull or reset git history. Leave all changes uncommitted in the working tree.",
    "- Never read or print secrets (.env files, private keys, certificates, credentials).",
    "- Stay within the scope of the task. Do not refactor unrelated code.",
    "- Run the relevant build and tests and iterate until they pass. If you cannot get them green, say exactly what fails and why.",
    "- Finish with a report: files changed, commands run and their results, open problems and risks. Do not suggest a commit message.",
  ].join("\n");
}

export function verifyPrompt(task, files) {
  return [
    "You are an independent code reviewer. Another engineer made UNCOMMITTED changes to this project for the task below. You did not write them and you do not know their reasoning.",
    "",
    "TASK THAT WAS IMPLEMENTED:",
    task.trim(),
    filesBlock(files),
    "Procedure:",
    "1. Inspect the changes: `git status`, `git diff HEAD`, and the contents of new untracked files.",
    "2. Compare them with the task: missing requirements, wrong behavior, unhandled edge cases, error handling, resource and lifecycle problems, concurrency issues, security and data-leak risks.",
    "3. Run the project's build and the relevant tests.",
    "4. Do NOT modify, format or fix anything. You are read-only.",
    "5. Report only real defects that you verified or can justify from the code. No style nits, no padding.",
    "",
    "Final message format (strict):",
    "Line 1: `VERDICT: pass` or `VERDICT: fail`.",
    "Then one defect per line: `path:line — what is wrong — what it breaks`.",
    "If the verdict is pass, add one line saying what you checked and ran. Do not suggest a commit message.",
  ].join("\n");
}

export function parseVerdict(text) {
  const m = /^\s*\**VERDICT:?\**\s*:?\s*\**(pass|fail)\b/im.exec(String(text || ""));
  return m ? m[1].toLowerCase() : null;
}

export function trimMessage(text, max = MAX_MESSAGE) {
  const s = String(text || "");
  if (s.length <= max) return { text: s, truncated: false };
  const head = Math.floor(max * 0.75);
  const tailLen = max - head;
  return { text: `${s.slice(0, head)}\n…[truncated ${s.length - max} chars, full log: get_run_log]…\n${s.slice(-tailLen)}`, truncated: true };
}

// ---------- запуск ----------

const newRunId = () => `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

function badInput(msg) {
  return new PolicyError(msg, "bad_input");
}

function validate(input) {
  const task = typeof input?.task === "string" ? input.task.trim() : "";
  if (!task) throw badInput("Параметр task обязателен: самодостаточное описание задачи (исполнитель не видит этот чат).");
  const mode = input.mode ?? "build";
  if (!AGENTS[mode]) throw badInput(`mode: ожидается build | explore | verify, получено «${mode}».`);
  const criticality = input.criticality ?? "normal";
  if (!["normal", "critical"].includes(criticality)) throw badInput(`criticality: ожидается normal | critical.`);
  if (criticality === "critical" && mode !== "build") throw badInput("criticality=critical имеет смысл только для mode=build.");
  if (input.effort !== undefined && !EFFORT_ORDER.includes(input.effort)) throw badInput(`effort: допустимо ${EFFORT_ORDER.join(", ")}.`);
  const wantVerify = mode === "build" && (criticality === "critical" || input.verify === true);
  if (input.worktree && (wantVerify || mode === "verify")) throw badInput("worktree нельзя сочетать с проверкой: проверяющий не увидит правки из отдельного worktree.");
  return { task, mode, criticality, wantVerify };
}

async function runWithFallback({ resolved, effortWanted, agent, prompt, retryPrompt, title, sessionId, worktree, label, ctx }) {
  const { cfg, env, dataDir, cwd, limiter } = ctx;
  const attempt = async (cand, promptText, session) => {
    const eff = pickEffort(effortWanted, cand.efforts);
    const runId = newRunId();
    const res = await limiter.run(() =>
      runOpencode({
        args: buildArgs({ agent, model: modelArg(cand, eff.effort), title, sessionId: session, worktree, prompt: promptText }),
        cwd,
        env,
        timeoutMs: cfg.max_minutes * 60_000,
        runId,
        dataDir,
        onProgress: (m) => ctx.onProgress?.(`[${label}] ${m}`),
        progressEveryMs: ctx.progressEveryMs,
        signal: ctx.signal,
      }),
    );
    return { res, cand, eff, runId };
  };
  let stage = await attempt(resolved.primary, prompt, sessionId);
  let fallbackUsed = false;
  if (!stage.res.ok && stage.res.limitHit && !stage.res.aborted && resolved.fallback) {
    ctx.onProgress?.(`[${label}] лимит ${resolved.primary.ref} исчерпан, повтор на бесплатной ${resolved.fallback.ref}`);
    stage = await attempt(resolved.fallback, retryPrompt ?? prompt, undefined);
    fallbackUsed = true;
  }
  return { ...stage, fallbackUsed };
}

function describeStage(s, maxChars) {
  return {
    model: s.cand.ref,
    canonical_id: s.cand.canonical_id,
    source: s.cand.source,
    effort: s.eff.effort,
    effort_requested: s.eff.requested ?? null,
    effort_adjusted: s.eff.adjusted,
    fallback_used: s.fallbackUsed,
    ok: s.res.ok,
    timed_out: s.res.timedOut,
    aborted: s.res.aborted,
    limit_hit: s.res.limitHit,
    session_id: s.res.sessionId,
    run_id: s.runId,
    duration_s: Math.round(s.res.durationMs / 1000),
    tokens: s.res.tokens,
    tool_calls: s.res.toolCalls,
    errors: s.res.errors,
    stderr_tail: s.res.ok ? "" : s.res.stderrTail.slice(-600),
    log_path: s.res.logPath,
    message: trimMessage(s.res.finalMessage, maxChars),
  };
}

/**
 * @param {object} input  аргументы delegate_task
 * @param {object} ctx    { cfg, env, dataDir, cwd, catalog, limiter, onProgress?, signal? }
 */
export async function delegate(input, ctx) {
  const { task, mode, criticality, wantVerify } = validate(input);
  const { cfg, env, catalog } = ctx;
  const cat = await catalog.load();
  const forceNoGo = env.OCD_FORCE_NO_GO === "1";
  const resolve = (model) => resolveModel({ model, installed: cat.installed, go: cat.go, zen: cat.zen, cfg, env, forceNoGo });
  const resolved = resolve(input.model || cfg.model);

  const defaultEffort = { build: criticality === "critical" ? cfg.critical_build_effort : cfg.build_effort, explore: cfg.explore_effort, verify: cfg.verify_effort }[mode];
  const effortWanted = input.effort || defaultEffort;
  const title = String(input.title || task.split("\n")[0]).slice(0, 80);
  const worktree = input.worktree ? (typeof input.worktree === "string" ? input.worktree : `ocd-${newRunId().slice(0, 8)}`) : null;
  const notes = [...resolved.notes];

  const out = { mode, criticality, task_title: title, notes, warnings: cat.warnings, attention: [], needs_attention: false };

  // 1. основной прогон
  const label = mode === "verify" ? "verify" : mode;
  const prompt = mode === "verify" ? verifyPrompt(task, input.files) : buildPrompt(mode, task, input.files);
  const retryPrompt = mode === "verify" ? undefined : buildPrompt(mode, task, input.files, { retry: true });
  const fpBefore = mode === "verify" ? await treeFingerprint(ctx.cwd) : null;
  const main = await runWithFallback({ resolved, effortWanted, agent: AGENTS[mode], prompt, retryPrompt, title, sessionId: input.session_id, worktree, label, ctx });
  out.main = describeStage(main, cfg.max_report_chars);
  if (main.fallbackUsed) notes.push(`Лимит Go исчерпан: задача выполнена на бесплатной ${main.cand.ref} (ревизия ${main.cand.canonical_id}).`);
  if (main.eff.adjusted) notes.push(`Effort ${main.eff.requested} не поддерживается ${main.cand.ref}: использован ${main.eff.effort ?? "по умолчанию модели"}.`);
  if (!main.res.ok) out.attention.push(main.res.timedOut ? `прогон прерван по таймауту (${cfg.max_minutes} мин)` : main.res.aborted ? "прогон отменён" : main.res.limitHit ? "исчерпан лимит, fallback недоступен" : "исполнитель завершился с ошибкой");

  if (mode === "verify") {
    const fpAfter = await treeFingerprint(ctx.cwd);
    out.verdict = parseVerdict(main.res.finalMessage);
    if (fpBefore && fpAfter && fpBefore !== fpAfter) {
      out.reviewer_modified_files = true;
      out.attention.push("проверяющий изменил рабочее дерево (должен быть read-only): проверьте git status");
    }
    if (main.res.ok && out.verdict !== "pass") out.attention.push(out.verdict === "fail" ? "проверка нашла дефекты" : "проверяющий не вернул VERDICT");
  } else if (mode === "build" && worktree) {
    notes.push(`Работа шла в отдельном worktree ${worktree}: правки лежат там, а не в основном дереве.`);
  } else if (mode === "build") {
    out.changes = await changeSummary(ctx.cwd);
  }

  // 2. независимая проверка (critical или verify:true)
  if (wantVerify && main.res.ok) {
    try {
      const vResolved = resolve(cfg.verify_model || input.model || cfg.model);
      const fp1 = await treeFingerprint(ctx.cwd);
      const v = await runWithFallback({
        resolved: vResolved,
        effortWanted: cfg.verify_effort,
        agent: AGENTS.verify,
        prompt: verifyPrompt(task, input.files),
        title: `verify: ${title}`.slice(0, 80),
        sessionId: undefined, // новая сессия: проверяющий не наследует контекст исполнителя
        worktree: null,
        label: "verify",
        ctx,
      });
      const fp2 = await treeFingerprint(ctx.cwd);
      out.verify = { ...describeStage(v, cfg.max_report_chars), verdict: parseVerdict(v.res.finalMessage) };
      if (fp1 && fp2 && fp1 !== fp2) {
        out.verify.reviewer_modified_files = true;
        out.attention.push("проверяющий изменил рабочее дерево (должен быть read-only): проверьте git status");
      }
      if (!v.res.ok) out.attention.push("независимая проверка не завершилась успешно");
      else if (out.verify.verdict === "fail") out.attention.push("независимая проверка нашла дефекты (VERDICT: fail)");
      else if (out.verify.verdict !== "pass") out.attention.push("проверяющий не вернул VERDICT");
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      out.attention.push(`проверка не запущена: ${e.message}`);
    }
  } else if (wantVerify) {
    out.attention.push("независимая проверка пропущена: основной прогон не завершился успешно");
  }

  // 3. подсказка о новых моделях Go
  const goEntry = cat.go.find((m) => m.canonical_id === resolved.canonical);
  const fresh = catalog.takeNewModels(cat.go, { currentFamily: goEntry?.family, allowTraining: cfg.allow_training_models });
  if (fresh.length) {
    out.new_models = fresh.slice(0, 8);
    notes.push(`В Go появились новые модели: ${fresh.slice(0, 8).map((m) => `${m.canonical_id ?? m.id}${m.sameFamily ? " (та же линейка)" : ""}`).join(", ")}. Сменить модель: настройка model плагина.`);
  }

  out.needs_attention = out.attention.length > 0;
  return out;
}

// ---------- вывод для Claude ----------

function stageLine(s) {
  const eff = s.effort ? `#${s.effort}` : "";
  const via = s.source === "go" ? "Go" : "free";
  return `${s.model}${eff} (${s.canonical_id ?? "ревизия не указана"}), через ${via}${s.fallback_used ? ", fallback после лимита Go" : ""}`;
}

export function formatResult(r) {
  const m = r.main;
  const lines = [];
  const status = m.ok ? "OK" : m.timed_out ? "TIMEOUT" : m.aborted ? "ABORTED" : m.limit_hit ? "LIMIT" : "FAILED";
  lines.push(`STATUS: ${status} | mode: ${r.mode}${r.criticality === "critical" ? " (critical)" : ""} | needs_attention: ${r.needs_attention ? "YES" : "no"}`);
  lines.push(`Model: ${stageLine(m)}`);
  lines.push(`Run: ${m.run_id} | ${m.duration_s}s | tokens in/out/reasoning ${m.tokens.input}/${m.tokens.output}/${m.tokens.reasoning} | tool calls ${m.tool_calls}`);
  if (m.session_id) lines.push(`Session: ${m.session_id} (pass as session_id to send follow-up instructions into the same session)`);
  if (r.attention.length) lines.push(`ATTENTION:\n${r.attention.map((a) => `  - ${a}`).join("\n")}`);
  if (r.changes) {
    const c = r.changes;
    lines.push(`Changes in working tree (uncommitted):\n${c.status.length ? c.status.map((s) => `  ${s}`).join("\n") : "  (none)"}${c.statusTruncated ? `\n  … and ${c.statusTruncated} more` : ""}${c.stat ? `\n${c.stat}` : ""}`);
  } else if (r.mode === "build" && r.changes === null) {
    lines.push("Changes: not a git repository, no diff available.");
  }
  if (r.verdict !== undefined) lines.push(`VERDICT: ${r.verdict ?? "missing"}`);
  lines.push(`--- ${r.mode === "verify" ? "reviewer" : "executor"} report ---\n${m.message.text || "(empty)"}`);
  if (m.errors.length) lines.push(`Errors:\n${m.errors.map((e) => `  ${e}`).join("\n")}`);
  if (!m.ok && m.stderr_tail) lines.push(`stderr tail:\n${m.stderr_tail}`);
  if (r.verify) {
    const v = r.verify;
    lines.push(`--- independent verification: ${stageLine(v)}, ${v.duration_s}s, session ${v.session_id ?? "-"} ---`);
    lines.push(`VERDICT: ${v.verdict ?? "missing"}`);
    lines.push(v.message.text || "(empty)");
    if (!v.ok && v.stderr_tail) lines.push(`stderr tail:\n${v.stderr_tail}`);
  }
  if (r.notes.length) lines.push(`Notes:\n${r.notes.map((n) => `  - ${n}`).join("\n")}`);
  if (r.warnings.length) lines.push(`Warnings:\n${r.warnings.map((n) => `  - ${n}`).join("\n")}`);
  lines.push(`Full log: ${m.log_path} (get_run_log run_id=${m.run_id})`);
  lines.push("Reminder: executor and reviewer reports are claims. Read `git diff` and run the checks yourself before telling the user the work is done.");
  return lines.join("\n");
}

// ---------- лог запуска ----------

export function readRunLog({ dataDir, runId, tail = 40 }) {
  if (!/^[A-Za-z0-9-]+$/.test(String(runId))) throw badInput("run_id: недопустимое значение.");
  const file = path.join(dataDir, "runs", `${runId}.ndjson`);
  if (!fs.existsSync(file)) throw badInput(`Лог ${runId} не найден.`);
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-Math.max(1, Math.min(tail, 400)));
  const rendered = lines.map((l) => {
    try {
      const ev = JSON.parse(l);
      const p = ev.part || {};
      if (ev.type === "tool_use") return `tool ${p.tool} [${p.state?.status}] ${JSON.stringify(p.state?.input ?? {}).slice(0, 200)}${p.state?.output ? ` → ${String(p.state.output).slice(0, 200).replace(/\s+/g, " ")}` : ""}`;
      if (ev.type === "text") return `text: ${String(p.text).slice(0, 400)}`;
      if (ev.type === "step_finish") return `step_finish reason=${p.reason} tokens=${JSON.stringify(p.tokens)}`;
      return `${ev.type}${ev.error ? `: ${JSON.stringify(ev.error).slice(0, 300)}` : ""}`;
    } catch {
      return l.slice(0, 300);
    }
  });
  return rendered.join("\n");
}

// Низкоуровневый запуск `opencode run --format json`: разбор NDJSON, прогресс, таймаут, логи, git-сводка.
import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const LIMIT_RE =
  /(rate[\s_-]?limit|usage[\s_-]?limit|quota|too many requests|\b429\b|limit (has been )?(reached|exceeded)|insufficient (credits|balance)|monthly (limit|allowance))/i;

/** Команда запуска opencode. OCD_OPENCODE_BIN может указывать на .mjs/.js (фейк в тестах). */
export function opencodeCommand(env = process.env) {
  const bin = env.OCD_OPENCODE_BIN || "opencode";
  if (/\.(mjs|js|cjs)$/.test(bin)) return { cmd: process.execPath, prefix: [bin] };
  return { cmd: bin, prefix: [] };
}

/** Исполнитель не должен видеть секреты окружения родителя (ключи API, токены). OPENCODE_* оставляем. */
export function childEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.startsWith("OPENCODE_")) {
      out[k] = v;
      continue;
    }
    if (/(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS|_PRIVATE_KEY)$/i.test(k) || /^(AWS_|ANTHROPIC_|DSLAB_|GOOGLE_APPLICATION_CREDENTIALS)/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function buildArgs({ agent, model, title, sessionId, worktree, prompt }) {
  const args = ["run", "--format", "json", "--auto", "--archived", "--agent", agent, "-m", model];
  if (title) args.push("--title", title);
  if (sessionId) args.push("--session", sessionId);
  if (worktree) args.push(`--worktree=${worktree}`);
  args.push(prompt);
  return args;
}

function short(v, n = 90) {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Копит состояние прогона из событий NDJSON. */
export class RunState {
  constructor() {
    this.sessionId = null;
    this.lastAction = null;
    this.tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
    this.cost = 0;
    this.errors = [];
    this.finishReason = null;
    this.toolCalls = 0;
    this._parts = new Map(); // id → text (обновления одной части перезаписывают её)
    this._sinceTool = [];
    this._order = [];
  }

  ingest(ev) {
    if (!ev || typeof ev !== "object") return;
    if (ev.sessionID) this.sessionId = ev.sessionID;
    const part = ev.part || {};
    switch (ev.type) {
      case "tool_use": {
        this.toolCalls += 1;
        const input = part.state?.input;
        const arg = input?.command ?? input?.filePath ?? input?.path ?? input?.pattern ?? input;
        this.lastAction = `${part.tool || "tool"}: ${short(arg)}`;
        this._sinceTool = [];
        break;
      }
      case "text": {
        const id = part.id || `t${this._order.length}`;
        if (!this._parts.has(id)) this._order.push(id);
        this._parts.set(id, String(part.text ?? ""));
        if (!this._sinceTool.includes(id)) this._sinceTool.push(id);
        break;
      }
      case "step_finish": {
        const t = part.tokens || {};
        this.tokens.input += t.input || 0;
        this.tokens.output += t.output || 0;
        this.tokens.reasoning += t.reasoning || 0;
        this.tokens.cacheRead += t.cache?.read || 0;
        this.cost += part.cost || 0;
        this.finishReason = part.reason ?? this.finishReason;
        break;
      }
      case "error": {
        this.errors.push(short(ev.error ?? ev.part ?? ev, 600));
        break;
      }
      default:
        break;
    }
  }

  /** Заключительное сообщение: текст после последнего вызова инструмента, иначе весь текст. */
  finalMessage() {
    const ids = this._sinceTool.length ? this._sinceTool : this._order;
    return ids.map((id) => this._parts.get(id)).join("\n").trim();
  }
}

/**
 * Запускает opencode и ждёт завершения.
 * @returns {Promise<object>} { ok, code, signal, timedOut, aborted, sessionId, finalMessage, tokens, cost, errors,
 *                              limitHit, stderrTail, logPath, durationMs, toolCalls }
 */
export function runOpencode({ args, cwd, env = process.env, timeoutMs, runId, dataDir, onProgress, progressEveryMs = 20000, signal }) {
  const { cmd, prefix } = opencodeCommand(env);
  const runsDir = path.join(dataDir, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const logPath = path.join(runsDir, `${runId}.ndjson`);
  const log = fs.createWriteStream(logPath);
  const state = new RunState();
  const started = Date.now();

  return new Promise((resolve) => {
    const child = spawn(cmd, [...prefix, ...args], {
      cwd,
      env: childEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let buf = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let reportedAction = null;
    let spawnError = null;

    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* уже завершён */
        }
      }
    };
    const stop = () => {
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 5000).unref();
    };

    const timer = timeoutMs ? setTimeout(() => ((timedOut = true), stop()), timeoutMs) : null;
    const beat = setInterval(() => {
      const secs = Math.round((Date.now() - started) / 1000);
      const action = state.lastAction;
      onProgress?.(`${secs}s${action ? `: ${action}` : ": working"}${action === reportedAction ? " (still running)" : ""}`);
      reportedAction = action;
    }, progressEveryMs);
    beat.unref();
    const onAbort = () => ((aborted = true), stop());
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const feed = (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        log.write(`${line}\n`);
        try {
          state.ingest(JSON.parse(line));
        } catch {
          // не JSON (например, служебная строка): в лог уже записали
        }
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", feed);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on("error", (e) => {
      spawnError = e;
    });
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      clearInterval(beat);
      signal?.removeEventListener?.("abort", onAbort);
      if (buf.trim()) feed("\n");
      log.end();
      const finalMessage = state.finalMessage();
      const errors = [...state.errors];
      if (spawnError) errors.push(`не удалось запустить ${cmd}: ${spawnError.message}`);
      const finished = state.finishReason === "stop";
      const ok = code === 0 && !timedOut && !aborted && !spawnError && errors.length === 0 && finished;
      const haystack = `${errors.join("\n")}\n${stderr}\n${ok ? "" : finalMessage}`;
      resolve({
        ok,
        code,
        signal: sig,
        timedOut,
        aborted,
        sessionId: state.sessionId,
        finalMessage,
        tokens: state.tokens,
        cost: state.cost,
        toolCalls: state.toolCalls,
        errors,
        limitHit: !ok && LIMIT_RE.test(haystack),
        stderrTail: stderr.trim(),
        logPath,
        durationMs: Date.now() - started,
      });
    });
  });
}

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/** Сводка изменений в рабочем дереве (для ответа Claude). null, если не git-репозиторий. */
export async function changeSummary(cwd) {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside === null) return null;
  const status = ((await git(cwd, ["status", "--short"])) || "").trim().split("\n").filter(Boolean);
  let stat = await git(cwd, ["diff", "HEAD", "--stat"]);
  if (stat === null) stat = (await git(cwd, ["diff", "--stat"])) ?? "";
  return { status: status.slice(0, 40), statusTruncated: Math.max(0, status.length - 40), stat: stat.trim() };
}

/** Отпечаток рабочего дерева: чтобы убедиться, что проверяющий ничего не изменил. */
export async function treeFingerprint(cwd) {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside === null) return null;
  const h = crypto.createHash("sha1");
  h.update((await git(cwd, ["status", "--porcelain"])) || "");
  h.update((await git(cwd, ["diff", "HEAD"])) ?? (await git(cwd, ["diff"])) ?? "");
  const others = ((await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])) || "").split("\0").filter(Boolean);
  for (const f of others.slice(0, 500)) {
    try {
      const st = fs.statSync(path.join(cwd, f));
      h.update(`${f}:${st.size}:${st.mtimeMs}`);
    } catch {
      h.update(`${f}:gone`);
    }
  }
  return h.digest("hex");
}

export function tail(text, lines = 60) {
  return String(text).split("\n").slice(-lines).join("\n");
}

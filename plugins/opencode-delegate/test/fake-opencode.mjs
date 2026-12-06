// Фейковый `opencode` для тестов: OCD_OPENCODE_BIN=<этот файл>. Поведение задаётся переменными FAKE_*.
//   FAKE_SCENARIO: ok (по умолчанию) | limit (opencode-go/* падает с 429) | slow | fail
//   FAKE_VERDICT:  pass | fail — ответ агента claude-reviewer
//   FAKE_REVIEWER_WRITES=1 — проверяющий «нарушает» read-only и пишет файл
//   FAKE_LOG: файл, куда дописывается JSON-строка на каждый вызов `run`
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const sub = argv[0];

if (sub === "models") {
  process.stdout.write(fs.readFileSync(process.env.FAKE_MODELS_FILE || path.join(here, "fixtures/opencode-models.txt"), "utf8"));
  process.exit(0);
}

if (sub !== "run") {
  process.stderr.write(`fake-opencode: unsupported ${sub}\n`);
  process.exit(64);
}

const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const agent = flag("--agent");
const model = flag("-m");
const session = flag("--session");
const prompt = argv[argv.length - 1];

if (process.env.FAKE_LOG) {
  fs.appendFileSync(
    process.env.FAKE_LOG,
    `${JSON.stringify({ argv, agent, model, session, cwd: process.cwd(), leaked: ["DSLAB_API_KEY", "ANTHROPIC_API_KEY", "GITHUB_TOKEN"].filter((k) => process.env[k]), hasOpencodeEnv: !!process.env.OPENCODE_TEST })}\n`,
  );
}

const sid = session || `ses_fake${process.pid}`;
const emit = (type, part = {}, extra = {}) => process.stdout.write(`${JSON.stringify({ type, timestamp: Date.now(), sessionID: sid, part, ...extra })}\n`);
const scenario = process.env.FAKE_SCENARIO || "ok";

emit("step_start", { type: "step-start", id: "p1" });

if (scenario === "limit" && String(model).startsWith("opencode-go/")) {
  process.stdout.write(`${JSON.stringify({ type: "error", sessionID: sid, error: { name: "APIError", message: "429: Go usage limit reached, resets in 4h" } })}\n`);
  process.exit(1);
}
if (scenario === "fail") {
  process.stderr.write("fake-opencode: boom\n");
  process.exit(2);
}

emit("tool_use", { type: "tool", id: "c1", tool: "shell", state: { status: "completed", input: { command: "echo hi" }, output: "hi\n" } });

if (scenario === "slow") {
  setTimeout(() => process.exit(0), 30_000);
  process.on("SIGTERM", () => process.exit(143));
} else {
  if (agent === "claude-worker") fs.writeFileSync(path.join(process.cwd(), "fake-change.txt"), `written by ${model}\n`);
  if (agent === "claude-reviewer" && process.env.FAKE_REVIEWER_WRITES === "1") fs.writeFileSync(path.join(process.cwd(), "reviewer-was-here.txt"), "x\n");
  if (process.env.FAKE_DELAY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY_MS)));
  let text = `done by ${agent} on ${model}`;
  if (process.env.FAKE_BIG) text += `\n${Array.from({ length: Number(process.env.FAKE_BIG) }, (_, i) => `line ${i}`).join("\n")}\nEND-OF-REPORT`;
  if (agent === "claude-reviewer") text = process.env.FAKE_VERDICT === "fail" ? "VERDICT: fail\nsrc/a.go:10 — empty input not handled — panic" : "VERDICT: pass\nran go test, all green";
  emit("text", { type: "text", id: "p2", text });
  emit("step_finish", { type: "step-finish", id: "p3", reason: "stop", cost: 0, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 0 } } }, {});
  void prompt;
  process.exit(0);
}

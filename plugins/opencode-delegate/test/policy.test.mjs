import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  resolveModel,
  parseInstalled,
  pickEffort,
  modelArg,
  diffGoCatalog,
  PolicyError,
} from "../server/policy.mjs";
import { loadConfig, DEFAULTS } from "../server/config.mjs";

const load = (n) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const go = () => load("go-models.json").data;
const zen = () => load("zen-models.json").data;
const installed = () => parseInstalled(fs.readFileSync(new URL("./fixtures/opencode-models.txt", import.meta.url), "utf8"));
const cfg = (over = {}) => ({ ...DEFAULTS, ...over });
const base = (over = {}) => ({ model: DEFAULTS.model, installed: installed(), go: go(), zen: zen(), cfg: cfg(), env: {}, ...over });

test("по умолчанию: Go с ревизией 1017, запасной вариант — free с той же ревизией", () => {
  const r = resolveModel(base());
  assert.equal(r.primary.ref, "opencode-go/deepseek-v4.1-flash");
  assert.equal(r.primary.canonical_id, "deepseek/deepseek-v4.1-flash-1017");
  assert.equal(r.fallback.ref, "opencode/deepseek-v4.1-flash-free");
  assert.equal(r.fallback.canonical_id, "deepseek/deepseek-v4.1-flash-1017");
  assert.deepEqual(r.primary.efforts, ["low", "high", "max"]);
});

test("dslab и любой другой сторонний провайдер отклоняются жёстко", () => {
  for (const m of ["dslab/deepseek-v4.1-flash", "dslab/deepseek-v4.1-flash-1017", "openrouter/foo/bar", "dslab/kimi-k3.1-pro"]) {
    assert.throws(
      () => resolveModel(base({ model: m })),
      (e) => e instanceof PolicyError && e.code === "forbidden_provider",
      m,
    );
  }
});

test("даже если dslab единственный, где модель установлена, он не выбирается", () => {
  const only = new Set(["dslab/deepseek-v4.1-flash-1017"]);
  assert.throws(() => resolveModel(base({ installed: only })), (e) => e instanceof PolicyError);
});

test("Go не установлен → бесплатная модель той же ревизии", () => {
  const noGo = new Set([...installed()].filter((m) => !m.startsWith("opencode-go/")));
  const r = resolveModel(base({ installed: noGo }));
  assert.equal(r.primary.ref, "opencode/deepseek-v4.1-flash-free");
  assert.equal(r.primary.source, "free");
  assert.equal(r.fallback, null);
  assert.ok(r.notes.length >= 1);
});

test("forceNoGo (тестовый флаг) работает как отсутствие Go", () => {
  const r = resolveModel(base({ forceNoGo: true }));
  assert.equal(r.primary.ref, "opencode/deepseek-v4.1-flash-free");
});

test("fallback_to_free=false убирает запасной вариант", () => {
  const r = resolveModel(base({ cfg: cfg({ fallback_to_free: false }) }));
  assert.equal(r.fallback, null);
});

test("имя в Go переехало на другую ревизию: не подменяем молча, берём free той же ревизии", () => {
  const g = go();
  g.find((m) => m.id === "deepseek-v4.1-flash").canonical_id = "deepseek/deepseek-v4.1-flash-1101";
  const r = resolveModel(base({ go: g }));
  assert.equal(r.primary.ref, "opencode/deepseek-v4.1-flash-free");
  assert.equal(r.primary.canonical_id, "deepseek/deepseek-v4.1-flash-1017");
  assert.match(r.notes.join(" "), /1017/);
});

test("ревизии нет нигде → ошибка с подсказкой про похожие ревизии", () => {
  const g = go();
  g.find((m) => m.id === "deepseek-v4.1-flash").canonical_id = "deepseek/deepseek-v4.1-flash-1101";
  const z = zen().filter((m) => m.id !== "deepseek-v4.1-flash-free");
  assert.throws(
    () => resolveModel(base({ go: g, zen: z })),
    (e) => e instanceof PolicyError && e.code === "unknown_model" && /1101/.test(e.message) && /opencode-go\/deepseek-v4\.1-flash/.test(e.message),
  );
});

test("переключение на другую ревизию настройкой model", () => {
  const g = go();
  g.push({
    id: "deepseek-v4.5-flash",
    canonical_id: "deepseek/deepseek-v4.5-flash",
    type: "chat",
    family: "deepseek-flash",
    capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
    go: { training: false, zdr: true },
  });
  const inst = installed();
  inst.add("opencode-go/deepseek-v4.5-flash");
  const r = resolveModel(base({ go: g, installed: inst, model: "deepseek/deepseek-v4.5-flash" }));
  assert.equal(r.primary.ref, "opencode-go/deepseek-v4.5-flash");
  assert.equal(r.fallback, null); // free-двойника у новой модели нет
});

test("платные модели Zen недопустимы ни по canonical_id, ни по ссылке", () => {
  assert.throws(() => resolveModel(base({ model: "opencode/claude-fable-5" })), (e) => e.code === "paid");
  assert.throws(() => resolveModel(base({ model: "opencode/jev-1.13" })), (e) => e.code === "paid"); // цена входа 0.042
  assert.throws(() => resolveModel(base({ model: "anthropic/claude-fable-5" })), (e) => e instanceof PolicyError && e.code === "unavailable");
});

test("модели, обучающиеся на запросах, отсекаются, пока не включён allow_training_models", () => {
  assert.throws(() => resolveModel(base({ model: "opencode-go/beam-contributor" })), (e) => e.code === "training");
  assert.throws(() => resolveModel(base({ model: "reflection/beam-1.0-501b-a23b" })), (e) => e instanceof PolicyError);
  const r = resolveModel(base({ model: "opencode-go/beam-contributor", cfg: cfg({ allow_training_models: true }) }));
  assert.equal(r.primary.ref, "opencode-go/beam-contributor");
  assert.equal(r.primary.training, true);
});

test("бесплатные модели вне списка «не обучается» закрыты, кроме OCD_FREE_NO_TRAIN", () => {
  assert.throws(() => resolveModel(base({ model: "opencode/flint-40b-free" })), (e) => e.code === "training");
  const r = resolveModel(base({ model: "opencode/flint-40b-free", env: { OCD_FREE_NO_TRAIN: "flint-40b-free" } }));
  assert.equal(r.primary.ref, "opencode/flint-40b-free");
  const ok = resolveModel(base({ model: "opencode/hy4-flash-free" }));
  assert.equal(ok.primary.source, "free");
});

test("короткое имя из каталога Go приводится к ревизии", () => {
  const r = resolveModel(base({ model: "deepseek-v4.1-flash" }));
  assert.equal(r.primary.canonical_id, "deepseek/deepseek-v4.1-flash-1017");
  assert.equal(r.primary.ref, "opencode-go/deepseek-v4.1-flash");
});

test("неизвестная модель → понятная ошибка", () => {
  assert.throws(() => resolveModel(base({ model: "nonexistent-model" })), (e) => e.code === "unknown_model");
  assert.throws(() => resolveModel(base({ model: "" })), (e) => e.code === "no_model");
});

test("pickEffort: точное совпадение, ближайший, при равенстве — выше, модели без effort", () => {
  assert.deepEqual(pickEffort("high", ["low", "high", "max"]), { effort: "high", adjusted: false, requested: "high" });
  assert.equal(pickEffort("max", ["none", "high"]).effort, "high");
  assert.equal(pickEffort("max", ["none", "high"]).adjusted, true);
  assert.equal(pickEffort("medium", ["low", "high", "max"]).effort, "high"); // low и high равноудалены → выше
  assert.equal(pickEffort("xhigh", ["low", "high", "max"]).effort, "max");
  assert.equal(pickEffort("high", null).effort, null);
  assert.throws(() => pickEffort("turbo", ["low"]), (e) => e.code === "bad_effort");
});

test("modelArg добавляет вариант через #", () => {
  const r = resolveModel(base());
  assert.equal(modelArg(r.primary, "high"), "opencode-go/deepseek-v4.1-flash#high");
  assert.equal(modelArg(r.primary, null), "opencode-go/deepseek-v4.1-flash");
});

test("diffGoCatalog: только новые, без обучающих и не-чатов, та же линейка первой", () => {
  const g = go();
  const prev = g.map((m) => m.id);
  g.push(
    { id: "glm-6", canonical_id: "zhipuai/glm-6", type: "chat", family: "glm", go: { training: false } },
    { id: "deepseek-v4.5-flash", canonical_id: "deepseek/deepseek-v4.5-flash", type: "chat", family: "deepseek-flash", go: { training: false } },
    { id: "new-contrib", type: "chat", go: { training: true } },
    { id: "new-embed", type: "embedding", go: { training: false } },
  );
  const out = diffGoCatalog(prev, g, { currentFamily: "deepseek-flash" });
  assert.deepEqual(out.map((m) => m.id), ["deepseek-v4.5-flash", "glm-6"]);
  assert.equal(out[0].sameFamily, true);
  assert.deepEqual(diffGoCatalog(null, g), []);
});

test("parseInstalled берёт только строки вида provider/model", () => {
  const s = parseInstalled("opencode-go/a\nnoise line\n\ndslab/b\n  opencode/c-free  \n");
  assert.deepEqual([...s].sort(), ["dslab/b", "opencode-go/a", "opencode/c-free"]);
});

test("loadConfig: дефолты, env, пустые и нераскрытые значения игнорируются", () => {
  assert.deepEqual(loadConfig({}), DEFAULTS);
  const c = loadConfig({
    OCD_MODEL: "deepseek/deepseek-v4.5-flash",
    OCD_BUILD_EFFORT: "max",
    OCD_FALLBACK_TO_FREE: "false",
    OCD_MAX_MINUTES: "5",
    OCD_MAX_PARALLEL: "abc",
    OCD_VERIFY_EFFORT: "",
    OCD_EXPLORE_EFFORT: "${user_config.explore_effort}",
  });
  assert.equal(c.model, "deepseek/deepseek-v4.5-flash");
  assert.equal(c.build_effort, "max");
  assert.equal(c.fallback_to_free, false);
  assert.equal(c.max_minutes, 5);
  assert.equal(c.max_parallel, DEFAULTS.max_parallel);
  assert.equal(c.verify_effort, "high");
  assert.equal(c.explore_effort, "low");
});

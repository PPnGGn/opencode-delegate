// Настройки плагина: аргумент вызова → env OCD_* (из userConfig или MCP-конфига клиента) → дефолты.
import os from "node:os";
import path from "node:path";

export const DEFAULTS = Object.freeze({
  model: "deepseek/deepseek-v4.1-flash-1017",
  build_effort: "high",
  explore_effort: "low",
  verify_effort: "high",
  critical_build_effort: "max",
  verify_model: "",
  fallback_to_free: true,
  allow_training_models: false,
  max_minutes: 30,
  max_parallel: 10,
  max_report_chars: 40000, // отчёт исполнителя возвращается целиком; предохранитель только от гигантских выводов
});

const NUMBER_KEYS = new Set(["max_minutes", "max_parallel", "max_report_chars"]);
const BOOL_KEYS = new Set(["fallback_to_free", "allow_training_models"]);

function parseBool(v, fallback) {
  const s = String(v).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(s)) return true;
  if (["false", "0", "no", "off"].includes(s)) return false;
  return fallback;
}

/** Читает OCD_<KEY> из env. Пустые значения и нераскрытые «${...}» считаются неуказанными. */
export function loadConfig(env = process.env) {
  const cfg = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    const raw = env[`OCD_${key.toUpperCase()}`];
    if (raw === undefined) continue;
    const v = String(raw).trim();
    if (v === "" || v.startsWith("${")) continue;
    if (BOOL_KEYS.has(key)) cfg[key] = parseBool(v, DEFAULTS[key]);
    else if (NUMBER_KEYS.has(key)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) cfg[key] = n;
    } else cfg[key] = v;
  }
  return cfg;
}

/** Каталог для кэша каталогов моделей, логов запусков и снимка «виденных» моделей. */
export function dataDir(env = process.env) {
  const raw = env.OCD_DATA_DIR;
  if (raw && !raw.startsWith("${")) return raw;
  const base = env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "opencode-delegate");
}

/** Каталог агентов OpenCode, куда сервер кладёт своих агентов. */
export function opencodeAgentsDir(env = process.env) {
  if (env.OCD_OPENCODE_CONFIG_DIR) return path.join(env.OCD_OPENCODE_CONFIG_DIR, "agents");
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode", "agents");
}

// Каталоги моделей Go и Zen (кэш 6 часов), список установленных моделей (`opencode models`), снимок «виденных» моделей Go.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { opencodeCommand } from "./runner.mjs";
import { parseInstalled, diffGoCatalog } from "./policy.mjs";

export const GO_URL = "https://opencode.ai/inference/go/v1/models";
export const ZEN_URL = "https://opencode.ai/zen/v1/models";
const TTL_MS = 6 * 60 * 60 * 1000;
const INSTALLED_TTL_MS = 10 * 60 * 1000;

async function readSource(src, fetchImpl) {
  if (src.startsWith("/")) return JSON.parse(await fs.promises.readFile(src, "utf8"));
  const res = await fetchImpl(src, { signal: AbortSignal.timeout(10000), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function createCatalog({ env = process.env, dataDir, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const goSrc = env.OCD_GO_URL || GO_URL;
  const zenSrc = env.OCD_ZEN_URL || ZEN_URL;
  let installedMemo = null;

  async function cached(name, src, warnings) {
    const file = path.join(dataDir, name);
    let fresh = false;
    try {
      fresh = now() - fs.statSync(file).mtimeMs < TTL_MS;
    } catch {
      /* нет кэша */
    }
    if (fresh) {
      try {
        return JSON.parse(fs.readFileSync(file, "utf8")).data ?? [];
      } catch {
        /* битый кэш: пробуем сеть */
      }
    }
    try {
      const json = await readSource(src, fetchImpl);
      const data = json.data ?? json;
      fs.writeFileSync(file, JSON.stringify({ data }));
      return data;
    } catch (e) {
      try {
        const stale = JSON.parse(fs.readFileSync(file, "utf8")).data ?? [];
        warnings.push(`каталог ${name}: не удалось обновить (${e.message}), использован кэш`);
        return stale;
      } catch {
        warnings.push(`каталог ${name}: недоступен (${e.message})`);
        return [];
      }
    }
  }

  function runModels() {
    const { cmd, prefix } = opencodeCommand(env);
    return new Promise((resolve) => {
      execFile(cmd, [...prefix, "models"], { timeout: 30000, env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
    });
  }

  async function installed(warnings) {
    if (installedMemo && now() - installedMemo.at < INSTALLED_TTL_MS && installedMemo.set) return installedMemo.set;
    const out = await runModels();
    if (out === null) {
      warnings.push("`opencode models` не отработал: доверяю каталогам без проверки установки");
      return installedMemo?.set ?? null;
    }
    const set = parseInstalled(out);
    installedMemo = { at: now(), set };
    return set;
  }

  return {
    async load() {
      const warnings = [];
      const [go, zen, inst] = await Promise.all([cached("go-models.json", goSrc, warnings), cached("zen-models.json", zenSrc, warnings), installed(warnings)]);
      if (go.length === 0 && zen.length === 0) throw new Error(`Каталоги моделей недоступны: ${warnings.join("; ")}`);
      return { go, zen, installed: inst, warnings };
    },

    /** Новые модели Go с прошлого раза (один раз): обновляет снимок. */
    takeNewModels(go, { currentFamily, allowTraining } = {}) {
      if (!go.length) return [];
      const file = path.join(dataDir, "seen-go.json");
      let prev = null;
      try {
        prev = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        /* первый запуск */
      }
      const diff = diffGoCatalog(prev, go, { currentFamily, allowTraining });
      fs.writeFileSync(file, JSON.stringify(go.map((m) => m.id)));
      return diff;
    },
  };
}

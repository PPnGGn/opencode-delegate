// Политика выбора модели. Чистые функции: каталоги и список установленных моделей приходят снаружи.
//
// Жёсткие правила:
//  1. Разрешены только opencode-go/* (подписка Go) и бесплатные opencode/* (нулевая цена в каталоге Zen).
//     Любой другой провайдер (dslab, anthropic, ...) отклоняется всегда, настройкой это не отключается.
//  2. Модель задаётся точной ревизией (canonical_id). Плагин никогда не подменяет ревизию другой.
//  3. Go → бесплатная модель той же ревизии. Модели, обучающиеся на запросах, отсекаются по умолчанию.

export const ALLOWED_PROVIDERS = Object.freeze(["opencode-go", "opencode"]);
export const EFFORT_ORDER = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Бесплатные модели Zen, про которые известно, что они не обучаются на запросах.
// Для других free-моделей каталог признака не даёт, поэтому они закрыты, пока не включён allow_training_models
// или id не добавлен в OCD_FREE_NO_TRAIN (через запятую).
export const FREE_NO_TRAINING = Object.freeze(["deepseek-v4.1-flash-free", "hy4-flash-free", "subq-savant-1.4-free"]);

export class PolicyError extends Error {
  constructor(message, code = "policy") {
    super(message);
    this.name = "PolicyError";
    this.code = code;
  }
}

export function parseInstalled(text) {
  const out = new Set();
  for (const line of String(text || "").split("\n")) {
    const s = line.trim();
    if (/^[A-Za-z0-9_.-]+\/\S+$/.test(s)) out.add(s);
  }
  return out;
}

export function efforts(entry) {
  const e = entry?.capabilities?.reasoning?.effort;
  return Array.isArray(e) && e.length ? e : null;
}

export function isFree(entry) {
  const t = entry?.cost?.text;
  return !!t && t.input?.price === 0 && t.output?.price === 0;
}

function extraNoTrain(env) {
  return new Set(
    String(env?.OCD_FREE_NO_TRAIN || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function candidate(source, entry, canonical) {
  const provider = source === "go" ? "opencode-go" : "opencode";
  return {
    source, // "go" | "free"
    provider,
    id: entry.id,
    ref: `${provider}/${entry.id}`,
    canonical_id: canonical ?? entry.canonical_id ?? null,
    efforts: efforts(entry),
    training: source === "go" ? entry.go?.training === true : false,
  };
}

/**
 * @param {object} p
 * @param {string} p.model        canonical_id, либо opencode-go/<id>, либо opencode/<id>, либо короткое имя из каталога
 * @param {Set<string>|null} p.installed  вывод `opencode models`; null/пусто = неизвестно, доверяем каталогам
 * @param {object[]} p.go         data[] каталога Go
 * @param {object[]} p.zen        data[] каталога Zen
 * @param {object} p.cfg
 * @param {object} [p.env]
 * @param {boolean} [p.forceNoGo] тестовый флаг (OCD_FORCE_NO_GO=1)
 * @returns {{primary: object, fallback: object|null, canonical: string|null, notes: string[]}}
 */
export function resolveModel({ model, installed, go = [], zen = [], cfg, env = process.env, forceNoGo = false }) {
  const want = String(model || "").trim();
  if (!want) throw new PolicyError("Модель не указана.", "no_model");
  const known = installed && installed.size > 0 ? installed : null;
  const allowTraining = !!cfg?.allow_training_models;
  const noTrain = new Set([...FREE_NO_TRAINING, ...extraNoTrain(env)]);
  const notes = [];

  const goInstalled = (id) => !known || known.has(`opencode-go/${id}`);
  const zenInstalled = (id) => !known || known.has(`opencode/${id}`);
  const goEntryOk = (e) => !forceNoGo && goInstalled(e.id) && (allowTraining || e.go?.training !== true);
  const zenEntryOk = (e) =>
    isFree(e) && zenInstalled(e.id) && (allowTraining || noTrain.has(e.id));

  // 1. Явный провайдер.
  if (want.startsWith("opencode-go/")) {
    const id = want.slice("opencode-go/".length);
    const e = go.find((m) => m.id === id);
    if (!e) throw new PolicyError(`Модели ${want} нет в каталоге Go.`, "unknown_model");
    if (forceNoGo || !goInstalled(id)) throw new PolicyError(`Модель ${want} недоступна (Go не подключён?).`, "unavailable");
    if (!allowTraining && e.go?.training === true)
      throw new PolicyError(`Модель ${want} обучается на запросах. Включите allow_training_models, если это допустимо.`, "training");
    const primary = candidate("go", e);
    return { primary, fallback: findFreeTwin(primary.canonical_id, zen, zenEntryOk, cfg), canonical: primary.canonical_id, notes };
  }
  if (want.startsWith("opencode/")) {
    const id = want.slice("opencode/".length);
    const e = zen.find((m) => m.id === id);
    if (!e) throw new PolicyError(`Модели ${want} нет в каталоге Zen.`, "unknown_model");
    if (!isFree(e))
      throw new PolicyError(`Модель ${want} платная в Zen: она списывала бы кредиты консоли. Разрешены только бесплатные.`, "paid");
    if (!zenEntryOk(e))
      throw new PolicyError(
        `Бесплатная модель ${want} не входит в список «не обучается на запросах». Добавьте её id в OCD_FREE_NO_TRAIN или включите allow_training_models.`,
        "training",
      );
    return { primary: candidate("free", e), fallback: null, canonical: e.canonical_id ?? null, notes };
  }

  // 2. canonical_id или короткое имя из каталога.
  let canonical = null;
  const byCanonical = [...go, ...zen].find((m) => m.canonical_id === want);
  if (byCanonical) canonical = want;
  else if (!want.includes("/")) {
    const g = go.find((m) => m.id === want);
    const z = zen.find((m) => m.id === want);
    if (g?.canonical_id) canonical = g.canonical_id;
    else if (z?.canonical_id) canonical = z.canonical_id;
    else if (g) return resolveModel({ model: `opencode-go/${g.id}`, installed, go, zen, cfg, env, forceNoGo });
    else if (z) return resolveModel({ model: `opencode/${z.id}`, installed, go, zen, cfg, env, forceNoGo });
  }

  if (!canonical) {
    const provider = want.includes("/") ? want.split("/")[0] : null;
    if (provider && !isCanonicalVendor(provider, go, zen)) {
      throw new PolicyError(
        `Провайдер «${provider}» запрещён политикой плагина: разрешены только opencode-go/* (подписка Go) и бесплатные opencode/*. ` +
          `Платные сторонние провайдеры (например dslab) не используются, чтобы не тратить API-токены при действующей подписке.`,
        "forbidden_provider",
      );
    }
    throw new PolicyError(`Не нашёл модель «${want}» ни в каталоге Go, ни в бесплатных моделях Zen.${hints(want, go, zen)}`, "unknown_model");
  }

  const goEntry = go.find((m) => m.canonical_id === canonical && goEntryOk(m));
  const zenEntry = zen.find((m) => m.canonical_id === canonical && zenEntryOk(m));

  if (goEntry) {
    const primary = candidate("go", goEntry, canonical);
    return { primary, fallback: findFreeTwin(canonical, zen, zenEntryOk, cfg), canonical, notes };
  }
  if (zenEntry) {
    const goButBlocked = go.find((m) => m.canonical_id === canonical);
    if (goButBlocked) notes.push(`Go-вариант ${`opencode-go/${goButBlocked.id}`} недоступен или отключён, использована бесплатная модель той же ревизии.`);
    else notes.push(`В Go нет ревизии ${canonical}, использована бесплатная модель той же ревизии.`);
    return { primary: candidate("free", zenEntry, canonical), fallback: null, canonical, notes };
  }

  const blocked = [...go, ...zen].filter((m) => m.canonical_id === canonical);
  if (blocked.length) {
    const why = blocked
      .map((m) => (m.go ? `opencode-go/${m.id}${m.go.training ? " (обучается на запросах)" : ""}` : `opencode/${m.id}${isFree(m) ? "" : " (платная)"}`))
      .join(", ");
    throw new PolicyError(`Ревизия ${canonical} есть только в недоступных вариантах: ${why}.`, "unavailable");
  }
  throw new PolicyError(`Ревизии ${canonical} нет ни в Go, ни среди бесплатных моделей Zen.${hints(canonical, go, zen)}`, "unknown_model");
}

function isCanonicalVendor(vendor, go, zen) {
  return [...go, ...zen].some((m) => typeof m.canonical_id === "string" && m.canonical_id.startsWith(`${vendor}/`));
}

function findFreeTwin(canonical, zen, ok, cfg) {
  if (!canonical || cfg?.fallback_to_free === false) return null;
  const e = zen.find((m) => m.canonical_id === canonical && ok(m));
  return e ? candidate("free", e, canonical) : null;
}

/** Похожие ревизии из каталогов, чтобы ошибка сразу подсказывала, что вписать в настройку model. */
export function hints(want, go, zen) {
  const stem = String(want).replace(/-\d{4}$/, "").toLowerCase();
  const tail = stem.split("/").pop();
  const rows = [];
  for (const m of go) {
    if (m.canonical_id && (m.canonical_id.toLowerCase().startsWith(stem) || m.canonical_id.toLowerCase().includes(tail)))
      rows.push(`${m.canonical_id} (opencode-go/${m.id})`);
  }
  for (const m of zen) {
    if (isFree(m) && m.canonical_id && (m.canonical_id.toLowerCase().startsWith(stem) || m.canonical_id.toLowerCase().includes(tail)))
      rows.push(`${m.canonical_id} (opencode/${m.id})`);
  }
  const uniq = [...new Set(rows)].slice(0, 6);
  return uniq.length ? `\nПохожие ревизии: ${uniq.join("; ")}. Если нужна новая, поменяйте настройку model.` : "";
}

/** Ближайший поддерживаемый effort. При равенстве расстояния берём более высокий (качество важнее). */
export function pickEffort(requested, supported) {
  if (!supported || supported.length === 0) return { effort: null, adjusted: !!requested && requested !== "none", requested };
  if (!requested) return { effort: null, adjusted: false, requested };
  if (supported.includes(requested)) return { effort: requested, adjusted: false, requested };
  const rank = (e) => EFFORT_ORDER.indexOf(e);
  const r = rank(requested);
  if (r < 0) throw new PolicyError(`Неизвестный effort «${requested}». Допустимо: ${EFFORT_ORDER.join(", ")}.`, "bad_effort");
  let best = null;
  for (const s of supported) {
    const d = Math.abs(rank(s) - r);
    if (best === null || d < best.d || (d === best.d && rank(s) > rank(best.s))) best = { s, d };
  }
  return { effort: best.s, adjusted: true, requested };
}

export function modelArg(cand, effort) {
  return effort ? `${cand.ref}#${effort}` : cand.ref;
}

/**
 * Новые модели Go с прошлого снимка. Возвращает те, что можно использовать без обучения на запросах;
 * модели из той же линейки, что и текущая, идут первыми.
 */
export function diffGoCatalog(prevIds, go, { currentFamily, allowTraining = false } = {}) {
  if (!prevIds) return [];
  const prev = new Set(prevIds);
  return go
    .filter((m) => !prev.has(m.id) && (m.type === undefined || m.type === "chat") && (allowTraining || m.go?.training !== true))
    .map((m) => ({ id: m.id, canonical_id: m.canonical_id ?? null, family: m.family ?? null, sameFamily: !!currentFamily && m.family === currentFamily }))
    .sort((a, b) => Number(b.sameFamily) - Number(a.sameFamily));
}

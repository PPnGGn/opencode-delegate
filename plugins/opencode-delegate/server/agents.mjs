// Установка агентов OpenCode (opencode-agents/*.md → ~/.config/opencode/agents/).
// Файл помечается маркером с хэшем содержимого. Чужие файлы с тем же именем (без маркера) не трогаем.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MARKER_RE = /<!-- ocd-managed:[0-9a-f]{12} -->/;

export function installAgents({ srcDir, destDir }) {
  const result = { installed: [], unchanged: [], skipped: [], errors: [] };
  let files = [];
  try {
    files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".md"));
  } catch (e) {
    result.errors.push(`${srcDir}: ${e.message}`);
    return result;
  }
  try {
    fs.mkdirSync(destDir, { recursive: true });
  } catch (e) {
    result.errors.push(`${destDir}: ${e.message}`);
    return result;
  }
  for (const f of files) {
    try {
      const body = fs.readFileSync(path.join(srcDir, f), "utf8").trimEnd();
      const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 12);
      const content = `${body}\n\n<!-- ocd-managed:${hash} -->\n`;
      const dest = path.join(destDir, f);
      if (fs.existsSync(dest)) {
        const cur = fs.readFileSync(dest, "utf8");
        if (!MARKER_RE.test(cur)) {
          result.skipped.push(f);
          continue;
        }
        if (cur === content) {
          result.unchanged.push(f);
          continue;
        }
      }
      fs.writeFileSync(dest, content);
      result.installed.push(f);
    } catch (e) {
      result.errors.push(`${f}: ${e.message}`);
    }
  }
  return result;
}

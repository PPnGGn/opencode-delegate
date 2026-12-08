# opencode-delegate

A Claude Code plugin that lets Claude hand work to [OpenCode](https://opencode.ai) instead of spawning a Claude subagent. The executor is **DeepSeek V4.1 Flash, revision 1017**, taken from your **OpenCode Go** subscription, or its free twin if you have no Go. It never falls back to a third-party API provider, so no API tokens are spent while a subscription exists.

Delegation starts only when you type `/opencode-delegate:delegate`: the skill is closed to model invocation, and the server instructions tell Claude not to call the tools on its own.

- `delegate_task` — `build`: writes code, runs tests, leaves changes uncommitted. `background: true` returns a `job_id` at once; collect the report with `get_result`, so several builds can run concurrently.
- `delegate_readonly` — `explore` (read-only investigation) and `verify` (independent review). Marked read-only for MCP clients, so Claude Code runs several calls from one message **in parallel**.
- Reports come back in full (up to 40 000 characters, `OCD_MAX_REPORT_CHARS`).
- Effort: `high` by default (`low` for explore). Claude raises it to `max` for hard problems.
- `criticality: "critical"` — builds at `max`, then an independent review at `high` in a fresh session by a read-only agent. For security, keys, VPN routing, user data, money, irreversible migrations.
- `list_models`, `get_run_log` — see what will run, and what an executor actually did.

## Model policy (hard rules)

1. Only `opencode-go/*` (subscription) and **zero-cost** `opencode/*` models. `dslab/*`, `anthropic/*` and any other provider are refused, even if requested.
2. The model is pinned by **revision** (`canonical_id`, default `deepseek/deepseek-v4.1-flash-1017`), not by alias. If Go moves an alias to another revision, the plugin does not silently switch.
3. Go first; if Go is not connected, the free model with the same revision. On a Go limit it retries once on the free twin (`fallback_to_free`).
4. Models that train on your requests are excluded unless `allow_training_models` is on.

Not covered: if **Extra Usage** is enabled in your OpenCode console, Go may bill credits after the limit. Keep it off.

## Install (Claude Code ≥ 2.1.271, Node ≥ 20, OpenCode logged in to Go)

```bash
claude plugin marketplace add PPnGGn/opencode-delegate
claude plugin install opencode-delegate@opencode-delegate
```

Settings are in `/config` → plugin → opencode-delegate.

## Switch to a newer model — no plugin update

When e.g. `deepseek/deepseek-v4.5-flash` appears in Go, change one setting (`/config`, or from a shell with Claude Code ≥ 2.1.285):

```bash
echo '{"model":"deepseek/deepseek-v4.5-flash"}' | claude plugin configure opencode-delegate@opencode-delegate --values-stdin
```

Call `list_models` to see exact ids; the plugin also notes new Go models in results. To go back, run the same command with the old id.

## Update the plugin (after pushing changes to GitHub)

```bash
claude plugin marketplace update opencode-delegate && claude plugin update opencode-delegate@opencode-delegate
```

Settings are kept. The plugin sets no `version`, so every new commit counts as an update.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `model` | `deepseek/deepseek-v4.1-flash-1017` | pinned revision |
| `build_effort` / `explore_effort` / `verify_effort` | `high` / `low` / `high` | reasoning effort |
| `critical_build_effort` | `max` | build effort in critical mode |
| `verify_model` | empty | reviewer model (empty = same) |
| `fallback_to_free` | `true` | retry on the free twin at the Go limit |
| `allow_training_models` | `false` | allow models that train on requests |
| `max_minutes` / `max_parallel` | `30` / `10` | per-run limit / concurrent runs |

Other MCP clients (Antigravity, Codex, …) run `node plugins/opencode-delegate/server/index.mjs` with the same settings as env vars `OCD_MODEL`, `OCD_BUILD_EFFORT`, `OCD_EXPLORE_EFFORT`, `OCD_VERIFY_EFFORT`, `OCD_CRITICAL_BUILD_EFFORT`, `OCD_VERIFY_MODEL`, `OCD_FALLBACK_TO_FREE`, `OCD_ALLOW_TRAINING_MODELS`, `OCD_MAX_MINUTES`, `OCD_MAX_PARALLEL`. Optional: `OCD_FREE_NO_TRAIN` (comma-separated free model ids you trust), `OCD_DATA_DIR`.

## Executor safety

On start the server installs three OpenCode agents into `~/.config/opencode/agents/` (`claude-worker`, `claude-reviewer`, `claude-explorer`; files you wrote yourself under those names are never overwritten). Runs use `--auto`, so the agents carry explicit denies: no `git commit/push/merge/rebase/pull/reset --hard/checkout/stash`, no `sudo/ssh`, no reading `.env`/`.pem`/`.key`/SSH keys, no access outside the project, no web tools, no code-mode `execute`. The reviewer cannot edit, and the server checks that the working tree did not change during a review. API keys and tokens are stripped from the executor's environment. Your own global OpenCode permissions still apply on top.

## Development

```bash
npm test
```

Tests use a fake `opencode` (`OCD_OPENCODE_BIN`) and recorded catalogs; no network or subscription needed.

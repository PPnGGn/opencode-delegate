---
name: delegate
description: Hand routine implementation, test writing, refactoring, repository investigation, or an independent review of finished changes to a cheaper OpenCode executor (DeepSeek V4.1 Flash via the Go subscription) with the delegate_task tool, instead of spawning a Claude subagent. Use proactively, without being asked, whenever the work is an investigation across several files, platforms, modules or repositories ("how is X built", "what is this project", "where is Y used", "survey", "overview"), a review of a finished diff, or bounded implementation with a clear definition of done. Also when the user says "delegate", "hand it to opencode", "use deepseek".
---

# Delegating to OpenCode

`delegate_task` runs an executor in OpenCode on the model configured in the plugin (default: DeepSeek V4.1 Flash revision 1017, from the Go subscription, falling back to the free model of the same revision). It never uses a third-party API provider. The executor does **not** see this conversation.

## What to delegate, what not to

Delegate when the work is bounded and checkable: implement a function or feature from a clear spec, write or fix tests, mechanical refactors, a build-and-fix loop, "find where X happens and report", an independent review of a finished diff.

Keep it yourself when it needs this conversation's context, a design decision, interaction with the user, privileged or release/signing commands, secrets, or physical devices. Do not delegate the final judgement: the executor's report is a claim.

## Pick the call

| Situation | Call |
|---|---|
| Normal implementation, tests, refactor | `mode: build` (effort defaults to high) |
| Hard bug, race, concurrency, protocol or parser work, or a high attempt already failed | `mode: build, effort: max` |
| A mistake would be expensive: security, crypto, keys and tokens, VPN routing, kill switch, DNS or traffic leaks, user data and privacy, money, auth, irreversible migrations | `mode: build, criticality: critical` (builds at max, then an independent high-effort review in a fresh session) |
| Understand code, find usages, trace a flow, survey several areas | `delegate_readonly` (mode explore, effort low) |
| Second opinion on changes that already exist (yours or someone else's) | `delegate_readonly` with `mode: verify` |
| Normal task but you want a cheap safety net | `delegate_task`, `verify: true` |

Max is not "better by default": it burns the Go allowance faster, is slower, and long reasoning can loop. Use it when the problem earns it.

Always pass `cwd` (absolute project root).

## Running several tasks at once

- **Read-only work** (survey several repos, platforms or modules): send all `delegate_readonly` calls in ONE message. Claude Code runs them in parallel (the plugin's own limit is `max_parallel`, the rest queue). Calls to `delegate_task` are executed one after another by Claude Code, so do not use it for fan-out.
- **Parallel builds**: call `delegate_task` with `background: true` once per task (each returns a `job_id` immediately), then collect the reports with `get_result(job_id, wait_seconds)`, several in one message. Builds share one working tree, so give them disjoint files. If they could collide, run them with `worktree` or sequentially.
- A background job is lost if the Claude Code session ends; do not start one you cannot wait for.

## Write a self-contained brief (English)

```
Goal: <one sentence, observable outcome>
Context: <what exists, why; relevant constraints>
Files: <exact paths to read/change; what NOT to touch>
Contract: <signatures, behavior, edge cases, error handling>
Done when: <exact build/test commands that must pass>
Out of scope: <things not to do>
```

Put exact paths in `files`. Do not paste secrets. Keep it under ~2500 tokens.

## After the call

1. Read `needs_attention` and the ATTENTION list first. A `VERDICT: fail` means go through every listed defect (`path:line`) and decide: fix it yourself, send a follow-up with `session_id`, or reject the finding with a reason.
2. Read the real diff (`git diff`, new files) and run the checks yourself. Never report success from the executor's text alone.
3. Follow-up instructions go into the same session via `session_id` (warm cache, cheaper). Start a fresh session for a new stage.
4. Check the Notes: they say when the free fallback was used, when effort was adjusted, and when new Go models appeared.
5. If the run timed out or hit a limit, use `get_run_log` to see how far it got before deciding what to redo.
6. Changes are left uncommitted. Committing is the user's decision.

## Models

`list_models` shows what will actually run and the allowed alternatives. To use a newer model the user changes the plugin setting `model` (a canonical id such as `deepseek/deepseek-v4.5-flash`); no plugin update is needed. If you notice a newer same-family model in the Notes, tell the user, do not switch on your own.

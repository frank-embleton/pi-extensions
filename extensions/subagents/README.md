# Pi Subagents MVP

A minimal Pi extension that lets the main agent spawn background Pi worker sessions and exchange messages with them.

## Tools

### `spawn_worker`

Spawns a background worker agent.

Parameters:

- `task` — focused task for the worker
- `context` — optional design/background context from the main thread
- `name` — optional human-readable worker name
- `tools` — optional list of enabled tool names; defaults to `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, and `message_main_thread`
- `model` — optional worker model as `provider/model-id`; defaults to the parent thread's current model
- `thinkingLevel` — optional worker thinking level: `off`, `low`, `medium`, or `high`

By default, the worker inherits the parent session's current model and thinking level.

Model selection is unrestricted: workers may use any registered model. The five models below are recommendations, not an allowlist; the configured mode presets do not limit worker model selection.

Unless another provider is explicitly specified, GPT/OpenAI model names refer to the `openai-codex` provider and Claude model names refer to `doppelclaude`, not `openai` or `anthropic`. Always pass the full `provider/model-id` when selecting a worker model. Use an explicitly requested provider as stated.

Recommended models:

- `openai-codex/gpt-6.2-sol` — default implementation worker
- `doppelclaude/claude-opus-5-5` — long-running implementation or an alternative approach
- `openai-codex/gpt-6.2-astra` — difficult correctness, bugs, and reverse engineering
- `doppelclaude/claude-fable-5-2` — design and simplification
- `openai-codex/gpt-6.1-terra` — visual reasoning, browser interaction, and UI verification
- When uncertain, inherit the parent model; briefly explain deliberate changes

The tool result includes the full worker request JSON, including the resolved model, thinking level, tools, and exact kickoff prompt sent to the worker.

Thinking-level guidance for the main agent:

- `off` — mechanical, simple lookup, formatting, or low-risk file inspection tasks
- `low` — straightforward exploration or tasks needing modest reasoning
- `medium` — default for implementation and visual/browser work
- `high` — hard debugging, design review, security/concurrency concerns, or tasks where the worker needs to reason deeply

### Oracle second opinions

`spawn_oracle` starts a read-only, high-thinking worker for an independent second opinion. Its required `mode` selects the model and default review guidance:

- `design` — Fable 5.2 (`doppelclaude/claude-fable-5-2`): simplification, clearer interfaces, less state and code, and removing unnecessary abstractions, fallbacks, and compatibility shims while preserving required behavior.
- `correctness` — Astra 6.2 (`openai-codex/gpt-6.2-astra`): correctness, bugs, edge cases, concurrency, and reverse engineering. Findings should cite evidence, distinguish confirmed defects from hypotheses, and suggest reproductions or tests.

The Oracle is a reference agent: it reviews and advises, never implements. It has `read`, `grep`, `find`, `ls`, `oracle_git`, and `message_main_thread`, but no `bash`, `edit`, `write`, or test runner. Fixes, builds, tests, and other validation belong to the main agent.

`oracle_git` accepts an absolute `cwd`, an `operation` (`diff`, `log`, `show`, or `status`), an optional `revision` (ref/object/range), and optional `paths`. It invokes Git directly without a shell or arbitrary flags, disables external diff/textconv and filesystem-monitor helpers, and avoids optional Git locks. It cannot commit, checkout, fetch, or apply changes. Output is limited to 50 KB / 2,000 lines, and history to 30 entries; narrow paths or revision ranges when needed.

The Oracle shares the local filesystem and starts in the parent's working directory; it does not inherit the parent's conversation or remote host access. For code reviews, callers should supply:

- The absolute local worktree path and exact base/head refs or comparison command (for example, `git -C /path/to/worktree diff origin/staging...HEAD`).
- The review scope, relevant constraints, and any observed failures.
- The exact diff and relevant file contents when the repository is not accessible locally; a summary of changes is not sufficient review evidence.

The Oracle is instructed to inspect the actual diff and relevant call paths, request missing evidence through `message_main_thread`, and state its review coverage and limitations rather than imply a complete review from incomplete evidence.

Callers can replace the mode's default guidance with the optional `instructions` parameter; tool-use, read-only, and evidence requirements are always included.

The result is a regular `worker-N` id, so Oracle reviews use the standard worker tools:

- `send_to_worker` — send the Oracle a follow-up
- `worker_status` — inspect its status
- `peek_worker` — inspect its recent transcript
- `abort_worker` — stop it

The Oracle should only be spawned when the user explicitly requests it or asks for an independent second opinion.

### `send_to_worker`

Sends a follow-up message to an existing worker. After sending, do not poll `worker_status` in a loop; continue other work or end the turn and wait for automatic delivery.

Parameters:

- `worker_id` — id returned by `spawn_worker`, e.g. `worker-1`
- `message` — message/instructions to send

### `worker_status`

Shows status for all workers or one worker.

Parameters:

- `worker_id` — optional worker id. If omitted, all workers are listed.

Status includes current state, current tool, last event, last activity, last message, and error if any.

### `peek_worker`

Shows recent event/transcript log entries for a worker.

Parameters:

- `worker_id` — id returned by `spawn_worker`
- `limit` — optional number of recent log entries; defaults to 50, max 200

### `abort_worker`

Aborts a running worker.

Parameters:

- `worker_id` — id returned by `spawn_worker`

## Worker tool

Each worker gets one extra tool:

### `message_main_thread`

The worker calls this to send a message back to the main thread. The extension injects it into the active main Pi session as a steering user message. If the main agent is streaming, the message is delivered after its current tool batch, before the next model call.

Worker messages are push-based. `worker_status` is for occasional inspection, not polling; repeated status calls can keep the main agent busy and should not be used to wait for a response.

## Worker indicator

While workers are active, a compact `⚙ N workers running` indicator is right-aligned on the directory/branch line, directly above Pi's model name. It updates as workers start, finish, fail, stall, or are aborted, and disappears when none remain.

The footer's `$… total` combines recorded usage costs from the main session and all workers and Oracles started since the extension loaded, including finished workers. The token counters and context meter still describe only the main session. Worker costs are not carried across reloads or included in Pi's native `/session` statistics. The total uses Pi's recorded costs, which may be estimates rather than billed amounts.

In a Rex pane, the extension reports a plain working status without a message while any background worker is active or stalled, even if the main Pi thread is idle or done. The report clears when the last worker stops or the session shuts down. No additional panes are created.

## Command

### `/workers`

Lists currently known workers with status, current tool, last event, and last activity.

### `/worker <worker-id>`

Shows the most recent log entries for a worker.

## Install/test

Run the worker lifecycle, reference-agent, and Git-inspection regression tests from the repository root (Node 24+):

```bash
node --experimental-vm-modules --test extensions/subagents/index.test.mjs
```

These tests use stubbed Pi sessions and a temporary Git repository; they make no model calls.

Run Pi with the extension directly:

```bash
pi -e ./extensions/subagents/index.ts
```

Or copy/symlink this directory into an auto-discovered extension location:

```bash
ln -s "$PWD/extensions/subagents" ~/.pi/agent/extensions/subagents
pi
```

Then ask the main agent to spawn a worker for a focused task.

## Notes

There is no worker persistence across reloads. Use `/workers`, `/worker`, `worker_status`, or `peek_worker` for details beyond the activity indicators. Workers are disposed when the main Pi session shuts down.

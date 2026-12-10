# @jianbinwei0-blip/pi-tasks

A [pi](https://pi.dev) extension that brings **Claude Code-style task tracking and coordination** to pi. Track multi-step work with structured tasks, dependency management, and a persistent visual widget.

> **Status:** Early release.

<img width="600" alt="pi-tasks screenshot" src="https://github.com/jianbinwei0-blip/pi-tasks/raw/master/media/screenshot.png" />

https://github.com/user-attachments/assets/1d0ee87a-e0a5-4bfa-a9b9-2f9144cb905b



## Features

- **7 LLM-callable tools** — `TaskCreate`, `TaskList`, `TaskGet`, `TaskUpdate`, `TaskOutput`, `TaskStop`, `TaskExecute` — matching Claude Code's exact tool specs and descriptions
- **Persistent widget** — live task list above the editor with hierarchy-aware status summaries, `✔`/`◼`/`◻` status icons, task numbers (`#1`, `#2`, …), strikethrough for completed tasks, star spinner (`✳✽`) for active tasks with elapsed and measured work time, input/output and total token counts, cache hit ratio, measured output-token rate, and per-task model cost
- **System-reminder injection** — periodic `<system-reminder>` nudges injected into the upcoming LLM request (via the `context` hook, transient and never persisted) when task tools haven't been used recently (matches Claude Code's behavior exactly)
- **Prompt task creation modes** — choose model-discretionary task creation, manual-only task tracking, or required model-owned task creation for every user prompt
- **Prompt-scoped subtasks** — in `always` mode, extra tasks created for a complex prompt are nested under its prompt task as `#13.1`, `#13.2`, and so on instead of consuming `#14`, `#15`, …
- **Prompt guidelines** — workflow contract encoded in tool descriptions, nudging the LLM at the point of tool use
- **Dependency management** — bidirectional `blocks`/`blockedBy` relationships with warnings for cycles, self-deps, and dangling references
- **Shared task lists** — multiple pi sessions can share a file-backed task list for agent team coordination
- **File locking** — concurrent access is safe when multiple sessions share a task list
- **Background process tracking** — track spawned processes with output buffering, blocking wait, and graceful stop
- **Subagent integration** — tasks with `agentType` can be executed as subagents via `TaskExecute` (requires [@tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents)). Auto-cascade mode flows through the task DAG automatically when enabled.

## Install

Install this repository directly from GitHub:

```bash
pi install https://github.com/jianbinwei0-blip/pi-tasks
```

Equivalent Git shorthand:

```bash
pi install git:github.com/jianbinwei0-blip/pi-tasks
```

Or load directly for development:

```bash
pi -e ./src/index.ts
```

## Widget

The extension renders a persistent widget above the editor:

```
● 1 active task · 4 subtasks (1 running, 3 blocked)
  ✳ #1 Building the time machine… (13:48:35 Δ2:55 ⚙︎ 2:45 · ↑23.4k ↓3.5k Σ3.3M ⨀99.3% · ≈41.8 t/s · $1.88)
    ✳ #1.1 Acquiring plutonium… (13:50:27 Δ1:03 ⚙︎ 1:03 · ↑4.1k ↓1.2k Σ87.6k ⨀94.8% · ≈38.0 t/s · $0.03)
    ◻ #1.2 Design the flux capacitor › blocked by #1.1
    ◻ #1.3 Install flux capacitor in DeLorean › blocked by #1.1
    ◻ #1.4 Test time travel at 88 mph › blocked by #1.2, #1.3
```

| Icon | Meaning |
|------|---------|
| `✔` | Completed (strikethrough + dim) |
| `◼` | In progress but not currently executing; `Waiting for input` appears only for a blocking prompt |
| `◻` | Pending |
| `✳`/`✽` | Animated star spinner — actively executing task (shows `activeForm` text, elapsed time, input/output and total token counts, cache hit ratio, measured output-token rate, and model cost when available) |

The header summarizes all retained tasks **plus completed-task history**, including hidden rows and automatically cleared completions. Top-level tasks are separate from subtasks so an active parent roll-up is not double-counted as additional subtask execution. Top-level `in_progress` tasks are **active**, subtask `in_progress` tasks are **running**, and pending work is split into **ready** and **blocked** using its unresolved dependencies. Nested subtasks count individually; display limits, sort order, automatic cleanup, and reloads do not erase completed totals. Once every row is automatically cleared, the progress header remains visible by itself.

Rows stay grouped beneath their parent in every sort mode, with two more spaces of indentation per nesting level. The configured sort order applies to top-level tasks and siblings within each branch. Display limits select rows by the configured sort priority before grouping; every stored ancestor of a selected row is also shown, even if this exceeds `maxVisible`. The `… and N more` indicator counts only rows actually hidden. If a parent has been deleted, its remaining branch is displayed at the top level rather than beneath an unrelated task.

Widget stats use 24-hour clock times and compact stopwatch durations. Open tasks show `start Δelapsed ⚙︎ work`; completed tasks keep the end time (`14:02:10 → 14:03:30 Δ1:20 ⚙︎ 0:30`). The token group keeps `↑` input, `↓` output, `Σ` total, and `⨀` task-wide cache hit ratio together; `t/s` uses only output tokens with matching model timing. `≈` marks a client estimate; `*` means only part of the displayed output could be timed. Every decimal token statistic uses one digit after the decimal point, while whole compact counts omit `.0` (for example, `↑392.2k ↓120k Σ144.0M`). Model costs are rounded to cents and always use two decimal places.

The one-column `⚙︎` marks measured wall-clock work. On Pi 0.84.4 or newer, the foreground clock runs while Pi works on tracked tasks, including automatic retries, and stops at final settlement. A blocking input dialog pauses work and shows `Waiting for input` until it closes. An ordinary pause between prompts stops work without that label. Elapsed time keeps ticking either way. Historical tasks without observations omit the work clock; time offline is not assigned to work or input wait. Neither `Δ` nor `⚙︎` is used to calculate token speed.

Total tokens use Pi's provider-reported `usage.totalTokens`, which includes input, output, cache-read, and cache-write tokens. Component-aware records without that field sum all four categories; legacy records fall back to input + output. Million-scale widget totals are rounded to one decimal place, while the tool views retain their labeled `tok`/`tok/s` format. Cache hit ratio follows Pi's formula: cache-read tokens divided by all prompt tokens (input + cache-read + cache-write), and appears once the provider reports cache activity.

### What the token rate measures

For each finished assistant response, the extension uses the best timing it can match to reported **output** tokens. Input and cache tokens are never in the numerator.

1. **Provider decode time** (e.g. `40.0 t/s`). On Pi 0.99+ the raw stream can expose llama.cpp prediction time, Ollama evaluation time, or Groq completion time. The provider's decode count must match the response's final output count.
2. **Observed stream** (`≈`). When output deltas carry increasing token counts up to the final count, only the **additional** tokens and the time between those observations count. A text chunk is not assumed to be one token.
3. **Model request** (`≈`). Otherwise use Pi's assistant response duration or an observed request boundary. This includes prompt processing, hidden reasoning, network latency, and any queue/retry time **inside that request**. Timing visible text alone can wildly overstate speed when reasoning is hidden or output is buffered.

The rate updates at assistant message end, **before** tools run. A response that closes a task still counts toward it; one that opens a task is not charged retroactively. For example, 200 output tokens decoded in 4 seconds show `50.0 t/s`; a subsequent 60-second build does not change it. If those 4 seconds were measured around the request instead, it shows `≈50.0 t/s`. Untimed responses and old task records retain their usage but supply neither tokens nor seconds to the rate. If nothing was timed, no rate is shown. When coverage is partial, the widget adds `*` and the task tools show the timed/total output counts.

### Parent totals and usage attribution

Parent rows in the widget, `TaskList`, `TaskGet`, and `/tasks` picker include their own recorded usage **plus every stored descendant**, including hidden, completed, and nested subtasks. Tokens and costs are summed; cache hit ratios and token rates are recomputed from the combined counters (timed output divided by the sum of its matched seconds for throughput), not averaged from displayed percentages or rates. Wall-clock start/end times remain the parent's own execution window. Work time includes measured foreground spans and tracked background agents from launch through completion. Overlapping work counts only once within that window, and input-wait time is counted only while no part of that task tree is working. Parent and child rows are inclusive views of the same work—do not add both together to calculate a session total.

New foreground usage is allocated once to active leaf tasks (tasks without an active foreground descendant). If several leaves are active, they split tokens, cost, and active agent time equally, with integer token remainders assigned in task-ID order. The response's measured seconds follow its timed tokens, so siblings never multiply the measured duration. This is an allocation rule, not inference about which task an assistant message addressed. Ancestors receive that usage through the rollup rather than a second copy. Background-agent tasks are not charged foreground usage; their separately recorded `metadata.executionStats` contributes to the rollup. Usage from untracked agents is not collected automatically, so missing subagent counters do not mean the work was free.

Stored `metadata.executionStats` remains task-local; rollups are never written back over those counters. New counters carry `usageAttribution: "exclusive"`. Existing counters are preserved: older versions copied foreground usage into every active row, and those records lack the provenance needed to remove historical duplication safely. Parent reports combining multiple non-empty legacy records display **`legacy overlap possible`**; their totals sum the stored records and may be inflated. Resuming a legacy task does not retroactively mark its old usage as exclusive.

### Widget display settings

How tasks are sorted and how many are shown can be configured via `/tasks` → Settings (project override) or JSON files. Parent/child grouping is always applied.

| Setting | Values | Default | Behaviour |
|---------|--------|---------|-----------|
| `sortOrder` | `id` / `status` / `recent` / `oldest` | `id` | Orders top-level tasks and siblings: `id` = creation order; `status` = completed → in-progress → pending; `recent`/`oldest` = by last-updated time |
| `maxVisible` | `5`–`100` | `10` | Targets how many task lines the widget shows (ignored for display when `showAll` is on) and sets the cleanup limit for `autoClearCompleted: "oldest"`; may be exceeded to show ancestors, or to keep every unfinished task visible with `status` + `top` |
| `showAll` | `true` / `false` | `false` | When `true`, every task is shown regardless of `maxVisible` |
| `hiddenAt` | `bottom` / `top` | `bottom` | Which end of the sorted selection to hide and where the aggregate `… and N more` indicator appears. With `sortOrder: status`, `top` folds only completed tasks and keeps every unfinished task visible |

> Note: the widget's `status` selection priority is completed-first, which is the reverse of the `TaskList` tool's pending-first order. Rows are then grouped under their parents. If unfinished work alone exceeds `maxVisible` with `hiddenAt: top`, the widget exceeds that target rather than hiding unfinished tasks. Ancestors needed by visible rows remain shown in every mode.

## Tools

### `TaskCreate`

Create a structured task. Used proactively for complex multi-step work.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `subject` | string | yes | Brief imperative title |
| `description` | string | yes | Detailed context and acceptance criteria |
| `activeForm` | string | no | Present continuous form for spinner (e.g., "Running tests") |
| `agentType` | string | no | Agent type for subagent execution (e.g., `"general-purpose"`, `"Explore"`) |
| `metadata` | object | no | Arbitrary key-value pairs |

```
→ Task #1 created successfully: Fix authentication bug
```

In `taskCreationMode: "always"`, the first task created (or existing task moved to `in_progress`) becomes the current prompt's parent. Additional `TaskCreate` calls during that prompt are automatic subtasks:

```
→ Task #13 created successfully: Build authentication flow
→ Subtask #13.1 created under #13: Implement token validation
→ Subtask #13.2 created under #13: Add authentication tests
```

Use the parent for the whole requested outcome, not just the first phase. The next user prompt starts a new top-level task (`#14`) unless it reuses an existing task; subtask creation does not consume top-level IDs.

### `TaskList`

List all tasks with status, owner, and blocked-by info.

```
#1 [pending] Fix authentication bug
#2 [in_progress] Write unit tests (agent-1) [$0.01] [81.6k tok] [94.8% cache hit] [6.2 tok/s]
#3 [pending] Update docs [blocked by #1, #2]
```

Sort order: pending first, then in-progress, then completed (each group by ID).

### `TaskGet`

Get full details for a specific task.

```
Task #13.1: Write unit tests
Status: in_progress
Owner: agent-1
Parent: #13
Description: Add tests for the auth module
Blocked by: #13
Blocks: #13.2
```

Shows owner (if set), open (non-completed) dependency edges, execution timing (including measured work and input wait when available), input/output/total tokens, cache hit ratio, measured output-token rate, cost, and non-empty metadata as JSON.

### `TaskUpdate`

Update task fields, status, metadata, and dependencies.

| Parameter | Type | Description |
|-----------|------|-------------|
| `taskId` | string | Task ID (required) |
| `status` | `pending` / `in_progress` / `completed` / `deleted` | New status |
| `subject` | string | New title |
| `description` | string | New description |
| `activeForm` | string | Spinner text |
| `owner` | string | Agent name |
| `metadata` | object | Shallow merge (null values delete keys) |
| `addBlocks` | string[] | Task IDs this task blocks |
| `addBlockedBy` | string[] | Task IDs that block this task |

```
→ Updated task #1 status
→ Updated task #2 owner, status
→ Updated task #3 blocks
→ Updated task #3 blocks (warning: cycle: #3 and #1 block each other)
→ Updated task #1 deleted
```

Setting `status: "deleted"` permanently removes the task.

Dependencies are bidirectional: `addBlocks: ["3"]` on task 1 also adds `blockedBy: ["1"]` to task 3.

### `TaskOutput`

Retrieve output from a background task process.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `task_id` | string | — | Task ID or agent ID (required) |
| `block` | boolean | `true` | Wait for completion |
| `timeout` | number | `30000` | Max wait time in ms (max 600000) |

Both task IDs and agent IDs (including partial prefixes) are accepted — agent IDs are resolved via the internal `agentTaskMap`.

### `TaskStop`

Stop a running background task process. Sends SIGTERM, waits 5 seconds, then SIGKILL. For subagent tasks, sends a stop RPC.

| Parameter | Type | Description |
|-----------|------|-------------|
| `task_id` | string | Task ID or agent ID to stop |

### `TaskExecute`

Execute one or more tasks as background subagents. Requires [@tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents).

| Parameter | Type | Description |
|-----------|------|-------------|
| `task_ids` | string[] | Task IDs to execute (required) |
| `additional_context` | string | Extra context appended to each agent's prompt |
| `model` | string | Model override (e.g., `"sonnet"`, `"haiku"`) |
| `max_turns` | number | Max turns per agent |

Tasks must be `pending`, have `agentType` set, and all `blockedBy` dependencies `completed`. Each task spawns as an independent background subagent.

With **auto-cascade** enabled (via `/tasks` → Settings), completed tasks automatically trigger execution of their unblocked dependents — flowing through the DAG like a build system. Each cascaded agent receives its prerequisites' stored results in the prompt, so it can build directly on what came before without re-fetching.

## Task Lifecycle

```
pending → in_progress → completed
                      → deleted (permanently removed)
```

Tasks are created as `pending`. Mark `in_progress` before starting work, `completed` when done. `deleted` removes entirely — top-level and per-parent subtask IDs never reset while the task store remains intact.

**Complete subtasks before their parent.** A completion request names any unfinished descendants and leaves the task unchanged. Pending (including blocked) and in-progress descendants both count. Finishing the last descendant does not automatically complete the parent; the parent may have work of its own. To add or reopen a subtask, reopen any completed ancestors first (`TaskUpdate` or `/tasks` → Reopen). If an ancestor has already been archived, create a new task instead.

## Prompt Task Creation Modes

`taskCreationMode` controls whether pi-tasks creates prompt-level tasks itself or leaves task creation entirely to the agent/user. Configure it via pi-extmgr package configuration, `/tasks` → Settings (project), `<cwd>/.pi/tasks-config.json`, or `~/.pi/agent/extensions/pi-tasks.json`.

| Mode | Behaviour |
|------|-----------|
| `model` **(default)** | Current behaviour: the agent decides when to call `TaskCreate`; reminder nudges can still appear when existing tasks go stale. |
| `manual` | No prompt-level auto tasks and no reminder injection. Manual `/tasks` actions and task tools remain available. |
| `always` | At every user prompt, inject a strong transient instruction requiring the model to create or update an appropriately titled task with `TaskCreate` / `TaskUpdate`, even for simple/trivial/conversational requests. The instruction overrides the usual "skip trivial tasks" guidance. The first task created or moved to `in_progress` becomes the prompt parent; later `TaskCreate` calls during that prompt become `#parent.1`, `#parent.2`, … subtasks. The next prompt resets the parent and resumes top-level numbering. |

## Dependency Management

- **Bidirectional edges:** `addBlocks`/`addBlockedBy` maintain both sides automatically
- **Dependency warnings:** cycles, self-dependencies, and references to non-existent tasks are stored but produce warnings in the tool response
- **Display-time filtering:** `TaskList` only shows non-completed blockers in `[blocked by ...]`
- **Raw data preserved:** `TaskGet` shows ALL edges, including completed blockers
- **Cleanup on deletion:** removing a task cleans up all edges pointing to it

## Task Storage

Task storage is controlled by the `taskScope` setting (`/tasks` → Settings → Task storage):

| Mode | File | Behaviour |
|------|------|-----------|
| `memory` | *(none)* | In-memory only — tasks lost when session ends |
| `session` **(default)** | `<cwd>/.pi/tasks/tasks-<sessionId>.json` | Per-session file — isolated between sessions, survives resume |
| `project` | `<cwd>/.pi/tasks/tasks.json` | Shared across all sessions in the project |

On new session start, if all persisted tasks are completed their rows are auto-cleared while preserving progress history. On session resume or `/reload`, retained tasks and progress history are shown immediately. When loading an older list, a retained parent marked completed despite unfinished descendants is reopened without changing the descendants or discarding recorded usage. An invalid archived completion count is dropped if there is no parent row to reopen. Initialized stores remain on disk even after an explicit clear: their reset marker prevents old session history from being imported again and preserves ID numbering.

### Auto-clear completed tasks

The `autoClearCompleted` setting controls automatic cleanup of completed tasks:

| Mode | Behaviour |
|------|-----------|
| `never` | Completed tasks stay visible until manually cleared via `/tasks` → Clear completed |
| `on_list_complete` **(default)** | Cleared after all tasks are done and a few idle turns pass |
| `on_task_complete` | Each completed task cleared individually after a few turns |
| `oldest` | When total tasks exceed `maxVisible`, clears only enough of the oldest completed tasks to meet the limit; unfinished tasks are never cleared |

The `on_list_complete` and `on_task_complete` modes use a turn-based delay for non-jarring UX — tasks linger briefly so you see the completion before they disappear. The `oldest` mode applies its size limit immediately.

Automatic cleanup retains completed subtasks while any ancestor remains stored, keeping inclusive statistics intact even when rows are hidden. Eligible ancestors are removed before descendants; a completed parent's statistics do not shrink during its cleanup delay. This can leave more than `maxVisible` task rows stored; display limits still apply independently. Once rows are removed, minimal completion records preserve their **total and done counts**, not their descriptions or execution statistics. These archived records are not included in `… and N more` or restored by `showAll`.

Explicit task deletion removes that task's count as well. **Clear completed** removes retained completed tasks and archived completion counts; **Clear all** resets both tasks and progress history. Neither reset is undone on reload.

For legacy default session stores, startup/resume/reload performs a one-time recovery of missing completions from successful `TaskUpdate` status changes on the active session branch. Later reopening, explicit task-tool deletion, and ID reuse are respected; retained task states take precedence. Missing IDs alone are never assumed completed. Recovery restores **counts only**, not rows or usage statistics. Completions without recorded successful status updates cannot be recovered this way. Project/shared stores and `PI_TASKS` overrides are not backfilled from an individual session's history.

Settings (`taskScope`, `taskCreationMode`, `autoCascade`, `autoClearCompleted`, plus the [widget display settings](#widget-display-settings) `sortOrder` / `maxVisible` / `showAll` / `hiddenAt`) can be set globally in `~/.pi/agent/extensions/pi-tasks.json` and overridden per project via `/tasks` → Settings (saved to `<cwd>/.pi/tasks-config.json`). `taskCreationMode` can also be configured through pi-extmgr's package configuration panel.

### Configuration files

Use global extension config for defaults across projects:

```json
// ~/.pi/agent/extensions/pi-tasks.json
{
  "taskCreationMode": "always",
  "taskScope": "session",
  "autoCascade": false,
  "autoClearCompleted": "on_list_complete",
  "sortOrder": "id",
  "maxVisible": 10,
  "showAll": false,
  "hiddenAt": "bottom"
}
```

Project config at `<cwd>/.pi/tasks-config.json` uses the same shape and overrides the global extension config. For compatibility, `~/.pi/agent/extensions/tasks-config.json` is also read as a legacy global defaults file.

### Override via environment variables

| Variable | Value | Behaviour |
|----------|-------|-----------|
| `PI_TASKS` | `off` | In-memory only (CI/automation) |
| `PI_TASKS` | `sprint-1` | Named shared list at `~/.pi/tasks/sprint-1.json` |
| `PI_TASKS` | `/abs/path/tasks.json` | Explicit absolute file path |
| `PI_TASKS` | `./tasks.json` | Relative path resolved from cwd |
| *(unset)* | | Uses `taskScope` setting (default: `session`) |
| `PI_TASKS_DEBUG` | `1` | Trace RPC communication (request/reply/timeout) and spawn errors to stderr |

Named and explicit paths use a file-locked store with stale-lock detection — safe for multiple pi sessions coordinating on the same task list.

**CI example** (`.envrc`):
```bash
export PI_TASKS=off
```

**Shared team list** (`.envrc`):
```bash
export PI_TASKS=my-project
```

## pi-extmgr Configuration

pi-tasks does not register its own `/extensions` command. When [pi-extmgr](https://www.npmjs.com/package/pi-extmgr) owns `/extensions`, select the pi-tasks package, press `c` to configure it, then set **Prompt task creation** to one of:

- `model` — model decides when task tracking helps
- `manual` — no prompt-level auto tasks or reminder injection
- `always` — require the model to create or update an appropriately titled task for every user prompt, even simple ones

Save in pi-extmgr and reload Pi for package setting changes to take effect. Project-specific `<cwd>/.pi/tasks-config.json` settings still take precedence.

## `/tasks` Command

Interactive menu:

```
Tasks
├─ View all tasks (4)
├─ Create task
├─ Clear completed (1)
├─ Clear all (4)
└─ Settings
```

- **View all tasks** — select a task to see details and take actions (start, complete, reopen, delete)
- **Create task** — input prompts for subject and description
- **Clear completed** — remove all completed tasks
- **Clear all** — remove all tasks regardless of status
- **Settings** — configure task storage, prompt task creation mode, auto-cascade, auto-clear completed tasks, and [widget display](#widget-display-settings) (sort order, max visible, show all, hidden position) — saved to the project `tasks-config.json`

Use pi-extmgr package configuration for package-level `taskCreationMode`; use `/tasks` → Settings for project-specific overrides.

## Cross-extension Communication with [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents)

[`pi-tasks`](https://github.com/jianbinwei0-blip/pi-tasks) communicates with [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) via pi's eventbus using a scoped request/reply RPC protocol. No shared global state — just events.

### Presence Detection

Load order doesn't matter. Two handshake paths ensure detection regardless of which extension loads first:

1. **Ping on init** — [`pi-tasks`](https://github.com/jianbinwei0-blip/pi-tasks) emits `subagents:rpc:ping` with a unique `requestId` and listens for `subagents:rpc:ping:reply:{requestId}`. If [`pi-subagents`](https://github.com/tintinweb/pi-subagents) is already loaded, it replies immediately.
2. **Ready broadcast** — [`pi-subagents`](https://github.com/tintinweb/pi-subagents) emits `subagents:ready` when it initializes. If [`pi-tasks`](https://github.com/jianbinwei0-blip/pi-tasks) loaded first, it picks this up.

```
┌─────────────┐                    ┌──────────────────┐
│  pi-tasks   │                    │  pi-subagents    │
└──────┬──────┘                    └────────┬─────────┘
       │                                    │
       │──── subagents:rpc:ping ───────────▶│
       │◀─── subagents:rpc:ping:reply ──────│
       │                                    │
       │◀─── subagents:ready ───────────────│  (broadcast on init)
       │                                    │
```

### Spawning Subagents

When `TaskExecute` runs, it sends a spawn RPC with a scoped reply channel:

```
pi-tasks                                pi-subagents
   │                                         │
   │── subagents:rpc:spawn ─────────────────▶│  { requestId, type, prompt, options }
   │◀─ subagents:rpc:spawn:reply:{reqId} ───│  { id }  (or { error })
   │                                         │
```

The returned `id` is stored in an in-memory `agentTaskMap` (agentId → taskId) for O(1) completion lookup. A 30-second timeout rejects the Promise if no reply arrives.

### Lifecycle Events

[`pi-subagents`](https://github.com/tintinweb/pi-subagents) emits lifecycle events that [`pi-tasks`](https://github.com/jianbinwei0-blip/pi-tasks) listens to:

| Event | Payload | Action |
|-------|---------|--------|
| `subagents:completed` | `{ id, result? }` | Store the result and stop the run clock. Mark the task `completed` and cascade only if no descendants are unfinished. |
| `subagents:failed` | `{ id, error?, status }` | Revert to `pending` and store errors; an intentional stop retains any partial result and only completes the task if all descendants are finished. |

### Standalone Mode

If [`pi-subagents`](https://github.com/tintinweb/pi-subagents) is not installed, everything works except `TaskExecute`, which returns a friendly message explaining the agent can fall back to plain Agent-tool spawns — with the caveat that pi-tasks won't track those (status stays `pending`, auto-cascade won't fire, `TaskOutput` stays empty). All core task tools (create, list, get, update, dependencies, widget, system-reminder injection) function independently.

## Architecture

```
src/
├── index.ts            # Extension entry: 7 tools + /tasks command + widget + subagent integration
├── types.ts            # Task, TaskStatus, BackgroundProcess types
├── task-store.ts       # File-backed store with CRUD, dependencies, locking
├── output-timing.ts    # Match response timing to output tokens
├── task-stats.ts       # Derived execution statistics such as totals, cache ratio, and output-token rate
├── auto-clear.ts       # Turn-based auto-clearing of completed tasks (AutoClearManager)
├── tasks-config.ts     # Config loading/saving (global defaults + pi-extmgr settings + project tasks-config.json)
├── process-tracker.ts  # Background process output buffering and stop
├── prompt-task-hierarchy.ts  # Tracks each always-mode prompt parent for automatic subtasks
└── ui/
    ├── task-widget.ts  # Persistent widget with status icons and spinner
    └── settings-menu.ts  # /tasks → Settings panel (SettingsList TUI component)
```

## Future Work

- **Background Bash auto-task creation** — Claude Code auto-creates tasks when `Bash` runs with `run_in_background: true`. Pi's bash tool currently lacks a `run_in_background` parameter (only `command` + `timeout`), so there's nothing to hook into. Once pi adds background execution support to its bash tool, we can use the `tool_call` event to detect it and auto-create tasks via `TaskStore`/`ProcessTracker`.

## Development

```bash
npm install
npm run typecheck   # TypeScript validation
npm test            # Run unit tests
```

## License

MIT — originally by [tintinweb](https://github.com/tintinweb), fork maintained at [jianbinwei0-blip/pi-tasks](https://github.com/jianbinwei0-blip/pi-tasks)

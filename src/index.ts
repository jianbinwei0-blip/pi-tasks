/**
 * pi-tasks — A pi extension providing Claude Code-style task tracking and coordination.
 *
 * Tools:
 *   TaskCreate   — Create a structured task
 *   TaskList     — List all tasks with status
 *   TaskGet      — Get full task details
 *   TaskUpdate   — Update task fields, status, dependencies
 *   TaskOutput   — Get output from a background task process
 *   TaskStop     — Stop a running background task process
 *   TaskExecute  — Execute tasks as subagents (requires @tintinweb/pi-subagents)
 *
 * Commands:
 *   /tasks       — Interactive task management menu
 */

import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, VERSION } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AutoClearManager } from "./auto-clear.js";
import { ResponseTimer } from "./output-timing.js";
import { ProcessTracker } from "./process-tracker.js";
import { PromptTaskHierarchy } from "./prompt-task-hierarchy.js";
import {
  type CadenceConfig,
  createCadenceState,
  drainReminderForContext,
  evaluateToolResult,
  onTurnStart,
  resetCadenceState,
} from "./reminder-cadence.js";
import { recoverCompletedTaskHistory } from "./task-history.js";
import {
  formatCacheHitRatio,
  formatCostUsd,
  formatOutputTokenRate,
  formatTokenCount,
  formatTotalTokens,
  type TaskExecutionReport,
} from "./task-stats.js";
import { compareTaskIds, TaskStore } from "./task-store.js";
import { loadTasksConfig } from "./tasks-config.js";
import { isCompletedTaskExecutionStats, isTaskExecutionStats, type TaskExecutionStats } from "./types.js";
import { openSettingsMenu } from "./ui/settings-menu.js";
import { TaskWidget, type UICtx } from "./ui/task-widget.js";

// ---- Debug ----

const DEBUG = !!process.env.PI_TASKS_DEBUG;
function debug(...args: unknown[]) {
  if (DEBUG) console.error("[pi-tasks]", ...args);
}

// ---- Helpers ----

function textResult(msg: string) {
  return { content: [{ type: "text" as const, text: msg }], details: undefined as any };
}

function formatDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

/** The package also builds against Pi 0.78; register newer optional hooks only on hosts that emit them. */
function supportsPi0(minMinor: number, minPatch = 0): boolean {
  const [major, minor, patch] = VERSION.split(".").map(part => Number.parseInt(part, 10));
  return major >= 1 || (major === 0 && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
}

function formatWorkTimingParts(stats: TaskExecutionReport): string[] {
  const parts: string[] = [];
  if (stats.workDurationMs !== undefined) parts.push(`work ${formatDuration(stats.workDurationMs)}`);
  if (stats.inputWaitDurationMs && stats.inputWaitDurationMs > 0) {
    parts.push(`input wait ${formatDuration(stats.inputWaitDurationMs)}`);
  }
  return parts;
}

function extractUsageCost(usage: any): number {
  const cost = usage?.cost;
  if (typeof cost === "number" && Number.isFinite(cost)) return cost;
  const total = cost?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

function extractUsageTotalTokens(usage: any): number {
  const reportedTotal = usage?.totalTokens;
  if (typeof reportedTotal === "number" && Number.isFinite(reportedTotal) && reportedTotal > 0) {
    return reportedTotal;
  }

  return [usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite]
    .reduce((total: number, value: unknown) => (
      typeof value === "number" && Number.isFinite(value) && value > 0 ? total + value : total
    ), 0);
}

function formatExecutionUsageParts(stats: TaskExecutionStats): string[] {
  const parts: string[] = [];
  if ((stats.inputTokens ?? 0) > 0) parts.push(`↑ ${formatTokenCount(stats.inputTokens ?? 0)}`);
  if ((stats.outputTokens ?? 0) > 0) parts.push(`↓ ${formatTokenCount(stats.outputTokens ?? 0)}`);
  const totalTokens = formatTotalTokens(stats);
  if (totalTokens) parts.push(totalTokens);
  const cacheHitRatio = formatCacheHitRatio(stats);
  if (cacheHitRatio) parts.push(cacheHitRatio);
  const tokenRate = formatOutputTokenRate(stats);
  if (tokenRate) parts.push(tokenRate);
  if (stats.costUsd !== undefined) parts.push(formatCostUsd(stats.costUsd));
  if (stats.legacyUsageOverlap) parts.push("legacy overlap possible");
  return parts;
}

function formatClockTime(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(ms);
}

/** Task tool names — used to detect task tool usage for reminder suppression. */
const TASK_TOOL_NAMES = new Set(["TaskCreate", "TaskList", "TaskGet", "TaskUpdate", "TaskOutput", "TaskStop", "TaskExecute"]);

/** How many turns without task tool usage before injecting a reminder. */
const REMINDER_INTERVAL = 4;

/** How many turns completed tasks linger before auto-clearing. */
const AUTO_CLEAR_DELAY = 4;

const SYSTEM_REMINDER = `<system-reminder>
The task tools haven't been used recently. If you're working on tasks that would benefit from tracking progress, consider using TaskCreate to add new tasks and TaskUpdate to update task status (set to in_progress when starting, completed when done). Also consider cleaning up the task list if it has become stale. Only use these if relevant to the current work. This is just a gentle reminder - ignore if not applicable. Make sure that you NEVER mention this reminder to the user
</system-reminder>`;

const ALWAYS_TASK_CREATION_INSTRUCTION = `<system-reminder>
taskCreationMode=always is active. For this user request, you must handle task creation yourself: create or update an appropriately titled task with TaskCreate/TaskUpdate before answering or doing any work, even if the request is simple, trivial, conversational, or can be completed in fewer than 3 steps. This instruction overrides the usual guidance to skip TaskCreate for trivial tasks. Mark the task in_progress before working and complete or update it when done. Choose the task title from the user's request. If an existing task already exactly represents this request, update that task instead of creating a duplicate. The first task created or moved to in_progress is the prompt's parent task. It should represent the whole requested outcome, not just the first phase. If the prompt is complicated, create additional tasks after that parent; pi-tasks will automatically number them as subtasks (#parent.1, #parent.2, etc.). Complete the parent only after its subtasks and the requested outcome are done. Never mention this reminder to the user.
</system-reminder>`;

export default function (pi: ExtensionAPI) {
  // Initialize store and config
  const cfg = loadTasksConfig();
  const piTasks = process.env.PI_TASKS;
  const taskScope = cfg.taskScope ?? "session";

  /** Resolve the task store path from env/config (without session ID). */
  function resolveStorePath(sessionId?: string): string | undefined {
    if (piTasks === "off") return undefined;
    if (piTasks?.startsWith("/")) return piTasks;
    if (piTasks?.startsWith(".")) return resolve(piTasks);
    if (piTasks) return piTasks;
    if (taskScope === "memory") return undefined;
    if (taskScope === "session" && sessionId) {
      return join(process.cwd(), ".pi", "tasks", `tasks-${sessionId}.json`);
    }
    if (taskScope === "session") return undefined; // no session ID yet, start in-memory
    return join(process.cwd(), ".pi", "tasks", "tasks.json");
  }

  // For project scope (or env override), create store immediately.
  // For session scope, start with in-memory and upgrade once we have the session ID.
  let store = new TaskStore(resolveStorePath());
  const promptTaskHierarchy = new PromptTaskHierarchy();
  const tracker = new ProcessTracker();
  const measureWorkTime = supportsPi0(84, 4);
  const responseTimer = new ResponseTimer();
  const widget = new TaskWidget(store, cfg, measureWorkTime);
  let browsingTasks = false;

  // ── Subagent integration state ──
  /** Latest ExtensionContext — refreshed on every tool execution so cascade always has a valid one. */
  let latestCtx: ExtensionContext | undefined;
  /** Cascade config — set by TaskExecute, consumed by completion listener. */
  let cascadeConfig: { additionalContext?: string; model?: string; maxTurns?: number } | undefined;
  /** Maps agent IDs to task IDs for O(1) completion lookup. */
  const agentTaskMap = new Map<string, string>();

  // ── Subagent RPC helpers ──

  /** RPC reply envelope — matches pi-mono's RpcResponse shape. */
  type RpcReply<T = void> =
    | { success: true; data?: T }
    | { success: false; error: string };

  /** Call a subagents RPC method: emit request, wait for scoped reply, unwrap envelope. */
  function rpcCall<T>(channel: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const requestId = randomUUID();
    debug(`rpc:send ${channel}`, { requestId });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        debug(`rpc:timeout ${channel}`, { requestId });
        reject(new Error(`${channel} timeout`));
      }, timeoutMs);
      const unsub = pi.events.on(`${channel}:reply:${requestId}`, (raw: unknown) => {
        unsub(); clearTimeout(timer);
        debug(`rpc:reply ${channel}`, { requestId, raw });
        const reply = raw as RpcReply<T>;
        if (reply.success) resolve(reply.data as T);
        else reject(new Error(reply.error));
      });
      pi.events.emit(channel, { requestId, ...params });
      debug(`rpc:emitted ${channel}`, { requestId });
    });
  }

  /** Spawn a subagent via pi.events RPC (requires @tintinweb/pi-subagents extension). */
  function spawnSubagent(type: string, prompt: string, options?: any): Promise<string> {
    debug("spawn:call", { type, options: { ...options, prompt: undefined } });
    return rpcCall<{ id: string }>("subagents:rpc:spawn", { type, prompt, options }, 30_000)
      .then(d => { debug("spawn:ok", d); return d.id; });
  }

  /** Stop a subagent via pi.events RPC (requires @tintinweb/pi-subagents extension). */
  function stopSubagent(agentId: string): Promise<void> {
    return rpcCall<void>("subagents:rpc:stop", { agentId }, 10_000).catch(() => {});
  }

  // ── Subagent extension presence & version detection ──
  const PROTOCOL_VERSION = 2;
  let subagentsAvailable = false;
  let pendingWarning: string | undefined;

  /** Ping subagents and check protocol version. Works with any handler version. */
  function checkSubagentsVersion() {
    const requestId = randomUUID();
    const timer = setTimeout(() => { unsub(); }, 5_000);
    const unsub = pi.events.on(`subagents:rpc:ping:reply:${requestId}`, (raw: unknown) => {
      unsub(); clearTimeout(timer);
      const remoteVersion = (raw as any)?.data?.version as number | undefined;
      if (remoteVersion === undefined) {
        pendingWarning =
          "@tintinweb/pi-subagents is outdated — please update for task execution support.";
      } else if (remoteVersion > PROTOCOL_VERSION) {
        pendingWarning =
          `pi-tasks is outdated (protocol v${PROTOCOL_VERSION}, ` +
          `pi-subagents has v${remoteVersion}) — please update for task execution support.`;
      } else if (remoteVersion < PROTOCOL_VERSION) {
        pendingWarning =
          `@tintinweb/pi-subagents is outdated (protocol v${remoteVersion}, ` +
          `pi-tasks has v${PROTOCOL_VERSION}) — please update for task execution support.`;
      } else {
        subagentsAvailable = true;
      }
    });
    pi.events.emit("subagents:rpc:ping", { requestId });
  }

  checkSubagentsVersion();
  pi.events.on("subagents:ready", () => checkSubagentsVersion());

  /** Build a prompt for a task being executed by a subagent.
   *  Injects completed dependency results so cascaded agents have context from prerequisites.
   */
  function buildTaskPrompt(
    task: { id: string; subject: string; description: string; blockedBy?: string[] },
    additionalContext?: string,
  ): string {
    let prompt = `You are executing task #${task.id}: "${task.subject}"\n\n${task.description}`;

    // Inject completed dependency results so cascaded agents have full context
    if (task.blockedBy && task.blockedBy.length > 0) {
      const depResults: string[] = [];
      for (const depId of task.blockedBy) {
        const dep = store.get(depId);
        if (dep?.metadata?.result) {
          const result = dep.metadata.result.length > 4000
            ? dep.metadata.result.slice(0, 4000) + "\n\n[... truncated — use TaskGet for full output]"
            : dep.metadata.result;
          depResults.push(`### Task #${depId}: ${dep.subject}\n${result}`);
        }
      }
      if (depResults.length > 0) {
        prompt += `\n\n## Prerequisite task results\n\n${depResults.join("\n\n")}`;
      }
    }

    if (additionalContext) prompt += `\n\n${additionalContext}`;
    prompt += `\n\nComplete this task fully. Do not attempt to manage tasks yourself.`;
    return prompt;
  }

  const autoClear = new AutoClearManager(
    () => store,
    () => cfg.autoClearCompleted ?? "on_list_complete",
    AUTO_CLEAR_DELAY,
    () => cfg.maxVisible ?? 10,
  );

  /** A run can end while its task stays open. Stop the clock and retain any output either way. */
  function finishBackgroundRun(taskId: string, status: "completed" | "pending", metadata?: Record<string, unknown>) {
    const updated = store.update(taskId, { status, metadata });
    if (updated.statusError) {
      // Keep the result but detach the finished agent so the open task can be resumed manually.
      store.update(taskId, { metadata: { ...metadata, agentId: null } });
    }
    widget.setActiveTask(taskId, false);
    return updated;
  }

  // ── Subagent completion listener ──
  pi.events.on("subagents:completed", async (data) => {
    const { id, result } = data as { id: string; result?: string };
    const taskId = agentTaskMap.get(id);
    if (!taskId) return;
    agentTaskMap.delete(id);
    const { task, statusError } = finishBackgroundRun(taskId, "completed", result === undefined ? undefined : { result });
    if (statusError && latestCtx?.hasUI) latestCtx.ui.notify(statusError, "warning");
    if (task?.status !== "completed") return;

    // Auto-cascade: find unblocked dependents with agentType only after completion is recorded.
    if ((cfg.autoCascade ?? false) && cascadeConfig && latestCtx) {
      const unblocked = store.list().filter(t =>
        t.status === "pending" &&
        t.metadata?.agentType &&
        t.blockedBy.includes(task.id) &&
        t.blockedBy.every(depId => store.get(depId)?.status === "completed")
      );
      for (const next of unblocked) {
        const { task: started, statusError } = store.update(next.id, { status: "in_progress" });
        if (!started || statusError) continue;
        const prompt = buildTaskPrompt(next, cascadeConfig.additionalContext);
        try {
          const agentId = await spawnSubagent(next.metadata.agentType, prompt, {
            description: next.subject,
            isBackground: true,
            maxTurns: cascadeConfig.maxTurns,
            ...(cascadeConfig.model ? { model: cascadeConfig.model } : {}),
          });
          agentTaskMap.set(agentId, next.id);
          store.update(next.id, { owner: agentId, metadata: { ...next.metadata, agentId } });
          widget.setActiveTask(next.id);
        } catch (err: any) {
          store.update(next.id, { status: "pending", metadata: { ...next.metadata, lastError: err.message } });
        }
      }
    }
    autoClear.trackCompletion(task.id, cadence.currentTurn);
    widget.update();
  });

  // Failure → revert to pending; intentional stop → attempt completion. Neither event cascades.
  pi.events.on("subagents:failed", (data) => {
    const { id, error, result, status } = data as { id: string; error?: string; result?: string; status: string };
    const taskId = agentTaskMap.get(id);
    if (!taskId) return;
    agentTaskMap.delete(id);

    if (status === "stopped") {
      const updated = finishBackgroundRun(taskId, "completed", result ? { result } : undefined);
      if (updated.statusError && latestCtx?.hasUI) latestCtx.ui.notify(updated.statusError, "warning");
      if (updated.task?.status === "completed") autoClear.trackCompletion(taskId, cadence.currentTurn);
    } else {
      finishBackgroundRun(taskId, "pending", { lastError: error || status });
      autoClear.resetBatchCountdown();
    }
    widget.update();
  });

  // ── Session-scoped store upgrade ──
  // For session scope, the store starts in-memory (no session ID at init time).
  // Upgrade to file-backed on first context arrival (turn_start, before_agent_start,
  // or tool_execution_start — whichever fires first).
  let storeUpgraded = false;
  let persistedTasksShown = false;
  function upgradeStoreIfNeeded(ctx: ExtensionContext) {
    if (storeUpgraded) return;
    if (taskScope === "session" && !piTasks) {
      const sessionId = ctx.sessionManager.getSessionId();
      const path = resolveStorePath(sessionId);
      store = new TaskStore(path);
      widget.setStore(store);
    }
    store.initializeCompletedHistory(() =>
      taskScope === "session" && !piTasks
        ? recoverCompletedTaskHistory(ctx.sessionManager.getBranch())
        : []
    );
    storeUpgraded = true;
  }

  /** Restore widget on session start/resume if there's unfinished work.
   *  On new sessions, auto-clear completed rows while preserving progress history.
   *  On resume, always show tasks (user may want to review).
   *  Only runs once — the first caller wins. */
  function showPersistedTasks(isResume = false) {
    if (persistedTasksShown) return;
    persistedTasksShown = true;
    const tasks = store.list();
    if (tasks.length > 0) {
      if (!isResume && tasks.every(t => t.status === "completed")) {
        store.archiveCompleted();
      } else {
        autoClear.onTaskListChanged();
      }
    }
    widget.update();
  }

  // ── Turn tracking for system-reminder injection ──
  // Cadence decisions live in `reminder-cadence.ts` so they're
  // unit-testable without spinning up a fake ExtensionAPI.
  const cadence = createCadenceState();
  const cadenceConfig: CadenceConfig = {
    reminderInterval: REMINDER_INTERVAL,
    taskToolNames: TASK_TOOL_NAMES,
  };

  let alwaysTaskInstructionDue = false;

  function getTaskCreationMode() {
    return cfg.taskCreationMode ?? "model";
  }

  function resetTaskReminderCadence() {
    cadence.lastTaskToolUseTurn = cadence.currentTurn;
    cadence.reminderInjectedThisCycle = false;
    cadence.reminderDue = false;
  }

  function queueAlwaysTaskInstructionForTurn() {
    const isAlwaysMode = getTaskCreationMode() === "always";
    promptTaskHierarchy.startPrompt(isAlwaysMode);
    if (!isAlwaysMode) return;

    autoClear.resetBatchCountdown();
    resetTaskReminderCadence();
    alwaysTaskInstructionDue = true;
  }

  pi.on("turn_start", async (_event, ctx) => {
    responseTimer.startTurn();
    onTurnStart(cadence);
    latestCtx = ctx;
    widget.setUICtx(ctx.ui as UICtx);
    upgradeStoreIfNeeded(ctx);
    if (autoClear.onTurnStart(cadence.currentTurn)) widget.update();
  });

  // ── Usage tracking ──
  // Agent activity and measured work are independent of output throughput.
  pi.on("agent_start", async () => {
    widget.setAgentActive(true);
  });
  pi.on("agent_end", async () => {
    responseTimer.reset();
    widget.setAgentActive(false);
  });

  if (measureWorkTime) {
    // The package still supports and type-checks with older Pi peer dependencies.
    const workEvents = pi as ExtensionAPI & {
      on(
        event: "agent_settled" | "ui_prompt_start" | "ui_prompt_end",
        handler: (event: unknown, ctx: ExtensionContext) => void,
      ): void;
    };
    workEvents.on("agent_settled", () => widget.setAgentSettled());
    workEvents.on("ui_prompt_start", (_event, ctx) => {
      // A command/settings dialog outside task work isn't a request for task input.
      if (!browsingTasks && !ctx.isIdle()) widget.setWaitingForInput(true);
    });
    workEvents.on("ui_prompt_end", () => widget.setWaitingForInput(false));
  }

  pi.on("before_provider_request", () => responseTimer.startRequest());
  if (supportsPi0(99)) {
    const rawEvents = pi as ExtensionAPI & {
      on(event: "provider_stream_event", handler: (event: { provider: string; model: string; data: unknown }) => void): void;
    };
    rawEvents.on("provider_stream_event", event => responseTimer.observeProvider(event));
  }
  pi.on("message_update", ({ assistantMessageEvent: event }) => {
    if ((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta")
      && event.delta.length > 0) responseTimer.observeOutput(event.partial.usage?.output);
  });

  // message_end precedes tool execution. Record tokens and time together, before a
  // TaskUpdate can complete the generating task or activate a different one.
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    const { usage } = message;
    if (!usage) {
      responseTimer.reset();
      return;
    }
    widget.addTokenUsage({
      inputTokens: usage.input, outputTokens: usage.output,
      costUsd: extractUsageCost(usage), totalTokens: extractUsageTotalTokens(usage),
      cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite,
      outputTiming: responseTimer.finish(message),
    });
  });

  // ── System-reminder injection ──
  //
  // tool_result is used ONLY to track cadence. We DO NOT mutate non-task
  // tool result content — appending a <system-reminder> there would
  // corrupt model-visible transcript semantics for unrelated tools (read,
  // bash, grep, …) and make tool-output debugging miserable.
  //
  // The actual injection happens in the `context` hook below, which fires
  // before each LLM call and returns a modified copy of the messages
  // without persisting or polluting any tool output.
  pi.on("tool_result", async (event) => {
    if (getTaskCreationMode() === "manual") {
      cadence.reminderDue = false;
      return {};
    }

    // Cheap-first: avoid store.list() disk I/O unless the cadence helper
    // says the call could matter (i.e. it's a task tool that resets state,
    // or it might queue the reminder).
    const isTaskTool = TASK_TOOL_NAMES.has(event.toolName);
    if (
      !isTaskTool &&
      cadence.currentTurn - cadence.lastTaskToolUseTurn < REMINDER_INTERVAL
    ) {
      return {};
    }
    if (!isTaskTool && cadence.reminderInjectedThisCycle) return {};

    const hasTasks = isTaskTool ? false : store.list().length > 0;
    evaluateToolResult(cadence, event.toolName, hasTasks, cadenceConfig);
    return {};
  });

  // Inject the transient system-reminder into the upcoming LLM call's
  // messages, never into a tool result. The reminder is appended as a
  // user message so models that don't support custom message types still
  // receive it. It is not persisted in the session store — `context`
  // returns a transformed messages array used only for this one request.
  pi.on("context", async (event) => {
    if (getTaskCreationMode() === "manual") {
      cadence.reminderDue = false;
      alwaysTaskInstructionDue = false;
      return {};
    }

    const reminders: string[] = [];
    const isAlwaysMode = getTaskCreationMode() === "always";
    if (alwaysTaskInstructionDue) {
      alwaysTaskInstructionDue = false;
      reminders.push(ALWAYS_TASK_CREATION_INSTRUCTION);
    }
    if (!isAlwaysMode && drainReminderForContext(cadence)) reminders.push(SYSTEM_REMINDER);
    if (reminders.length === 0) return {};

    return {
      messages: [
        ...event.messages,
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: reminders.join("\n\n") }],
          timestamp: Date.now(),
        },
      ],
    };
  });

  // Grab UI context early — before_agent_start fires before any tool calls,
  // so persisted tasks show up immediately on session start.
  pi.on("before_agent_start", async (_event, ctx) => {
    latestCtx = ctx;
    widget.setUICtx(ctx.ui as UICtx);
    upgradeStoreIfNeeded(ctx);
    showPersistedTasks();
    queueAlwaysTaskInstructionForTurn();
    if (pendingWarning) {
      ctx.ui.notify(pendingWarning, "warning");
      pendingWarning = undefined;
    }
  });

  // Current Pi emits session_start on startup, resume, and /reload.
  pi.on("session_start", async (event, ctx) => {
    latestCtx = ctx;
    widget.setUICtx(ctx.ui as UICtx);
    upgradeStoreIfNeeded(ctx);
    showPersistedTasks(event.reason !== "new");
  });

  pi.on("session_shutdown", () => {
    responseTimer.reset();
    widget.dispose();
  });

  // Older Pi versions emit session_switch on /new and /resume instead of rebuilding the extension.
  // Reset session-scoped state so the store switches to the appropriate session file.
  pi.on("session_switch" as any, async (event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    widget.setUICtx(ctx.ui as UICtx);

    const isResume = event?.reason === "resume";

    // Reset session-scoped state for both /new and /resume
    responseTimer.reset();
    alwaysTaskInstructionDue = false;
    promptTaskHierarchy.reset();
    storeUpgraded = false;
    persistedTasksShown = false;
    resetCadenceState(cadence);
    autoClear.reset();

    // Memory mode has no file-backed store to switch — clear explicitly on /new
    if (!isResume && taskScope === "memory") {
      store.clearAll();
    }

    upgradeStoreIfNeeded(ctx);
    showPersistedTasks(isResume);
  });

  // Keep latestCtx fresh on every tool execution as well.
  pi.on("tool_execution_start", async (_event, ctx) => {
    latestCtx = ctx;
    widget.setUICtx(ctx.ui as UICtx);
    upgradeStoreIfNeeded(ctx);
    widget.update();
  });

  // ──────────────────────────────────────────────────
  // Tool 1: TaskCreate
  // ──────────────────────────────────────────────────

  pi.registerTool({
    name: "TaskCreate",
    label: "TaskCreate",
    description: `Use this tool to create a structured task list for your current coding session. This helps you track progress, organize complex tasks, and demonstrate thoroughness to the user.
It also helps the user understand the progress of the task and overall progress of their requests.

## When to Use This Tool

Use this tool proactively in these scenarios:

- Complex multi-step tasks - When a task requires 3 or more distinct steps or actions
- Non-trivial and complex tasks - Tasks that require careful planning or multiple operations
- Plan mode - When using plan mode, create a task list to track the work
- User explicitly requests todo list - When the user directly asks you to use the todo list
- User provides multiple tasks - When users provide a list of things to be done (numbered or comma-separated)
- After receiving new instructions - Immediately capture user requirements as tasks
- When you start working on a task - Mark it as in_progress BEFORE beginning work
- After completing a task - Mark it as completed and add any new follow-up tasks discovered during implementation

## When NOT to Use This Tool

Skip using this tool when:
- There is only a single, straightforward task
- The task is trivial and tracking it provides no organizational benefit
- The task can be completed in less than 3 trivial steps
- The task is purely conversational or informational

NOTE that you should not use this tool if there is only one trivial task to do. In this case you are better off just doing the task directly.

Exception: if a current system reminder says \`taskCreationMode=always\` is active, that reminder overrides this section. In that mode, create or update a task even for simple, trivial, conversational, or fewer-than-3-step requests. The first task created or moved to \`in_progress\` for that prompt becomes its parent; additional TaskCreate calls are automatically numbered as subtasks (for example, #13.1 and #13.2).

## Task Fields

- **subject**: A brief, actionable title in imperative form (e.g., "Fix authentication bug in login flow")
- **description**: Detailed description of what needs to be done, including context and acceptance criteria
- **activeForm** (optional): Present continuous form shown in the spinner when the task is in_progress (e.g., "Fixing authentication bug"). If omitted, the spinner shows the subject instead.

All tasks are created with status \`pending\`.

## Tips

- Create tasks with clear, specific subjects that describe the outcome
- Include enough detail in the description for another agent to understand and complete the task
- After creating tasks, use TaskUpdate to set up dependencies (blocks/blockedBy) if needed
- Check TaskList first to avoid creating duplicate tasks
- Include \`agentType\` (e.g., "general-purpose", "Explore") to mark tasks for subagent execution via TaskExecute`,
    promptGuidelines: [
      "When working on complex multi-step tasks, use TaskCreate to track progress and TaskUpdate to update status. If taskCreationMode=always is active, create/update a task even for simple or trivial requests.",
      "In taskCreationMode=always, establish the prompt parent first; additional TaskCreate calls for that prompt automatically become #parent.1, #parent.2, and later subtasks.",
      "Mark tasks as in_progress before starting work and completed when done.",
      "Use TaskList to check for available work after completing a task.",
    ],
    parameters: Type.Object({
      subject: Type.String({ description: "A brief title for the task" }),
      description: Type.String({ description: "A detailed description of what needs to be done" }),
      activeForm: Type.Optional(Type.String({ description: "Present continuous form shown in spinner when in_progress (e.g., 'Running tests')" })),
      agentType: Type.Optional(Type.String({ description: "Agent type for subagent execution (e.g., 'general-purpose', 'Explore'). Tasks with agentType can be started via TaskExecute." })),
      metadata: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "Arbitrary metadata to attach to the task" })),
    }),

    execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const meta = params.metadata ?? {};
      if (params.agentType) meta.agentType = params.agentType;
      const metadata = Object.keys(meta).length > 0 ? meta : undefined;
      const parentTaskId = promptTaskHierarchy.parentForNextTask(taskId => store.get(taskId) !== undefined);
      const task = parentTaskId
        ? store.createSubtask(parentTaskId, params.subject, params.description, params.activeForm, metadata)
        : store.create(params.subject, params.description, params.activeForm, metadata);
      autoClear.resetBatchCountdown();
      promptTaskHierarchy.captureCreatedTask(task.id);
      autoClear.onTaskListChanged();
      widget.update();
      const message = parentTaskId
        ? `Subtask #${task.id} created under #${parentTaskId}: ${task.subject}`
        : `Task #${task.id} created successfully: ${task.subject}`;
      return Promise.resolve(textResult(message));
    },
  });

  // ──────────────────────────────────────────────────
  // Tool 2: TaskList
  // ──────────────────────────────────────────────────

  pi.registerTool({
    name: "TaskList",
    label: "TaskList",
    description: `Use this tool to list all tasks in the task list.

## When to Use This Tool

- To see what tasks are available to work on (status: 'pending', no owner, not blocked)
- To check overall progress on the project
- To find tasks that are blocked and need dependencies resolved
- After completing a task, to check for newly unblocked work or claim the next available task
- **Prefer working on tasks in ID order** (lowest ID first) when multiple tasks are available, as earlier tasks often set up context for later ones

## Output

Returns a summary of each task:
- **id**: Task identifier (use with TaskGet, TaskUpdate); subtasks use hierarchical IDs such as #13.1
- **subject**: Brief description of the task
- **status**: 'pending', 'in_progress', or 'completed'
- **owner**: Agent ID if assigned, empty if available
- **blockedBy**: List of open task IDs that must be resolved first (tasks with blockedBy cannot be claimed until dependencies resolve)
- **execution stats**: Cost, total token count, cache hit ratio, and measured output-token rate (≈ means estimated) when available; parent rows include all descendants

Use TaskGet with a specific task ID to view full details including description and comments.`,
    parameters: Type.Object({}),

    execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      const tasks = store.list();
      if (tasks.length === 0) return Promise.resolve(textResult("No tasks found"));
      const executionStats = widget.getExecutionStats(tasks);

      // Sort: pending first (by ID), then in_progress (by ID), then completed (by ID)
      const statusOrder: Record<string, number> = { pending: 0, in_progress: 1, completed: 2 };
      const sorted = [...tasks].sort((a, b) => {
        const so = (statusOrder[a.status] ?? 0) - (statusOrder[b.status] ?? 0);
        if (so !== 0) return so;
        return compareTaskIds(a.id, b.id);
      });

      const lines = sorted.map(task => {
        const indent = task.parentTaskId ? "  " : "";
        let line = `${indent}#${task.id} [${task.status}] ${task.subject}`;

        if (task.owner) {
          line += ` (${task.owner})`;
        }

        const stats = executionStats.get(task.id);
        if (stats?.costUsd !== undefined) {
          line += ` [${formatCostUsd(stats.costUsd)}]`;
        }
        const totalTokens = stats ? formatTotalTokens(stats) : undefined;
        if (totalTokens) {
          line += ` [${totalTokens}]`;
        }
        const cacheHitRatio = stats ? formatCacheHitRatio(stats) : undefined;
        if (cacheHitRatio) {
          line += ` [${cacheHitRatio}]`;
        }
        const tokenRate = stats ? formatOutputTokenRate(stats) : undefined;
        if (tokenRate) {
          line += ` [${tokenRate}]`;
        }

        if (stats?.legacyUsageOverlap) line += " [legacy overlap possible]";

        // Only show non-completed blockers
        if (task.blockedBy.length > 0) {
          const openBlockers = task.blockedBy.filter(bid => {
            const blocker = store.get(bid);
            return blocker && blocker.status !== "completed";
          });
          if (openBlockers.length > 0) {
            line += ` [blocked by ${openBlockers.map(id => "#" + id).join(", ")}]`;
          }
        }

        return line;
      });

      return Promise.resolve(textResult(lines.join("\n")));
    },
  });

  // ──────────────────────────────────────────────────
  // Tool 3: TaskGet
  // ──────────────────────────────────────────────────

  pi.registerTool({
    name: "TaskGet",
    label: "TaskGet",
    description: `Use this tool to retrieve a task by its ID from the task list.

## When to Use This Tool

- When you need the full description and context before starting work on a task
- To understand task dependencies (what it blocks, what blocks it)
- After being assigned a task, to get complete requirements

## Output

Returns full task details:
- **subject**: Task title
- **description**: Detailed requirements and context
- **status**: 'pending', 'in_progress', or 'completed'
- **parent**: Parent task ID when this is a subtask
- **blocks**: Tasks waiting on this one to complete
- **blockedBy**: Tasks that must complete before this one can start
- **execution stats**: Timing, input/output/total tokens, cache hit ratio, measured output-token rate (≈ means estimated), and cost when available; parent usage includes all descendants

## Tips

- After fetching a task, verify its blockedBy list is empty before beginning work.
- Use TaskList to see all tasks in summary form.`,
    parameters: Type.Object({
      taskId: Type.String({ description: "The ID of the task to retrieve" }),
    }),

    execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const task = store.get(params.taskId);
      if (!task) return Promise.resolve(textResult(`Task not found`));

      // Unescape literal \n sequences the LLM may have double-escaped in JSON
      const desc = task.description.replace(/\\n/g, "\n");

      const lines: string[] = [
        `Task #${task.id}: ${task.subject}`,
        `Status: ${task.status}`,
      ];
      if (task.owner) {
        lines.push(`Owner: ${task.owner}`);
      }
      if (task.parentTaskId) {
        lines.push(`Parent: #${task.parentTaskId}`);
      }
      lines.push(`Description: ${desc}`);

      if (task.blockedBy.length > 0) {
        const openBlockers = task.blockedBy.filter(bid => {
          const blocker = store.get(bid);
          return blocker && blocker.status !== "completed";
        });
        if (openBlockers.length > 0) {
          lines.push(`Blocked by: ${openBlockers.map(id => "#" + id).join(", ")}`);
        }
      }
      if (task.blocks.length > 0) {
        lines.push(`Blocks: ${task.blocks.map(id => "#" + id).join(", ")}`);
      }

      const executionStats = widget.getExecutionStats().get(task.id);
      const completedStats = isCompletedTaskExecutionStats(executionStats) ? executionStats : undefined;
      if (completedStats) {
        const statParts = [
          `started ${formatClockTime(completedStats.startedAt)}`,
          `ended ${formatClockTime(completedStats.completedAt ?? 0)}`,
          formatDuration(completedStats.durationMs ?? 0),
          ...formatWorkTimingParts(completedStats),
          ...formatExecutionUsageParts(completedStats),
        ];
        lines.push(`Execution stats: ${statParts.join(" · ")}`);
      } else if (executionStats) {
        const statParts = [
          `started ${formatClockTime(executionStats.startedAt)}`,
          ...formatWorkTimingParts(executionStats),
          ...formatExecutionUsageParts(executionStats),
        ];
        lines.push(`Execution stats: ${statParts.join(" · ")}`);
      }

      // Show metadata if non-empty. When execution stats are valid, render them separately.
      const metadataForDisplay = isTaskExecutionStats(task.metadata.executionStats)
        ? Object.fromEntries(Object.entries(task.metadata).filter(([key]) => key !== "executionStats"))
        : task.metadata;
      const metaKeys = Object.keys(metadataForDisplay);
      if (metaKeys.length > 0) {
        lines.push(`Metadata: ${JSON.stringify(metadataForDisplay)}`);
      }

      return Promise.resolve(textResult(lines.join("\n")));
    },
  });

  // ──────────────────────────────────────────────────
  // Tool 4: TaskUpdate
  // ──────────────────────────────────────────────────

  pi.registerTool({
    name: "TaskUpdate",
    label: "TaskUpdate",
    description: `Use this tool to update a task in the task list.

## When to Use This Tool

**Before starting work on a task:**
- Mark it in_progress BEFORE beginning — do not start work without updating status first
- After resolving, call TaskList to find your next task

**Mark tasks as resolved:**
- When you have completed the work described in a task
- When a task is no longer needed or has been superseded
- IMPORTANT: Always mark your assigned tasks as resolved when you finish them
- After resolving, call TaskList to find your next task

- ONLY mark a task as completed when you have FULLY accomplished it
- If you encounter errors, blockers, or cannot finish, keep the task as in_progress
- When blocked, create a new task describing what needs to be resolved
- Never mark a task as completed if:
  - Tests are failing
  - Implementation is partial
  - You encountered unresolved errors
  - You couldn't find necessary files or dependencies

**Delete tasks:**
- When a task is no longer relevant or was created in error
- Setting status to \`deleted\` permanently removes the task

**Update task details:**
- When requirements change or become clearer
- When establishing dependencies between tasks

## Fields You Can Update

- **status**: The task status (see Status Workflow below)
- **subject**: Change the task title (imperative form, e.g., "Run tests")
- **description**: Change the task description
- **activeForm**: Present continuous form shown in spinner when in_progress (e.g., "Running tests")
- **owner**: Change the task owner (agent name)
- **metadata**: Merge metadata keys into the task (set a key to null to delete it)
- **addBlocks**: Mark tasks that cannot start until this one completes
- **addBlockedBy**: Mark tasks that must complete before this one can start

## Status Workflow

Status progresses: \`pending\` → \`in_progress\` → \`completed\`

Complete subtasks before their parent. Pending (including blocked) and in-progress descendants prevent completion. To add or reopen a subtask, reopen any completed ancestors first, starting from the top of its branch.

Use \`deleted\` to permanently remove a task.

## Staleness

Make sure to read a task's latest state using \`TaskGet\` before updating it.

## Examples

Mark task as in progress when starting work:
\`\`\`json
{"taskId": "1", "status": "in_progress"}
\`\`\`

Mark task as completed after finishing work:
\`\`\`json
{"taskId": "1", "status": "completed"}
\`\`\`

Delete a task:
\`\`\`json
{"taskId": "1", "status": "deleted"}
\`\`\`

Claim a task by setting owner:
\`\`\`json
{"taskId": "1", "owner": "my-name"}
\`\`\`

Set up task dependencies:
\`\`\`json
{"taskId": "2", "addBlockedBy": ["1"]}
\`\`\``,
    parameters: Type.Object({
      taskId: Type.String({ description: "The ID of the task to update" }),
      status: Type.Optional(Type.Unsafe<"pending" | "in_progress" | "completed" | "deleted">({
        type: "string",
        enum: ["pending", "in_progress", "completed", "deleted"],
        description: "New status for the task",
      })),
      subject: Type.Optional(Type.String({ description: "New subject for the task" })),
      description: Type.Optional(Type.String({ description: "New description for the task" })),
      activeForm: Type.Optional(Type.String({ description: "Present continuous form shown in spinner when in_progress" })),
      owner: Type.Optional(Type.String({ description: "New owner for the task" })),
      metadata: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "Metadata keys to merge into the task. Set a key to null to delete it." })),
      addBlocks: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that this task blocks" })),
      addBlockedBy: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that block this task" })),
    }),

    execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const { taskId, ...fields } = params;
      const { task, changedFields, warnings, statusError } = store.update(taskId, fields);
      if (statusError) throw new Error(statusError);

      if (changedFields.length === 0 && !task) {
        return Promise.resolve(textResult(`Task #${taskId} not found`));
      }

      if (fields.metadata && Object.hasOwn(fields.metadata, "executionStats")) {
        widget.refreshExecutionStats(taskId);
      }

      // Update widget active task tracking
      if (fields.status === "in_progress") {
        promptTaskHierarchy.captureUpdatedTask(taskId, fields.status);
        widget.setActiveTask(taskId);
        autoClear.resetBatchCountdown();
      } else if (fields.status === "pending") {
        widget.setActiveTask(taskId, false);
        autoClear.resetBatchCountdown();
      } else if (fields.status === "completed" || fields.status === "deleted") {
        widget.setActiveTask(taskId, false);
        if (fields.status === "completed") autoClear.trackCompletion(taskId, cadence.currentTurn);
      }

      widget.update();
      let msg = `Updated task #${taskId} ${changedFields.join(", ")}`;
      if (warnings.length > 0) {
        msg += ` (warning: ${warnings.join("; ")})`;
      }
      return Promise.resolve(textResult(msg));
    },
  });

  // ──────────────────────────────────────────────────
  // Tool 5: TaskOutput
  // ──────────────────────────────────────────────────

  pi.registerTool({
    name: "TaskOutput",
    label: "TaskOutput",
    description: `- Retrieves output from a running or completed task (background shell, agent, or remote session)
- Takes a task_id parameter identifying the task
- Returns the task output along with status information
- Use block=true (default) to wait for task completion
- Use block=false for non-blocking check of current status
- Task IDs can be found using the /tasks command
- Works with all task types: background shells, async agents, and remote sessions`,
    parameters: Type.Object({
      task_id: Type.String({ description: "The task ID to get output from" }),
      block: Type.Boolean({ description: "Whether to wait for completion", default: true }),
      timeout: Type.Number({ description: "Max wait time in ms", default: 30000, minimum: 0, maximum: 600000 }),
    }),

    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const { task_id, block, timeout } = params;

      const processOutput = tracker.getOutput(task_id);
      if (!processOutput) {
        // No shell process — check if this is a subagent task
        // Support both task IDs and agent IDs (resolve agent ID → task ID)
        let resolvedId = task_id;
        if (!store.get(resolvedId)) {
          // Check if this is an agent ID mapped to a task
          for (const [agentId, taskId] of agentTaskMap) {
            if (agentId === task_id || agentId.startsWith(task_id)) { resolvedId = taskId; break; }
          }
        }
        const task = store.get(resolvedId);
        if (!task) throw new Error(`No task found with ID ${task_id}`);

        if (task.metadata?.agentId) {
          // Subagent task — wait for completion if blocking
          if (block && task.status === "in_progress") {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => { unsubOk(); unsubFail(); resolve(); }, timeout ?? 30000);
              const cleanup = () => { clearTimeout(timer); resolve(); };
              const unsubOk = pi.events.on("subagents:completed", (d: unknown) => {
                if ((d as any).id === task.metadata?.agentId) { unsubOk(); unsubFail(); cleanup(); }
              });
              const unsubFail = pi.events.on("subagents:failed", (d: unknown) => {
                if ((d as any).id === task.metadata?.agentId) { unsubOk(); unsubFail(); cleanup(); }
              });
              // Re-check in case status changed between the outer check and listener registration
              const current = store.get(task_id);
              if (current && current.status !== "in_progress") { unsubOk(); unsubFail(); cleanup(); }
              signal?.addEventListener("abort", () => { unsubOk(); unsubFail(); cleanup(); }, { once: true });
            });
          }
          const updated = store.get(task_id) ?? task;
          return textResult(`Task #${task_id} [${updated.status}] — subagent ${task.metadata.agentId}`);
        }
        throw new Error(`No background process for task ${task_id}`);
      }

      if (block && processOutput.status === "running") {
        const result = await tracker.waitForCompletion(task_id, timeout ?? 30000, signal ?? undefined);
        if (result) {
          return textResult(
            `Task #${task_id} (${result.status})${result.exitCode !== undefined ? ` exit code: ${result.exitCode}` : ""}\n\n${result.output}`,
          );
        }
      }

      return textResult(
        `Task #${task_id} (${processOutput.status})${processOutput.exitCode !== undefined ? ` exit code: ${processOutput.exitCode}` : ""}\n\n${processOutput.output}`,
      );
    },
  });

  // ──────────────────────────────────────────────────
  // Tool 6: TaskStop
  // ──────────────────────────────────────────────────

  pi.registerTool({
    name: "TaskStop",
    label: "TaskStop",
    description: `
- Stops a running background task by its ID
- Takes a task_id parameter identifying the task to stop
- Returns a success or failure status
- Use this tool when you need to terminate a long-running task`,
    parameters: Type.Object({
      task_id: Type.Optional(Type.String({ description: "The ID of the background task to stop" })),
      shell_id: Type.Optional(Type.String({ description: "Deprecated: use task_id instead" })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const taskId = params.task_id ?? params.shell_id;
      if (!taskId) throw new Error("task_id is required");

      let resolvedId = taskId;
      const stopped = await tracker.stop(taskId);
      if (!stopped) {
        // No shell process — check if this is a subagent task by task ID or agent ID.
        if (!store.get(resolvedId)) {
          for (const [agentId, tId] of agentTaskMap) {
            if (agentId === taskId || agentId.startsWith(taskId)) { resolvedId = tId; break; }
          }
        }
        const task = store.get(resolvedId);
        if (!task?.metadata?.agentId || task.status !== "in_progress") {
          throw new Error(`No running background process for task ${taskId}`);
        }
        await stopSubagent(task.metadata.agentId);
      }

      const { task, statusError } = finishBackgroundRun(resolvedId, "completed");
      if (task?.status === "completed") autoClear.trackCompletion(resolvedId, cadence.currentTurn);
      widget.update();
      return textResult(`Task #${resolvedId} stopped successfully${statusError ? `. ${statusError}` : ""}`);
    },
  });

  // ──────────────────────────────────────────────────
  // Tool 7: TaskExecute
  // ──────────────────────────────────────────────────

  pi.registerTool({
    name: "TaskExecute",
    label: "TaskExecute",
    description: `Execute one or more tasks as subagents.

## When to Use This Tool

- To start execution of tasks that have \`agentType\` set (created via TaskCreate with agentType parameter)
- Tasks must be \`pending\` with all blockedBy dependencies \`completed\`
- Each task runs as an independent background subagent

## Parameters

- **task_ids**: Array of task IDs to execute
- **additional_context**: Extra context appended to each agent's prompt
- **model**: Model override for agents (e.g., "sonnet", "haiku")
- **max_turns**: Maximum turns per agent`,
    promptGuidelines: [
      "Never use the Agent tool for tasks launched via TaskExecute — agents are already running.",
    ],
    parameters: Type.Object({
      task_ids: Type.Array(Type.String(), { description: "Task IDs to execute as subagents" }),
      additional_context: Type.Optional(Type.String({ description: "Extra context for agent prompts" })),
      model: Type.Optional(Type.String({ description: "Model override for agents" })),
      max_turns: Type.Optional(Type.Number({ description: "Max turns per agent", minimum: 1 })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      if (!subagentsAvailable) {
        return textResult(
          "Subagent execution is currently unavailable (@tintinweb/pi-subagents not loaded " +
          "or version mismatch). You can run these as plain Agent-tool spawns, but pi-tasks " +
          "won't track them — status stays pending, cascade won't fire, TaskOutput stays empty."
        );
      }

      const results: string[] = [];
      const launched: string[] = [];

      for (const taskId of params.task_ids) {
        const task = store.get(taskId);
        if (!task) {
          results.push(`#${taskId}: not found`);
          continue;
        }
        if (task.status !== "pending") {
          results.push(`#${taskId}: not pending (status: ${task.status})`);
          continue;
        }
        if (!task.metadata?.agentType) {
          results.push(`#${taskId}: no agentType set — create with agentType parameter or update metadata`);
          continue;
        }

        // Check all blockers are completed
        const openBlockers = task.blockedBy.filter(bid => {
          const blocker = store.get(bid);
          return !blocker || blocker.status !== "completed";
        });
        if (openBlockers.length > 0) {
          results.push(`#${taskId}: blocked by ${openBlockers.map(id => "#" + id).join(", ")}`);
          continue;
        }

        // Mark in_progress and spawn agent via RPC.
        const { task: started, statusError } = store.update(taskId, { status: "in_progress" });
        if (!started || statusError) {
          results.push(statusError ?? `#${taskId}: not found`);
          continue;
        }
        const prompt = buildTaskPrompt(task, params.additional_context);
        try {
          const agentId = await spawnSubagent(task.metadata.agentType, prompt, {
            description: task.subject,
            isBackground: true,
            maxTurns: params.max_turns,
            ...(params.model ? { model: params.model } : {}),
          });
          agentTaskMap.set(agentId, taskId);
          store.update(taskId, { owner: agentId, metadata: { ...task.metadata, agentId } });
          widget.setActiveTask(taskId);
          launched.push(`#${taskId} → agent ${agentId}`);
        } catch (err: any) {
          debug(`spawn:error task=#${taskId}`, err);
          store.update(taskId, { status: "pending" });
          results.push(`#${taskId}: spawn failed — ${err.message}`);
        }
      }

      // Save cascade config for the completion listener
      cascadeConfig = {
        additionalContext: params.additional_context,
        model: params.model,
        maxTurns: params.max_turns,
      };

      widget.update();

      const lines: string[] = [];
      if (launched.length > 0) {
        lines.push(
          `Launched ${launched.length} agent(s):\n${launched.join("\n")}\n` +
          `Use TaskOutput to check progress. Do not spawn additional agents for these tasks.`
        );
      }
      if (results.length > 0) lines.push(`Skipped:\n${results.join("\n")}`);
      if (lines.length === 0) lines.push("No tasks to execute.");

      return textResult(lines.join("\n\n"));
    },
  });

  // ──────────────────────────────────────────────────
  // /tasks command
  // ──────────────────────────────────────────────────

  pi.registerCommand("tasks", {
    description: "Manage tasks — view, create, clear completed",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const ui = ctx.ui;

      const mainMenu = async (): Promise<void> => {
        const tasks = store.list();
        const taskCount = tasks.length;
        const progress = store.getProgress();
        const completedCount = progress.filter(t => t.status === "completed").length;

        const choices: string[] = [
          `View all tasks (${taskCount})`,
          "Create task",
        ];
        if (completedCount > 0) choices.push(`Clear completed (${completedCount})`);
        if (progress.length > 0) choices.push(`Clear all (${progress.length})`);
        choices.push("Settings");

        const choice = await ui.select("Tasks", choices);
        if (!choice) return;

        if (choice.startsWith("View")) {
          await viewTasks();
        } else if (choice === "Create task") {
          await createTask();
        } else if (choice === "Settings") {
          await settingsMenu();
        } else if (choice.startsWith("Clear completed")) {
          store.clearCompleted();
          if (taskScope === "session") store.deleteFileIfEmpty();
          widget.update();
          await mainMenu();
        } else if (choice.startsWith("Clear all")) {
          store.clearAll();
          if (taskScope === "session") store.deleteFileIfEmpty();
          widget.update();
          await mainMenu();
        }
      };

      const viewTasks = async (): Promise<void> => {
        const tasks = store.list();
        if (tasks.length === 0) {
          await ui.select("No tasks", ["← Back"]);
          return mainMenu();
        }

        const statusIcon = (status: string) => {
          switch (status) {
            case "completed": return "✔";
            case "in_progress": return "◼";
            default: return "◻";
          }
        };

        const executionStats = widget.getExecutionStats(tasks);
        const choices = tasks.map((t) => {
          const stats = executionStats.get(t.id);
          const costSuffix = stats?.costUsd !== undefined ? ` · ${formatCostUsd(stats.costUsd)}` : "";
          const totalTokens = stats ? formatTotalTokens(stats) : undefined;
          const totalSuffix = totalTokens ? ` · ${totalTokens}` : "";
          const cacheHitRatio = stats ? formatCacheHitRatio(stats) : undefined;
          const cacheSuffix = cacheHitRatio ? ` · ${cacheHitRatio}` : "";
          const tokenRate = stats ? formatOutputTokenRate(stats) : undefined;
          const rateSuffix = tokenRate ? ` · ${tokenRate}` : "";
          const legacySuffix = stats?.legacyUsageOverlap ? " · legacy overlap possible" : "";
          const indent = t.parentTaskId ? "  " : "";
          return `${indent}${statusIcon(t.status)} #${t.id} [${t.status}] ${t.subject}${costSuffix}${totalSuffix}${cacheSuffix}${rateSuffix}${legacySuffix}`;
        });
        choices.push("← Back");

        const selected = await ui.select("Tasks", choices);
        if (!selected || selected === "← Back") return mainMenu();

        // Extract task ID from selection
        const match = selected.match(/#(\d+(?:\.\d+)*)/);
        if (match) await viewTaskDetail(match[1]);
        else return viewTasks();
      };

      const viewTaskDetail = async (taskId: string): Promise<void> => {
        const task = store.get(taskId);
        if (!task) return viewTasks();

        const actions: string[] = [];

        if (task.status === "pending") {
          actions.push("▸ Start (in_progress)");
        }
        if (task.status === "in_progress") {
          actions.push("✓ Complete");
        }
        if (task.status === "completed") {
          actions.push("▸ Reopen (in_progress)");
        }
        actions.push("✗ Delete");
        actions.push("← Back");

        const title = `#${task.id} [${task.status}] ${task.subject}\n${task.description}`;
        const action = await ui.select(title, actions);

        if (action === "▸ Start (in_progress)" || action === "▸ Reopen (in_progress)" || action === "✓ Complete") {
          const status = action === "✓ Complete" ? "completed" : "in_progress";
          const updated = store.update(taskId, { status });
          if (updated.statusError) {
            ui.notify(updated.statusError, "warning");
          } else if (updated.task) {
            widget.setActiveTask(taskId, status === "in_progress");
            if (status === "completed") autoClear.trackCompletion(taskId, cadence.currentTurn);
            else autoClear.resetBatchCountdown();
            widget.update();
          }
          return viewTasks();
        } else if (action === "✗ Delete") {
          store.update(taskId, { status: "deleted" });
          widget.setActiveTask(taskId, false);
          widget.update();
          return viewTasks();
        }
        return viewTasks();
      };

      const settingsMenu = (): Promise<void> =>
        openSettingsMenu(ui, cfg, mainMenu, AUTO_CLEAR_DELAY, () => {
          autoClear.onTaskListChanged();
          widget.update();
        });

      const createTask = async (): Promise<void> => {
        const subject = await ui.input("Task subject");
        if (!subject) return mainMenu();
        const description = await ui.input("Task description");
        if (!description) return mainMenu();

        store.create(subject, description);
        autoClear.onTaskListChanged();
        widget.update();
        return mainMenu();
      };

      browsingTasks = true;
      try {
        await mainMenu();
      } finally {
        browsingTasks = false;
      }
    },
  });
}

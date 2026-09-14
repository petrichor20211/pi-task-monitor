import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const STATE_FILE = join(getAgentDir(), "task-monitors.json");
const LOCK_FILE = `${STATE_FILE}.lock`;
const STATUS_KEY = "task-monitor";
const MESSAGE_TYPE = "pi-task-monitor";
const DEFAULT_MAX_CHECKS = 10;
const CLAIM_LEASE_MS = 60_000;
const LOCK_WAIT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_000_000;

type MonitorStatus = "scheduled" | "delivering" | "waiting";
type CompletionResult = "done" | "error";

type Monitor = {
  id: string;
  name: string;
  prompt: string;
  ownerSession: string;
  cwd: string;
  dueAt: string;
  checkCount: number;
  maxChecks: number;
  status: MonitorStatus;
  claimExecutor?: string;
  claimedAt?: string;
};

type SessionResult = {
  result: CompletionResult;
  name?: string;
  updatedAt: string;
};

type MonitorStore = {
  version: 1;
  monitors: Monitor[];
  sessionResults: Record<string, SessionResult>;
};

type TaskMonitorDetails = {
  action: "start" | "reschedule" | "complete" | "cancel" | "list";
  name?: string;
  monitor?: Monitor;
  monitors?: Monitor[];
  result?: CompletionResult;
};

type TaskMonitorMessageDetails = {
  id: string;
  name: string;
  prompt: string;
  checkCount: number;
  maxChecks: number;
  dueAt: string;
};

type FooterState = {
  status: CompletionResult | "running";
  name?: string;
};

const TaskMonitorParams = Type.Object({
  action: StringEnum(["start", "reschedule", "complete", "cancel", "list"] as const),
  id: Type.Optional(Type.String({ description: "Internal compatibility handle for an existing monitor" })),
  name: Type.Optional(Type.String({ description: "Task name; required for start and used to select an existing monitor" })),
  after: Type.Optional(Type.String({ description: "Delay before the next check, such as 30s, 2m, 1h, or 1d" })),
  maxChecks: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum delivered checks; defaults to 10" })),
  prompt: Type.Optional(Type.String({ description: "Instructions for checking the task; replaces existing instructions on reschedule" })),
  result: Type.Optional(StringEnum(["done", "error"] as const)),
});

function emptyStore(): MonitorStore {
  return { version: 1, monitors: [], sessionResults: {} };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function isMonitor(value: unknown): value is Monitor {
  if (!value || typeof value !== "object") return false;
  const monitor = value as Partial<Monitor>;
  return typeof monitor.id === "string"
    && typeof monitor.name === "string"
    && typeof monitor.prompt === "string"
    && typeof monitor.ownerSession === "string"
    && typeof monitor.cwd === "string"
    && typeof monitor.dueAt === "string"
    && Number.isFinite(Date.parse(monitor.dueAt))
    && Number.isInteger(monitor.checkCount)
    && (monitor.checkCount ?? -1) >= 0
    && Number.isInteger(monitor.maxChecks)
    && (monitor.maxChecks ?? 0) >= 1
    && ["scheduled", "delivering", "waiting"].includes(monitor.status ?? "")
    && (monitor.claimExecutor === undefined || typeof monitor.claimExecutor === "string")
    && (monitor.claimedAt === undefined || (typeof monitor.claimedAt === "string" && Number.isFinite(Date.parse(monitor.claimedAt))));
}

function parseStore(text: string): MonitorStore {
  const parsed = JSON.parse(text) as Partial<MonitorStore>;
  if (parsed.version !== 1 || !Array.isArray(parsed.monitors) || !parsed.monitors.every(isMonitor)) {
    throw new Error(`Invalid task monitor state in ${STATE_FILE}`);
  }
  if (!parsed.sessionResults || typeof parsed.sessionResults !== "object" || Array.isArray(parsed.sessionResults)) {
    throw new Error(`Invalid task monitor session results in ${STATE_FILE}`);
  }
  for (const value of Object.values(parsed.sessionResults)) {
    if (!value
      || !["done", "error"].includes(value.result)
      || (value.name !== undefined && typeof value.name !== "string")
      || !Number.isFinite(Date.parse(value.updatedAt))) {
      throw new Error(`Invalid task monitor session result in ${STATE_FILE}`);
    }
  }
  return parsed as MonitorStore;
}

async function loadStore(): Promise<MonitorStore> {
  try {
    return parseStore(await readFile(STATE_FILE, "utf8"));
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return emptyStore();
    throw error;
  }
}

async function writeStore(store: MonitorStore): Promise<void> {
  await mkdir(dirname(STATE_FILE), { recursive: true });
  const temporary = `${STATE_FILE}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, STATE_FILE);
  } finally {
    await unlink(temporary).catch((error) => {
      if (!isNodeError(error, "ENOENT")) throw error;
    });
  }
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error("Task monitor operation aborted");
}

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError(signal);
  await new Promise<void>((resolveDelay, rejectDelay) => {
    const finish = () => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    };
    const timeout = setTimeout(finish, milliseconds);
    const onAbort = () => {
      clearTimeout(timeout);
      rejectDelay(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function acquireLock(signal?: AbortSignal): Promise<() => Promise<void>> {
  await mkdir(dirname(LOCK_FILE), { recursive: true });
  const startedAt = Date.now();
  const token = `${process.pid}:${randomUUID()}`;

  while (true) {
    if (signal?.aborted) throw abortError(signal);
    try {
      const handle = await open(LOCK_FILE, "wx", 0o600);
      await handle.writeFile(token, "utf8");
      return async () => {
        await handle.close();
        try {
          if ((await readFile(LOCK_FILE, "utf8")) === token) await unlink(LOCK_FILE);
        } catch (error) {
          if (!isNodeError(error, "ENOENT")) throw error;
        }
      };
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
      try {
        const lockStat = await stat(LOCK_FILE);
        if (Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) {
          await unlink(LOCK_FILE);
          continue;
        }
      } catch (statError) {
        if (isNodeError(statError, "ENOENT")) continue;
        throw statError;
      }
      if (Date.now() - startedAt >= LOCK_WAIT_MS) {
        throw new Error(`Timed out waiting for task monitor state lock ${LOCK_FILE}`);
      }
      await delay(25, signal);
    }
  }
}

async function inspectStore<T>(read: (store: MonitorStore) => T, signal?: AbortSignal): Promise<T> {
  const release = await acquireLock(signal);
  try {
    return read(await loadStore());
  } finally {
    await release();
  }
}

async function mutateStore<T>(mutate: (store: MonitorStore) => T, signal?: AbortSignal): Promise<T> {
  const release = await acquireLock(signal);
  try {
    const store = await loadStore();
    const value = mutate(store);
    await writeStore(store);
    return value;
  } finally {
    await release();
  }
}

function sessionKey(ctx: ExtensionContext): string | undefined {
  const file = ctx.sessionManager.getSessionFile();
  return file ? resolve(file) : undefined;
}

function requireSession(ctx: ExtensionContext): string {
  const key = sessionKey(ctx);
  if (!key) throw new Error("task_monitor requires a persisted Pi session");
  return key;
}

function requiredText(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function parseAfter(value: string | undefined): number {
  const input = requiredText(value, "after").toLowerCase();
  const match = input.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/);
  if (!match) throw new Error('after must be a duration such as "30s", "2m", "1h", or "1d"');
  const amount = Number(match[1]);
  const factors: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const milliseconds = amount * factors[match[2]!]!;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new Error("after must be greater than zero");
  return milliseconds;
}

function dueAfter(value: string | undefined): string {
  return new Date(Date.now() + parseAfter(value)).toISOString();
}

function createMonitorId(store: MonitorStore): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    const id = `tm_${randomBytes(3).toString("hex")}`;
    if (!store.monitors.some((monitor) => monitor.id === id)) return id;
  }
  throw new Error("Could not allocate a unique monitor ID");
}

function findOwnedMonitor(
  store: MonitorStore,
  ownerSession: string,
  selector: { id?: string; name?: string },
): Monitor {
  let candidates = store.monitors.filter((monitor) => monitor.ownerSession === ownerSession);
  if (selector.id?.trim()) candidates = candidates.filter((monitor) => monitor.id === selector.id!.trim());
  else if (selector.name?.trim()) candidates = candidates.filter((monitor) => monitor.name === selector.name!.trim());
  if (candidates.length === 0) throw new Error("Active monitor was not found in the current session");
  if (candidates.length > 1) throw new Error("Multiple active monitors match; provide the task name");
  return candidates[0]!;
}

function clearClaim(monitor: Monitor): void {
  delete monitor.claimExecutor;
  delete monitor.claimedAt;
}

function recordResult(store: MonitorStore, ownerSession: string, result: CompletionResult, name?: string): void {
  store.sessionResults[ownerSession] = { result, ...(name ? { name } : {}), updatedAt: new Date().toISOString() };
}

function removeMonitor(store: MonitorStore, id: string): void {
  store.monitors = store.monitors.filter((monitor) => monitor.id !== id);
}

function footerState(store: MonitorStore, ownerSession: string): FooterState | undefined {
  const active = store.monitors
    .filter((monitor) => monitor.ownerSession === ownerSession)
    .sort((left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt))[0];
  if (active) return { status: "running", name: active.name };
  const completed = store.sessionResults[ownerSession];
  return completed ? { status: completed.result, name: completed.name } : undefined;
}

function setFooter(ctx: ExtensionContext, state: FooterState | undefined): void {
  const name = state?.name ? `  ${state.name}` : "";
  if (state?.status === "running") {
    ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("thinkingHigh", `[•]   running${name}`));
  } else if (state?.status === "done") {
    ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("success", `[✓]   done${name}`));
  } else if (state?.status === "error") {
    ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("error", `[!]   error${name}`));
  } else {
    ctx.ui.setStatus(STATUS_KEY, undefined);
  }
}

function dueMessage(monitor: Monitor): string {
  return `[task-monitor due]\n\ntask: ${monitor.name}\n\n${monitor.prompt}\n\n检查后调用 task_monitor，并使用任务名称 ${monitor.name}：\n- 仍在运行：reschedule\n- 正常结束：complete，result 为 done\n- 异常结束：complete，result 为 error\n- 终止监控：cancel`;
}

function formatMonitor(monitor: Monitor): string {
  return `${monitor.name}  ${monitor.status}\ndue: ${monitor.dueAt}\nchecks: ${monitor.checkCount}/${monitor.maxChecks}`;
}

export default function taskMonitorExtension(pi: ExtensionAPI) {
  const executorId = `${process.pid}:${randomUUID()}`;
  let currentCtx: ExtensionContext | undefined;
  let currentSession: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextWakeAt: number | undefined;
  let dueProcessing: Promise<void> = Promise.resolve();
  let deliveryPaused = false;
  let generation = 0;
  const knownNames = new Map<string, string>();

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    nextWakeAt = undefined;
  };

  const canDeliver = (ctx: ExtensionContext, atTurnEnd: boolean): boolean =>
    !deliveryPaused && !ctx.hasPendingMessages() && (atTurnEnd || ctx.isIdle());

  const scheduleFromStore = (store: MonitorStore, ownerSession: string, expectedGeneration: number) => {
    clearTimer();
    const now = Date.now();
    const wakeTimes: number[] = [];
    for (const monitor of store.monitors) {
      if (monitor.ownerSession !== ownerSession) continue;
      if (monitor.status === "scheduled") wakeTimes.push(Date.parse(monitor.dueAt));
      if (monitor.status === "delivering" && monitor.claimedAt) {
        wakeTimes.push(Date.parse(monitor.claimedAt) + CLAIM_LEASE_MS);
      }
    }
    if (wakeTimes.length === 0) return;
    nextWakeAt = Math.min(...wakeTimes);
    // Keep overdue work in the store while busy, rather than spinning a zero-delay
    // timer or putting an irrevocable snapshot in Pi's follow-up queue.
    if (deliveryPaused || (nextWakeAt <= now && (!currentCtx || !canDeliver(currentCtx, false)))) return;
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, nextWakeAt - now));
    timer = setTimeout(() => {
      timer = undefined;
      if (generation !== expectedGeneration) return;
      void processDue(expectedGeneration);
    }, delayMs);
    timer.unref?.();
  };

  const refresh = async (ctx: ExtensionContext, expectedGeneration = generation): Promise<void> => {
    if (generation !== expectedGeneration) return;
    const ownerSession = sessionKey(ctx);
    if (!ownerSession) {
      setFooter(ctx, undefined);
      clearTimer();
      return;
    }
    const store = await inspectStore((value) => value);
    if (generation !== expectedGeneration || currentSession !== ownerSession) return;
    for (const monitor of store.monitors) knownNames.set(monitor.id, monitor.name);
    setFooter(ctx, footerState(store, ownerSession));
    scheduleFromStore(store, ownerSession, expectedGeneration);
  };

  const markDeliveryError = async (monitor: Monitor, message: string): Promise<void> => {
    await mutateStore((store) => {
      const current = store.monitors.find((candidate) => candidate.id === monitor.id);
      if (!current || current.status !== "delivering" || current.claimExecutor !== executorId
        || current.claimedAt !== monitor.claimedAt || current.checkCount !== monitor.checkCount) return;
      removeMonitor(store, current.id);
      recordResult(store, current.ownerSession, "error", current.name);
    });
    console.error(`[task-monitor] Failed to deliver ${monitor.id}: ${message}`);
  };

  const deliverClaimed = async (monitor: Monitor, expectedGeneration: number, atTurnEnd: boolean): Promise<void> => {
    if (generation !== expectedGeneration || currentSession !== monitor.ownerSession) return;
    try {
      await mutateStore((store) => {
        const current = store.monitors.find((candidate) => candidate.id === monitor.id);
        if (!current || current.status !== "delivering" || current.claimExecutor !== executorId
          || current.claimedAt !== monitor.claimedAt || current.checkCount !== monitor.checkCount
          || current.ownerSession !== monitor.ownerSession) return;
        // State and eligibility can change while acquiring the lock. Revalidate
        // immediately before sending, without an await between the check and send.
        if (generation !== expectedGeneration || currentSession !== monitor.ownerSession
          || !currentCtx || !canDeliver(currentCtx, atTurnEnd)) {
          current.status = "scheduled";
          current.checkCount -= 1;
          clearClaim(current);
          return;
        }
        pi.sendMessage(
          {
            customType: MESSAGE_TYPE,
            content: dueMessage(current),
            display: true,
            details: {
              id: current.id,
              name: current.name,
              prompt: current.prompt,
              checkCount: current.checkCount,
              maxChecks: current.maxChecks,
              dueAt: current.dueAt,
            },
          },
          { deliverAs: "steer", triggerTurn: true },
        );
        current.status = "waiting";
        clearClaim(current);
      });
    } catch (error) {
      await markDeliveryError(monitor, errorMessage(error));
    }
  };

  const runDue = async (expectedGeneration: number, atTurnEnd: boolean): Promise<void> => {
    const ctx = currentCtx;
    const ownerSession = currentSession;
    if (!ctx || !ownerSession || generation !== expectedGeneration || nextWakeAt === undefined) return;

    try {
      if (nextWakeAt > Date.now()) {
        // A capped long-delay timer (or an early timer tick) still needs rearming.
        if (!atTurnEnd) await refresh(ctx, expectedGeneration);
        return;
      }
      if (!canDeliver(ctx, atTurnEnd)) return;
      const claimed = await mutateStore((store) => {
        if (generation !== expectedGeneration || currentSession !== ownerSession || !canDeliver(ctx, atTurnEnd)) return [];
        const now = Date.now();
        const nowIso = new Date(now).toISOString();
        const nextMonitors: Monitor[] = [];
        const due: Monitor[] = [];

        for (const monitor of store.monitors) {
          if (monitor.ownerSession !== ownerSession) {
            nextMonitors.push(monitor);
            continue;
          }
          if (monitor.status === "delivering" && (!monitor.claimedAt || Date.parse(monitor.claimedAt) + CLAIM_LEASE_MS <= now)) {
            monitor.status = "scheduled";
            monitor.dueAt = nowIso;
            clearClaim(monitor);
          }
          // One reminder per boundary avoids building our own backlog in
          // one-at-a-time steering mode.
          if (due.length > 0 || monitor.status !== "scheduled" || Date.parse(monitor.dueAt) > now) {
            nextMonitors.push(monitor);
            continue;
          }
          if (monitor.checkCount >= monitor.maxChecks) {
            recordResult(store, ownerSession, "error", monitor.name);
            continue;
          }
          monitor.status = "delivering";
          monitor.checkCount += 1;
          monitor.claimExecutor = executorId;
          monitor.claimedAt = nowIso;
          nextMonitors.push(monitor);
          due.push({ ...monitor });
        }
        store.monitors = nextMonitors;
        return due;
      });

      for (const monitor of claimed) {
        if (generation !== expectedGeneration || currentSession !== ownerSession) break;
        await deliverClaimed(monitor, expectedGeneration, atTurnEnd);
      }
      await refresh(ctx, expectedGeneration);
    } catch (error) {
      if (generation !== expectedGeneration) return;
      setFooter(ctx, { status: "error" });
      console.error(`[task-monitor] Due processing failed: ${errorMessage(error)}`);
    }
  };

  const processDue = (expectedGeneration: number, atTurnEnd = false): Promise<void> => {
    // A boundary handler must await any timer already in flight before checking
    // again, so its steer is submitted before Pi advances to the next turn.
    dueProcessing = dueProcessing.then(() => runDue(expectedGeneration, atTurnEnd));
    return dueProcessing;
  };

  const transferMonitors = async (source: string, target: string): Promise<void> => {
    if (source === target) return;
    await mutateStore((store) => {
      const now = new Date().toISOString();
      let transferred = false;
      for (const monitor of store.monitors) {
        if (monitor.ownerSession !== source) continue;
        monitor.ownerSession = target;
        if (monitor.status !== "scheduled") {
          monitor.status = "scheduled";
          monitor.dueAt = now;
          clearClaim(monitor);
        }
        transferred = true;
      }
      if (transferred) delete store.sessionResults[target];
    });
  };

  pi.registerMessageRenderer<TaskMonitorMessageDetails>(MESSAGE_TYPE, (message, options, theme) => {
    const details = message.details;
    if (!details) return undefined;
    const header = theme.fg("accent", `[•]   due  ${details.name}`);
    const prompt = theme.fg("customMessageText", details.prompt);
    return new Text(`${header}\n\n${prompt}`, options.outputPad, 0);
  });

  pi.registerTool({
    name: "task_monitor",
    label: "Task Monitor",
    description: "Schedule repeated Agent wake-ups for a named long-running task. Reuse the task name until it ends.",
    promptSnippet: "Schedule and continue checks for long-running tasks",
    promptGuidelines: [
      "Use task_monitor start after launching a long-running task that needs a later check.",
      "When a task_monitor due message arrives, inspect the task, then reschedule or complete it using the same task name.",
    ],
    parameters: TaskMonitorParams,
    executionMode: "sequential",

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const ownerSession = requireSession(ctx);
      let text: string;
      let details: TaskMonitorDetails;

      switch (params.action) {
        case "start": {
          const name = requiredText(params.name, "name");
          const prompt = requiredText(params.prompt, "prompt");
          const dueAt = dueAfter(params.after);
          const maxChecks = params.maxChecks ?? DEFAULT_MAX_CHECKS;
          const monitor = await mutateStore((store) => {
            if (store.monitors.some((candidate) => candidate.ownerSession === ownerSession && candidate.name === name)) {
              throw new Error(`An active monitor already uses the task name ${name}`);
            }
            const created: Monitor = {
              id: createMonitorId(store),
              name,
              prompt,
              ownerSession,
              cwd: ctx.cwd,
              dueAt,
              checkCount: 0,
              maxChecks,
              status: "scheduled",
            };
            store.monitors.push(created);
            return { ...created };
          }, signal);
          text = `Started ${monitor.name}; next check at ${monitor.dueAt}`;
          details = { action: "start", monitor };
          break;
        }

        case "reschedule": {
          const dueAt = dueAfter(params.after);
          const prompt = params.prompt === undefined ? undefined : requiredText(params.prompt, "prompt");
          const outcome = await mutateStore((store) => {
            const monitor = findOwnedMonitor(store, ownerSession, { id: params.id, name: params.name });
            if (monitor.checkCount >= monitor.maxChecks) {
              removeMonitor(store, monitor.id);
              recordResult(store, ownerSession, "error", monitor.name);
              return { result: "error" as const, name: monitor.name };
            }
            monitor.dueAt = dueAt;
            if (prompt !== undefined) monitor.prompt = prompt;
            monitor.status = "scheduled";
            clearClaim(monitor);
            return { monitor: { ...monitor } };
          }, signal);
          if ("result" in outcome) {
            text = `${outcome.name} reached maxChecks and ended with error`;
            details = { action: "reschedule", name: outcome.name, result: "error" };
          } else {
            text = `Rescheduled ${outcome.monitor.name}; next check at ${outcome.monitor.dueAt}`;
            details = { action: "reschedule", monitor: outcome.monitor };
          }
          break;
        }

        case "complete": {
          if (!params.result) throw new Error("result is required for complete");
          const name = await mutateStore((store) => {
            const monitor = findOwnedMonitor(store, ownerSession, { id: params.id, name: params.name });
            removeMonitor(store, monitor.id);
            recordResult(store, ownerSession, params.result!, monitor.name);
            return monitor.name;
          }, signal);
          text = `Completed ${name} with result ${params.result}`;
          details = { action: "complete", name, result: params.result };
          break;
        }

        case "cancel": {
          const name = await mutateStore((store) => {
            const monitor = findOwnedMonitor(store, ownerSession, { id: params.id, name: params.name });
            removeMonitor(store, monitor.id);
            if (!store.monitors.some((candidate) => candidate.ownerSession === ownerSession)) {
              delete store.sessionResults[ownerSession];
            }
            return monitor.name;
          }, signal);
          text = `Cancelled ${name}`;
          details = { action: "cancel", name };
          break;
        }

        case "list": {
          const monitors = await inspectStore(
            (store) => store.monitors
              .filter((monitor) => monitor.ownerSession === ownerSession)
              .sort((left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt))
              .map((monitor) => ({ ...monitor })),
            signal,
          );
          text = monitors.length ? monitors.map(formatMonitor).join("\n\n") : "No active monitors in this session";
          details = { action: "list", monitors };
          await refresh(ctx);
          return { content: [{ type: "text", text }], details };
        }
      }

      await refresh(ctx);
      return { content: [{ type: "text", text }], details };
    },

    renderCall(args, theme) {
      const name = args.name ?? (args.id ? knownNames.get(args.id) : undefined);
      let text = theme.fg("toolTitle", theme.bold("task_monitor ")) + theme.fg("muted", args.action);
      if (name) text += `  ${theme.fg("accent", name)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, _options, theme) {
      const details = result.details;
      if (!details) return new Text(theme.fg("muted", "task monitor updated"), 0, 0);
      if (details.action === "list") {
        const monitors = details.monitors ?? [];
        const text = monitors.length
          ? monitors.map((monitor) => `${theme.fg("accent", "[•]")}   ${monitor.name}  ${theme.fg("muted", "running")}`).join("\n")
          : theme.fg("muted", "no active monitors");
        return new Text(text, 0, 0);
      }

      const name = details.name ?? details.monitor?.name ?? "task";
      if (details.result === "done") {
        return new Text(theme.fg("success", `[✓]   ${name}  done`), 0, 0);
      }
      if (details.result === "error") {
        return new Text(theme.fg("error", `[!]   ${name}  error`), 0, 0);
      }
      if (details.action === "cancel") {
        return new Text(theme.fg("muted", `${name}  cancelled`), 0, 0);
      }
      return new Text(theme.fg("accent", `[•]   ${name}  running`), 0, 0);
    },
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!deliveryPaused) return;
    deliveryPaused = false;
    await refresh(ctx);
  });

  pi.on("turn_end", async (event) => {
    if (event.message.role === "assistant"
      && (event.message.stopReason === "error" || event.message.stopReason === "aborted")) {
      // Do not turn an interrupted response into an unsolicited restart.
      deliveryPaused = true;
      clearTimer();
      return;
    }
    await processDue(generation, true);
  });

  pi.on("agent_settled", async () => {
    await processDue(generation);
  });

  pi.on("session_start", async (event, ctx) => {
    generation += 1;
    deliveryPaused = false;
    const expectedGeneration = generation;
    clearTimer();
    currentCtx = ctx;
    currentSession = sessionKey(ctx);

    try {
      if ((event.reason === "new" || event.reason === "fork") && event.previousSessionFile && currentSession) {
        await transferMonitors(resolve(event.previousSessionFile), currentSession);
      }
      await refresh(ctx, expectedGeneration);
    } catch (error) {
      if (generation !== expectedGeneration) return;
      setFooter(ctx, { status: "error" });
      console.error(`[task-monitor] Session restore failed: ${errorMessage(error)}`);
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    generation += 1;
    clearTimer();
    const source = currentSession ?? sessionKey(ctx);
    currentCtx = undefined;
    currentSession = undefined;

    if ((event.reason === "new" || event.reason === "fork") && source && event.targetSessionFile) {
      try {
        await transferMonitors(source, resolve(event.targetSessionFile));
      } catch (error) {
        console.error(`[task-monitor] Session transfer failed: ${errorMessage(error)}`);
      }
    }
  });
}

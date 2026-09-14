# pi-task-monitor

A small Pi extension that wakes the Agent to check long-running tasks and keeps active monitors attached across session handoffs.

## Install

```bash
pi install git:github.com/petrichor20211/pi-task-monitor
```

For local development, place the repository at `~/.pi/agent/extensions/pi-task-monitor` and run `/reload`.

## Agent tool

The extension registers one tool:

```text
task_monitor
```

Actions:

- `start`: create a monitor with `name`, `after`, `prompt`, and optional `maxChecks`
- `reschedule`: schedule the next check for the same monitor; optionally replace `prompt`
- `complete`: finish with `result: "done"` or `result: "error"`
- `cancel`: stop a monitor
- `list`: list active monitors for the current session

Example:

```json
{
  "action": "start",
  "name": "training-run",
  "after": "2m",
  "maxChecks": 10,
  "prompt": "Use remote to inspect the process, exit code, log, and output artifacts."
}
```

## Delivery timing

When Pi is idle, due checks start a turn. While Pi is busy, checks remain in the monitor store until a turn ends (including its tool calls). The extension revalidates the monitor and sends at most one due check per boundary via steering, rather than building a follow-up backlog. Pending user messages take priority; a running tool is not interrupted.

A response ending with an error or abort pauses delivery until the next agent run or session reload. `reschedule` keeps the previous prompt unless a new non-empty `prompt` is supplied.

## TUI status

The footer and monitor messages use the task name as the visible identifier:

```text
[•]   running  training-run
[✓]   done  training-run
[!]   error  training-run
```

## State

Monitor state is stored at:

```text
~/.pi/agent/task-monitors.json
```

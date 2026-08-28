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
- `reschedule`: schedule the next check for the same monitor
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

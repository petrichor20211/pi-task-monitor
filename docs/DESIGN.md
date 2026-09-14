# pi-task-monitor 设计

## 目标

`pi-task-monitor` 保存长任务的检查意图，在指定时间唤醒 Pi，并让同一个 monitor 在多次检查和 session 交接后持续工作。

任务检查由 Agent 执行。Agent 被唤醒后可使用 `pi-ssh-remote` 检查远程状态、日志和产物。

## 工作流

1. Agent 创建 monitor，指定名称、首次检查时间和检查提示。
2. Monitor 到期后向所属 Pi session 注入检查提示。
3. Agent 执行检查。
4. 任务仍在运行时，Agent 为同一个 monitor 设置下次检查时间。
5. 任务结束后，Agent 完成 monitor，并记录 `done` 或 `error`；不再需要检查时取消 monitor。

一个长任务始终对应一个内部 monitor ID，并使用唯一任务名称进行 Agent 操作和 TUI 显示。

## Agent 工具

扩展提供一个工具：

```text
task_monitor
```

工具支持以下操作：

| 操作 | 作用 |
|---|---|
| `start` | 创建 monitor |
| `reschedule` | 为现有 monitor 设置下次检查时间；可同时更新 prompt |
| `complete` | 结束 monitor，并记录结果为 `done` 或 `error` |
| `cancel` | 取消 monitor |
| `list` | 列出当前 session 的活跃 monitor |

创建示例：

```json
{
  "action": "start",
  "name": "hotword-pre-asr-e2e",
  "after": "2m",
  "maxChecks": 10,
  "prompt": "使用 remote 检查运行状态、exit_code、日志和 trace。"
}
```

继续检查示例：

```json
{
  "action": "reschedule",
  "name": "hotword-pre-asr-e2e",
  "after": "5m"
}
```

`reschedule` 传入非空 `prompt` 时替换检查说明；省略时保留原说明，空白说明报错。

完成示例：

```json
{
  "action": "complete",
  "name": "hotword-pre-asr-e2e",
  "result": "done"
}
```

## Monitor 数据

每个活跃 monitor 保存：

```json
{
  "id": "tm_a3f82c",
  "name": "hotword-pre-asr-e2e",
  "prompt": "使用 remote 检查运行状态、exit_code、日志和 trace。",
  "ownerSession": "/path/to/session.jsonl",
  "cwd": "/mnt/g/personal/FlexiSLM",
  "dueAt": "2026-08-28T06:30:00.000Z",
  "checkCount": 2,
  "maxChecks": 10,
  "status": "scheduled"
}
```

活跃状态包括：

```text
scheduled → delivering → waiting → scheduled
```

`complete` 和 `cancel` 结束 monitor，并从活跃状态文件移除记录。

## 唤醒

Monitor 到期后，等待可投递时机，再原子声明本次检查。实际发送前持锁重新核对 monitor 的所属 session、claim 和当前投递条件，使用最新检查说明向 Pi 注入包含任务名称的检查消息。TUI 使用任务名称渲染到期消息：

```text
[•]   due  hotword-pre-asr-e2e

使用 remote 检查运行状态、exit_code、日志和 trace。
```

Agent 检查后调用 `task_monitor`：

- 仍在运行：reschedule
- 正常结束：complete，result 为 done
- 异常结束：complete，result 为 error
- 终止监控：cancel

Pi 空闲时开始检查；Pi 正在工作时，到期记录仍保留在 store 中，不提前声明检查或塞入 follow-up 队列。在正常 `turn_end`（包括本轮工具执行结束）重新读取最新状态，通过 steer 投递，避免等整个工具循环结束才处理。运行中的工具不会被打断。

- 每个边界最多投递一个 monitor，避免本扩展在 one-at-a-time 模式下自行积压多条提醒；Pi 暴露的待处理消息优先。
- 忙时到期不重设零延时 timer；记录下一唤醒时间，由 `turn_end` 或空闲的 `agent_settled` 接续处理。
- timer 与边界处理串行化；等待锁后再次核对状态。已 complete/cancel 的记录不会再投递；尚未投递就 reschedule 的记录使用新时间和新说明。
- 发送前发现当前不再适合投递时，释放本次 claim 并回退本次 checkCount。
- assistant response 以 error/aborted 结束时暂停自动投递，直到新的 agent run 或 session reload，避免立即自动重启。

边界 steer 依赖 Pi 在 `turn_end` handler 返回后读取 steering 队列。`hasPendingMessages()` 在当前 Pi 中反映用户消息队列，不包含其他扩展直接注入的 custom message；本扩展不接管其他扩展的队列。`sendMessage` 为 fire-and-forget，无法确认最终消费或捕获异步发送失败。旧实现已经进入 Pi 队列的提醒不能通过修改 monitor store 撤回。

## Session 延续

Monitor 归属于创建它的 session。

- 新 session 和 fork 接续工作时，活跃 monitor 转移到新 session。
- Resume 时加载目标 session 已拥有的 monitor。
- Reload 时重新加载状态并重新设置计时器。
- Session 恢复时立即处理已经到期的 monitor。

## 持久化

活跃 monitor 和各 session 最近一次完成结果及任务名称保存在：

```text
~/.pi/agent/task-monitors.json
```

每次更新执行以下步骤：

1. 获取状态文件锁。
2. 读取最新状态。
3. 声明或更新 monitor。
4. 写入临时文件。
5. 原子替换状态文件。
6. 释放文件锁。

到期声明记录执行者和声明时间，防止正常情况下多个 Pi 进程同时声明同一检查。声明超时仍沿用 lease 恢复机制；进程崩溃或发送后落盘失败时不保证严格 exactly-once。

## TUI 显示

Footer 显示 monitor 状态和任务名称：

```text
[•]   running  hotword-pre-asr-e2e
[✓]   done  hotword-pre-asr-e2e
[!]   error  hotword-pre-asr-e2e
```

状态更新规则：

- 当前 session 存在活跃 monitor 时显示 `[•]   running` 和下一次到期任务的名称。
- 最近一次完成结果为 `done` 时显示 `[✓]   done` 和任务名称。
- 最近一次完成结果为 `error` 时显示 `[!]   error` 和任务名称。
- Monitor 投递失败时结束 monitor，并记录任务名称和 `error`。
- Monitor 状态恢复失败时显示 `[!]   error`。
- 取消最后一个活跃 monitor 时清除 Footer 状态。
- Resume 和 reload 时从状态文件恢复 Footer 状态。

工具调用、工具结果和到期消息使用任务名称作为可见任务标识。`task_monitor list` 在 Agent 结果中保留 monitor 数据，在 TUI 中显示任务名称和状态。

# Subagent seam

`@tnega/subagent` 定义 `ctx.subagents`，`@tnega/subagent-local` 提供工作区内的实现，
`@tnega/tool-subagent` 暴露 `spawn_subagent`、`list_subagent`、`send_agent_message`。
Provider 与 Consumer 只依赖 Definition，组合层选择 Provider。

每个子代理保存在 `.tnega/subagents/<id>/session.jsonl`，同目录有 `artifacts/`。
`spawn` 从空对话开始；`fork` 在新 Session 的 checkpoint 中复制父 Session 已完成的 turn。
两种模式均与父 Agent 共享 Workspace 文件，写文件时应分配不重叠的范围。

普通 Agent 在开始较大任务时主动寻找适合独立上下文的调查、实现分支或验证，
有收益时先调用 `spawn_subagent` 派工，再继续自己的工作。小任务与紧密关联的步骤
由当前 Agent 完成，父 Agent 始终负责整合与验收；并发只用于范围独立的任务。

父子消息写入收件方的 durable inbox，内容按数据写（字段、路径、结论），不是给人读的成品。
仅相邻父子可互发消息。子代理结束时，Provider 把最终答复写入父 Agent inbox：超过 1200 字符
只送行边界上的开头，并附 `read_subagent_result` 的续读位置，因此长结果可恢复，不会静默截断。
`audience: 'user'` 是唯一例外 —— 那时子代理写的是用户要读的交付物。父 Agent 通过
`list_subagent` 查询运行状态，可传 `wait_ms` 做最长 30 秒的有界等待，不订阅子代理事件。
`spawn_subagent` 的 `profile` 选一种专门的子代理（`ctx.subagents.profiles()` 列出）：它有自己的附加指令、只看见并只能调用自己的工具（名字或 `browser_*` 这样的前缀），可跑在另一条模型路由上；profile 记在子代理 Session 里，恢复时照样生效。宿主在有浏览器时提供 `browser`。
子代理可在进程重启后按 Session 恢复。默认最多 3 个并行子代理、嵌套深度 2；
Shell 和网络工具按子代理创建时的权限拦截，恢复不会扩大权限。

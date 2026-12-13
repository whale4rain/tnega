# `@tnega/tool-catalog`

延迟加载工具：大而少用的工具族（所有 MCP 工具、`browser_*`、`computer_*`、`office_*`）不进请求，
模型用 `tool_search` 按需加载。由 `runtimeCapabilities` 的 `toolCatalog: true` 挂载（Web 宿主与 Project 宿主都开）。

## 模型看到什么

- `tool_search` 的描述里带一份简短目录：工具少时每个一行（名字 + 第一句说明），超过 40 个按工具族只列名字。
- `select:a,b` 按名字加载，关键词按名字优先、说明其次排序，`+word` 要求名字里有这个词。
- 结果 `{ loaded, tools, note? }`：`loaded` 在最前，`tools` 是完整定义。已加载的工具从下一步起出现在工具列表**末尾**，按加载顺序。
- 模型直接调用一个还没加载的延迟工具也能执行（DeepSeek 实测会这样做），调用后同样算已加载。

## 缓存规则

- 目录按「请求帧」冻结：Agent 的第一次请求，之后每次压缩（`agent/context-compacted`，以及压缩线程的 `agent/frame-built`）重建。帧内工具增删不改目录（`reason: 'tools'` 的 `agent/frame-built` 也不重建）。
- 加载的工具追加在帧内工具之后，请求头部不动。
- 哪些工具已加载从请求自己的消息里读（`tool_search` 结果与直接调用），所以能从 Session 重放，压缩丢掉那些消息时加载也随之重置。
- 工具变化时在对话末尾加一条 `system` 通知（`plugin:tools-changed`）。不用 `user` 角色：轮首会和用户自己的消息连成两条 user 消息；轮中 OpenAI 风格适配器在用户消息前丢掉本轮的 `reasoning_content`，DeepSeek 的缓存前缀因此失效（实测 13,440 → 8,704 命中）。

Anthropic 协议的适配器只把对话开头的 system 消息放进 `system` 字段；之后的 system 消息留在原位，作为用户侧的 `<system-reminder>` 文本块，同样不改请求头部。

目录与可加载范围只取本 Agent 请求里看得到的工具（其他监听者按角色、Project 线程收窄之后），外加帧开始后新注册的工具。

工具自己的 `metadata.deferred`（true / false）优先于名字规则。`tool_search` 不参与溢出（`tool-spill`），在只读权限下也直接放行，加载后的工具仍各自过权限守卫。

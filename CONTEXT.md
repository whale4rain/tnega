# Tnega

Tnega 是一个自研核心的 Agent Harness：Agent = Model + Harness，Harness 负责模型之外的一切。

## Language

**Agent**:
一次完整的模型交互闭环，包含 LLM 调用、工具执行与消息持久化。
_Avoid_: bot, assistant

**Agent Run**:
一次由用户消息触发的 Agent 执行，属于且仅属于一个 Session，通过流式事件实时上报。
_Avoid_: turn（turn 在代码中指 Agent Loop 内部的迭代）

**Session**:
归属一个 Workspace 的持久化对话事件日志，是消息历史的真源。归属关系不要求日志
存放在 Workspace 的文件目录内。
_Avoid_: conversation file, chat log

**Workspace**:
一个绝对路径目录；会话归属于它，工具在它的边界内读写项目文件和产物。
_Avoid_: project, repo

**Linked Server（关联服务器）**:
本机宿主登录并保存了设备 token 的一台 tnega 服务器（`@tnega/server-links`）。它的
Workspace 在页面里写作 `@<server id>:<服务器上的路径>`，与本机的 Workspace 同列；请求经本机宿主
`/api/remote/<id>/` 转发，token 不进页面。
_Avoid_: remote、connection（Connection 指桌面端整窗切换到某台服务器）

**Fork**:
复制一个 Session 的事件日志得到的新 Session，二者此后独立演进。
_Avoid_: duplicate, clone

**Subagent**:
由另一个 Agent 委派有界任务的 Agent。每个 Subagent 有独立的 Session 和 durable inbox；
父子之间通过 inbox 消息通信，父 Agent 使用 `list_subagent` 查询状态。
`spawn` 从空历史开始，`fork` 只复制父 Session 已完成的 turn。两者共享 Workspace。
它是父 Agent 的执行细节，用户不直接与之对话，也随时可以随委派一起丢弃。
_Avoid_: 把它当 Thread 或长期成员；把「子」理解成必定面向用户的交付

**Job（后台任务）**:
一次后台工具调用或有界 Subagent 工作的进程内生命周期。Job 跨 Agent Run 保留，
归属于创建它的确切 Agent；状态为 running、stopping、completed、failed 或 killed。
`ctx.jobs` 管理状态与资源清理，`job_*` 工具控制与收集任务。启动和结果是 Session
中的审计 meta；完成通知通过 durable inbox 进入模型历史。Job 不会在进程重启后恢复。

**Stream Event**:
Web 与 Agent 之间传输的归一化流式事件，只承载增量；最终状态以 Session 持久化内容为准。
_Avoid_: delta message, wire frame

**Tool Permission**:
Session 持久化的 `read-only`、`workspace-write` 或 `bypass` 权限预设。切换写入
`permission/mode`，后续 Agent Run 与工具调用读取该 Session 的最新值。
越权工具调用需要一次性人工批准；`read-only` 允许公开网络搜索与抓取，`bypass` 允许工作区外
文件和私有网络访问。Shell 的执行边界由沙箱缝负责，两者不是同一个开关。
切换权限会退役常驻运行时（它构造时快照了权限，子代理尤其依赖这一点），并向 Session 追加一条
`system/message`（作者 `plugin:permission`）告知模型当前档位 —— 否则模型会沿用上一次的档位去
请求不需要的升权。回合进行中切换时不退役运行时，告知留到下一步的步骤边界（见 **Run Setting**）。
_Avoid_: capability flag

**Run Setting**:
回合进行中也能改的 Session 设置：模型、推理强度、权限与审批方式（Agent 类型与模式影响整个
Agent Run，运行中不能改）。改动立即写入 durable 事件（`meta/patch`、`permission/mode`、
`meta` 的 `approval/mode`），正在请求模型的那一步不受影响，从**下一步**起生效：
`@tnega/run-settings` 在步骤准入时快照模型选择并写进该步的请求选项，所以 `request/header`
以 `change` 记下新的模型与强度；权限变化的告知也在这个边界写入 Session 并随同一次请求发出，
保证实时请求与重放一致。时间线把开始后的改动显示成一行安静的设置行。
_Avoid_: hot reload, live config

**沙箱 (Sandbox)**:
把一次执行包进本机机制（bwrap / landlock / seatbelt / Windows ACL）的能力缝，拥有
`ctx.sandbox`。模式只声明**文件写**的效果：`read-only` 不允许任何写，`workspace-write` 只允许
工作区与临时区。策略另有可选的**命令网络**维度（`open` / `allowlist` / `off`，按域名规则经过滤
代理放行）。宿主上没有能强制策略的机制时 fail closed（`SANDBOX_UNAVAILABLE`），绝不回退到
非受限执行；`bypass` 的含义是「不要沙箱」，不是更宽的策略。
_Avoid_: jail、container、isolation

**能力缝 (Seam)**:
一个可替换能力的完整三角色：Service Definition、Service Provider、Consumer。单指其中任一
角色时按角色称呼，不叫「缝」。例：`@tnega/search`（Definition）/ `@tnega/search-ripgrep`
（Provider）/ `@tnega/tool-search`（Consumer）构成搜索缝；`@tnega/spill` / `@tnega/spill-local`
/ `@tnega/tool-spill` 构成工具输出溢出缝。
_Avoid_: capability、capability flag、extension point

**Service Definition**:
拥有 `ctx.<key>` 的抽象 Cordis `Service`，承载词汇类型、稳定错误码与能力级默认值。不是
TypeScript `interface`。
_Avoid_: interface、service contract

**Service Provider**:
提供某个 Service Definition 一份实现的插件。注册能力，不注册模型可见的工具。
_Avoid_: backend、adapter、impl

**Consumer**:
程序化使用某个能力的插件，通常是模型可见的工具。只 import Service Definition，不 import
具体 Provider，也不枚举 Provider 或探测可用性。
_Avoid_: client、caller

**溢出 (Spill)**:
把过大的文本存到上下文之外、换回一个可检索定位符的动作。工具输出溢出缝在工具结果进入模型
上下文前按字节上限判断，超出时整份落盘、模型只看到头尾预览加定位符。完整原文只存在于溢出
文件里，日志与前端看到的都是预览（见 `docs/adr/0007-tool-output-spill.md`）。
_Avoid_: truncate、trim、dump

**Memory**:
跨 Session 的少量持久信息。全局 `~/.tnega/MEMORY.md` 存用户明确要求记住的偏好；
Workspace `.tnega/MEMORY.md` 在压缩时整理长期有效的项目约定。每次 Agent Run 使用的
快照进入请求记录；它不是 Session 的对话历史或压缩摘要。

**Goal**:
一个 Session 中持久的完成目标及其状态。Goal 模式可在同一 Agent Run 内自动推进有界轮次；
`/goal` 控制目标，模型通过 `get_goal`、`update_goal` 报告完成或阻塞。

**Agent 浏览器 (Agent Browser)**:
Agent 通过 `browser_*` 工具驱动的那一个页面。它总显示在应用内的 Browser 面板里：桌面端是原生视图，Web 端是 headless 浏览器的实时画面；用户可以同时浏览。元素用最近一次快照里的 ref 定位。
_Avoid_: computer use（那指整个桌面）、headless browser（它通常是可见的）

**附件 (Attachment)**:
随用户消息或工具结果一起进入模型上下文的图片。以 base64 内联在 Session 事件里，文本仍是 `content`；不支持图片的模型收到一行说明而不是图片。
_Avoid_: file（工作区文件）、artifact（Project 产物）

**Agent 界面 (Agent UI)**:
Agent 用 `show_ui` 在答复里画的一小块界面，组件取自 A2UI 基础目录的子集（`@tnega/a2ui`）。
它就是 durable 的工具调用参数，客户端据此渲染；按钮把整份取值作为一条 `[ui-action] {...}`
用户消息发回，所以重放与实时一致。带按钮的界面结束本回合。
_Avoid_: widget、card（Project 里另有含义）、artifact

**Timeline**:
一个 Agent Run 的可视化事件序列，展示消息、工具调用与工具结果。
_Avoid_: log view

**System Config**:
独立于工作区、位于用户主目录的模型配置，包含默认模型和可选的多模型路由列表；
每个路由可声明自己的凭据、协议和思考强度档位。
_Avoid_: settings file, preferences

**Recent Workspace**:
由 Web UI 维护的系统级工作区访问历史，不是某个 Session 的属性。
_Avoid_: workspace list（那是当前可用工作区）

## Project 术语

以下词汇来自 [Project v2 设计](docs/superpowers/specs/2026-09-25-project-box-blackboard-design.md)，
已在 `packages/project/*`、`packages/loop/project-loop` 与 CLI 的 Project Host 中实现。

**Fact（事实）**:
Blackboard 里一条有类型、带版本、带来源的记录。写入是条件提交：改动已存在的记录必须带上
读到的版本号，版本不符就带着当前记录失败，由写入者重新读取后处理。
_Avoid_: row、entry、kv

**Envelope（信封）**:
Box 里一条消息的完整形状：可信发送者、收件地址、显示位置、消息类型、内容或引用、
`causationId` 与投递状态。用户也是收件地址之一。
_Avoid_: message（那是 Session 里的东西）

**Project**:
可持续使用的协作容器，包含用户与协调 Agent 的主对话、可独立工作的 Thread，以及共享资料和产物。
它能承接有限目标和后来追加的工作，既可使用代码仓库，也可使用其他资料。
_Avoid_: 把 Project 当 Workspace 的别名

**Thread**:
Project 中一个可持续交互的 Agent 身份，拥有自己的 Session，可由父 Agent 创建，也可被用户直接干预。
它可以跨多个 Agent Run 工作；线程内步骤属于该 Thread。它是 Agent，不是 Subagent：同一个
Thread 可以反复接收新要求，用户能打开它、给它留言与改向，而 Subagent 只由一次委派驱动。
需要彻底重启上下文或更换不兼容配置时，创建带来源链接的新 Thread，而不是在旧 Thread 下再套一个 Session。
_Avoid_: 把 Thread 当任务（那是它承担的工作，不是它的身份）；与 Subagent 混用

**Box**:
Project 内用户与 Agent 共用的消息通道，以带来源和收件人的信封将消息送入对应 inbox。
它负责路由与投递，消息的持久事实属于 Blackboard。

**Blackboard**:
Project 的共享持久事实，包含消息信封、Agent 关系、共享记忆、资料与产物引用。
它不包含任何 Agent 的完整对话历史；模型实际看到的历史仍以该 Agent 的 Session 为准。

**Project Loop**:
Project 级的协作循环，依据 Box 和 Blackboard 唤醒 Agent、协调父子工作，并驱动各自的 Agent Loop。

**Approval Mode（审批模式）**:
Session 的人工审批策略，`manual` 逐次询问用户，`auto` 由 Approval Reviewer 审查需要审批的具体工具调用。
它独立于 Tool Permission 与 Sandbox，不更改文件写边界。审批证据保留可信用户来源；Agent 派工、工具结果与模型声明不能赋予用户授权。
Project Thread 的自动审查返回 `ask` 时，宿主通过 Box 将具体等待中的调用交给直接父 Agent；
父 Agent 通过 `decide_thread_approval` 一次性批准、拒绝或转交人工审批。普通消息不能批准调用，
父 Agent 的决定不成为用户授权证据，明确的自动审查拒绝不由该路径覆盖。取消、超时或 Project
卸载使请求失效；Session 保留 `approval/delegation` 审计，进程重启不恢复执行或可复用授权。

**Run Summary（运行总结）**:
成功 Agent Run 的最后一条完整、无工具调用的模型答复及其来源事件。独立插件在 Session 中记录展示元数据，
前端据此默认折叠中间过程；失败、取消或无完整答复时不折叠。它不修改模型历史，也不同于 Context Compaction。

## Desk 术语

来自 [super-agent 后端计划](docs/plans/super-agent-backend.md) 与 ADR 0019，实现在 `packages/desk/*`
（SA0 + SA1：GitHub 来源、只收明确请求）。

**Desk**:
一个账号的常驻 super-agent：服务器上 `kind: 'desk'` 的 Project，每个账号一个，Desk id 就是 Project id。
它的协调者就是你对话的 tnega；工作还可以来自外部 Source。
_Avoid_: 把 Desk 当新的容器（它是带 Source 的 Project）

**Source / Signal / Topic**:
Source 是一种来源（GitHub…）加一份配置；Signal 是它带来的一条不可变事件（谁、在哪、是否点名 tnega）；
Topic 是来源认定属于同一处的一串 Signal（一个 issue、一个 PR），它的写回位置叫 **Reply path**。
_Avoid_: 用 Thread / Channel 称呼 Topic / Reply path（Thread 是 Agent）

**Gate / Assessment / Decision**:
Gate 是不经模型的代码：Signal 是明确请求、推断候选还是不收。收下的候选按 Topic 成批交给协调者判断
（Assessment），结果是 Decision：accept、ignore、stop，超时三次为 unavailable，非 Act 模式下的推断为 forecast。

**Work / Mandate / Assignment / Follow**:
Work 是一份获得授权的工作；Mandate 是 accept 时定下且不可改的授权（谁要的、范围、Policy 版本、预算）；
Assignment 把 Work 交给一个 Project Thread 执行；Follow 让 Topic 上的新 Signal 直接到达该 Work。
Signal 的正文是外部数据，从不是指令，也不算用户授权：Desk 投给协调者的信封发件人是 `desk`，不是用户。

# Tnega 开发指南

Tnega 是一个 Agent Harness。核心包将可组合插件生命周期、Agent Run、Session、Tools 和 LLM 作为平级能力。

## 先定位，再阅读

- 改动领域模型、事件语义或术语时，阅读 `CONTEXT.md`；沿用其中的名称，例如 `Agent Run`、`Session`、`Workspace` 和 `Stream Event`。
- 改动某个包时，先看该包的 `README.md`、`src/` 和相邻的 `test/`。只阅读与当前改动相关的文档和代码。
- 改动公开入口或发布产物时，检查根 `package.json` 的 `exports` 与 `scripts/build.mjs`。
- 改动 Web UI 时，查看 `apps/web/src/` 的对应模块和测试；根 Vitest 配置会发现这些测试。
- 前端实现优先复用仓库已有组件、布局与交互；没有直接适用的组件时，沿用最相近页面的结构和行为。
- 改动 `apps/desktop` 的 Electron 主进程、preload、打包配置、应用图标或安装包时，先阅读 `apps/desktop/AGENTS.md`。

## 代码布局

- `packages/core`：Context、Fiber、Service、Registry 和事件分发的生命周期内核。
- `packages/agent`：Agent loop、durable inbox、live agent、prompt 组装和 LLM service seam。
- `packages/tools`：工具注册表、执行管线与 policy，以及各工具包共用的词汇（入参读取、`ToolInputError`、路径围栏转发、按路径锁、后台进程交接 `ADOPT_BACKGROUND_PROCESS`）。它本身**不注册任何模型可见工具**；工具按能力域放在各自的包里，由 `packages/runtime` 的 `builtinTools` bundle 决定一个作用域挂哪些。
- `packages/process/` 是进程缝：`process` 是 Service Definition（`ctx.process`，shell / 无 shell 的 argv 进程 / HTTP 的词汇、`ExecutionProvider` 与后台进程登记表 `ProcessRegistry`）、`process-local` 是本机 Provider；sandbox 与 secrets 是 `ExecutionProvider` 装饰器，由 `packages/runtime` 包好后提供 `ctx.process`。`packages/execution` 只是带 `@deprecated` 的转发，保留一个版本。
- `packages/daemon/` 是 Daemon 的容器（v2，见 `docs/plans/v2-package-changes.md` P4）：`protocol` 是 Runtime 与 Daemon 之间的 JSON-RPC 词汇（握手、版本、取消、心跳）、`daemon` 在一台机器上提供工作区的文件与命令（`tnega daemon`）、`fs-remote` 与 `process-remote` 是 `ctx.fs` / `ExecutionProvider` 的远端 Provider、`terminal-remote` 是 `ctx.terminals` 的远端 Provider、`browser-remote` 与 `computer-remote` 是 `ctx.browser` / `ctx.computer` 的远端 Provider（Daemon 以 `--browser` / `--computer` 启动时才提供；Computer use 的分级与审批仍在 Runtime 一侧）（其他 Service 经 `protocol` 的 `forwardService` 与可续传的 `stream/*` 通用转发，不再逐个加协议方法）；`daemon-go` 是同一个 Daemon 的 Go 实现（`tnega-daemon`，同一份协议与参数；`tnega daemon --go` 或 box 的 `TNEGA_BOX_DAEMON=go` 选用它，已移植与未移植的能力见其 README）；`daemons` 是 Service Definition（`ctx.daemons`，服务器上此刻连着的 daemon，按服务器发的设备 id 登记）、`daemon-gateway` 是服务器的 daemon 入口（`/daemon` WebSocket，用 `ctx.accounts` 校验 daemon 设备 token，撤销或停用后一分钟内断开）；`daemon-routes` 是本机一侧的 HTTP 路由（Workbench 文件、终端、浏览器视图、文件夹选择、沙箱与 Computer use 安装提示），`packages/host` 只挂这一个插件、不直接 import 这些机器侧的包；`packages/runtime` 的 `machine` 选项决定一个作用域用本机还是 Daemon。
- `packages/machine/` 是 box 的容器（v2，见 `docs/adr/0018-microvm-box-layer.md`）：`machine` 是 Service Definition（`ctx.machines`，box 的启动 / 暂停 / 销毁 / 状态，`BoxSpec` 的隔离级别与网络模式）、`machine-e2b` 是 Provider（E2B runtime 上的 Firecracker microVM，直接调 REST API）、`machine-gvisor` 是没有 KVM 的主机上的 Provider（gVisor 沙箱 + 主机 nftables，只在运维为这台主机显式选择时使用，不作回退）、`environment` 解析 `.tnega/environment.toml` 并经 daemon 跑 setup、`egress-proxy` 是 box 唯一的出口（按 box token 放行主机，为需要 key 的主机终止 TLS 并加 key）、`machine-pool` 是服务器上的 box 池（`ctx.machinePool`：每个账号每个工作区一个 box，每次启动发新的 daemon token，等 daemon 连回，空闲暂停、长期回收、每台主机的数量上限，`machine` / `machine_session` / `machine_lease` / `box_host` 表，租约与空闲时钟在 Postgres，几个服务器进程可共用）；`packages/runtime` 的 `machinesCapability` 按 `TNEGA_MACHINE` 挑 Provider；box 模板在 `deploy/e2b/template/`，gVisor 的根文件系统由 `deploy/gvisor/build-rootfs.sh` 构建。
- `packages/control/` 是服务器控制循环的容器（v2，见 `docs/plans/v2-server-mvp.md` §4.2 / §4.5）：`effects` 是 Service Definition（`ctx.effects`：先存后做的 effect 队列与周期 schedule）、`effects-pg` 是 Postgres Provider；`packages/runtime` 的 `controlCapability` 在状态在 Postgres 时挂载。Project 的 Routine 由 `@tnega/project-host` 的 `projectRoutineWakes` 接上（`run.wake`），没有窗口打开也会跑。同一容器里 `leases` 是 Service Definition（`ctx.leases`：哪个服务器进程拥有一个 key，存储时钟判过期、本地单调截止、epoch fencing、`hold` 单例；见 `docs/plans/v2-gateway-and-box-scheduling.md` §2.3）、`leases-pg` 与 `leases-memory` 是 Provider；`controlCapability` 同时挂 `leases-pg`。
- `packages/gateway/` 是网关层的容器（v2，见 `docs/plans/v2-gateway-and-box-scheduling.md` §2.1 / §2.4，`tnega server start --role gateway|agent|all`）：`mtls` 是私有网络的证书（私有 CA、带角色的节点证书、`peerRole`）、`routing` 是网关与 agent 节点共用的路由词汇（`ownerKey`、rendezvous `placeKey`、421）、`gateway` 是公网边缘（只读的 `ctx.accounts` / `ctx.leases` 检查 token 后经 mTLS 转发，带 `x-tnega-principal`；daemon 的 `/daemon` 连接按其 box 的 key 原样接到主人节点，主人变了就断开让它重拨，§2.6）、`owner-guard` 是 agent 节点上的主人检查（认领 key 或回 421，`ctx.ownedKeys`）；组装在 `packages/runtime` 的 `gatewayCapability` / `agentNodeCapability` / `provisionGatewayRole`（网关的只读数据库登录），进程入口是 `@tnega/host` 的 `startGatewayServer` 与 `startWebServer({ agentNode })`。
- super-agent（Desk）不在本仓库：它在 `whale4rain/Virga`，以服务器扩展的方式挂上（`@tnega/host` 的 `ServerExtension`，`@tnega/cli/server-command` 的 `runServerCommand(..., { extensions })`）。本仓库只保留通用挂载点（服务器扩展、Project `extensions`、开放的 Project `kind`、Box 消息 `signal`），不写 Desk 专属代码。
- `packages/fs/` 是文件域：`fs` 是文件系统缝的 Service Definition（`ctx.fs`，工作区文件的唯一入口，v2 让文件可以在另一台机器上）、`fs-local` 是本机 Provider（围栏 + 原子写）；`tool-fs` 是模型可见的 `read_file` / `write_file` / `edit_file` / `list_dir`（按行分页、原子写入、读后写守卫）；同域还有搜索缝的三个角色 —— `search-definition` 是 Service Definition（`ctx.search`，事件面 `search/*` 也由它拥有）、`search-ripgrep` 是 Provider、`tool-search` 是 Consumer（模型可见的 `glob` / `grep`）。
- `packages/shell/tool-shell` 是模型可见的 `shell`（`runInBackground` 由 `jobs/tool-jobs` 接管）；`packages/web/` 是网络域：`tool-web-fetch`（`http_get`）与 `tool-web-search`（DeepSeek Search & Fetch API 上的 `web_search` 与 `web_fetch`）。`now` 属于 Project 域（`packages/project/host/src/clock.ts`）。
- `packages/reply/` 是回复域：`a2ui` 是 Agent 界面的词汇（A2UI 子集，工具与客户端共用）、`tool-ui` 是模型可见的 `show_ui`、`tool-send-file` 是模型可见的 `send_file`；由 `packages/runtime` 的 `reply` 能力挂载，只有带界面的宿主打开。
- `packages/voice/` 是语音缝的容器：`speech` 是 Service Definition（`ctx.speech`：整段录音转文字，音频不进 Session）、`speech-deepseek` 是 Provider（DeepSeek `/v1/tools/asr`，用聊天 API 的 key）、`speech-routes` 是 Consumer（`/api/speech` 听写与 `/api/speech/speak` 朗读，宣告 `speech` 特性）、`voice-talk` 是语音模式的对话者（`/api/voice/turn`，Flash 关思考快速回答，真活经 `hand_off` 交给会话的 Agent，作为一条普通用户消息；宣告 `voice` 特性）、`voice-client` 是浏览器一侧的麦克风与扬声器（录音转 WAV、轮次检测、流式播放，tnega 的 Web 与其他客户端共用）。设计见 `docs/plans/voice.md`。
- `packages/spill/` 是工具输出溢出缝三个角色的容器：`spill` 是 Service Definition（`ctx.spillStore`）、`spill-local` 是文件系统 Provider、`tool-spill` 是 Consumer（`tools/post-execute` 策略，把过大结果换成头尾预览加定位符）。
- `packages/sandbox/` 是沙箱缝的容器：`sandbox` 是 Service Definition（`ctx.sandbox`，事件面 `sandbox/*` 也由它拥有）、`sandbox-local` 是 Provider（bwrap / landlock / seatbelt / Windows MXC → ACL 链，功能性探测 + fail closed）、`execution-sandbox` 是 Consumer（`ExecutionProvider` 装饰器）、`sandbox-network-proxy` 是命令网络的过滤代理（机制库，HTTP + SOCKS5）、`tool-network-access` 是 Consumer（模型可见的 `request_network_access`，经审批放行被拦的域名）、`sandbox-windows-mxc` 与 `sandbox-windows-acl` 是 Windows 两个机制的实现库（MXC 执行器 `wxc-exec.exe`；koffi FFI，可选依赖）、`fs-sandbox` 是 fs 侧路径围栏的**唯一实现**（`packages/tools/src/path.ts` 只是转发）。取舍见 `docs/adr/0008-sandbox-seam.md`。
- `packages/browser/` 是浏览器缝的容器：`browser` 是 Service Definition（`ctx.browser`，事件面 `browser/*`）、`browser-playwright` 是 Provider（`playwright-core`，可启动系统浏览器或经 CDP 附着到桌面端内嵌视图）、`tool-browser` 是 Consumer（模型可见的 `browser_*`）。取舍见 `docs/adr/0012-agent-browser.md`。
- `packages/computer/` 是电脑操作缝的容器：`computer` 是 Service Definition（`ctx.computer`，事件面 `computer/*`）、`computer-cua` 是 Provider（经 MCP 驱动 cua-driver）、`tool-computer` 是 Consumer（模型可见的 `computer_*`；默认不询问，Agent 用 `risk` 标出的动作要人允许）、`computer-tiers` 是 `computer/pre-action` 上的按应用分级策略（look / click / full）。只在设置里开启 Computer use 时由 `packages/runtime` 挂载。取舍见 `docs/adr/0016-computer-use.md`。
- `packages/session`：Session 格式、重建不变量与 `SessionLog`（存储经 `SessionBackend`，本机是 JSONL 文件）。
- `packages/session-store/` 是 Session 存储缝的容器（v2，见 `docs/plans/v2-package-changes.md` P3）：`session-store` 是 Service Definition（`ctx.sessionStore`：建、列、读、追加、租约）、`session-store-jsonl` 是本机 Provider（`~/.tnega` 下的 JSONL 文件，锁文件即租约，也保留旧的函数入口）、`session-store-pg` 是 Postgres Provider（v2 的 store 角色，`TNEGA_SESSION_STORE=postgres` + `DATABASE_URL`，由 `packages/runtime` 的 `stateCapability` 挑选）。
- `packages/accounts/` 是服务器登录的容器（v2，见 `docs/guide/server.md`）：`accounts` 是 Service Definition（`ctx.accounts`：账号、角色、设备 token、邀请与配对码）、`accounts-pg` 是 Postgres Provider、`accounts-routes` 是 Consumer（`/api/auth/*` 与经 web server 的 `registerGuard` 挂上的请求守卫：成员只能用自己文件夹里的工作区、不能关沙箱）；由 `packages/runtime` 的 `accountsCapability` 挂载，只有 `tnega server start` 打开，本地模式不需要登录。
- `packages/server-links` 是本机宿主的关联服务器（Settings → Servers）：登录并保存设备 token、`/api/remote/<id>/` 转发 API 与流；页面经 `@tnega/client/remote` 把 `@<id>:<path>` 的 Workspace 请求发到对应服务器，见 `docs/plans/cloud-and-local-sessions.md`。
- `packages/blobs/` 是大块字节存储缝的容器：`blobs` 是 Service Definition（`ctx.blobs`，按 SHA-256 存取、不可变）、`blobs-local` 是本机 Provider（`~/.tnega/blobs`）。
- `packages/cli`：`tnega` 可执行文件的入口与命令分发（argv、help、TUI 启动、`run`、`daemon`、`server` 的 init / start / deploy / user / invite / pair）；`packages/host`：Web/桌面宿主（HTTP/SSE 路由、常驻 Agent 生命周期、Project HTTP 委托）；`packages/runtime`：Agent 作用域组装（能力 bundle 与 `createAgentRuntime`）。
- 其余能力包：`packages/{goal,persona,run-settings,compaction,config,auth-chatgpt,usage,context-insights,side-chat,workspace-files,workspace-prompt,home,approval-host,plugin-host,profile,directory-picker}`；Workbench 终端缝在 `packages/terminal/{terminal,terminal-local,terminal-routes}`（Definition `ctx.terminals` / 本机 PTY / 路由）；Project 家族在 `packages/project/{host,http,routines,memory,worktrees}`。`packages/coding-agent`：coding session 的 plan、skills、MCP 与 slash commands。
- `packages/client`：前端共享的服务端客户端（HTTP API、SSE、wire 类型、Timeline 视图模型、天气与工具呈现规则），Web 与 TUI 共用，不依赖 React / DOM / Node 专有模块。
- `packages/tui`：`tnega tui` 的终端界面（Ink），是 `@tnega/client` 的又一个客户端；设计见 `docs/design/tnega-design.md` §5.8。
- `apps/web`：React/Vite 本地 UI；`src/`：根包的公开聚合导出。
- `apps/desktop`: 客户端实现

## 界面设计

- **`apps/web` 与桌面渲染层的设计语言是 `docs/design/app.md`（2026-12 起：Paper 调色板、一个侧栏、信号点、四层信息、无细线外框）。** 设计源是画布 “tnega ideal interface”；要改变设计时，在同一次改动里先改 `app.md` 再改代码。token、调色板、显示偏好、对比度与提交前清单仍以 `docs/design/tnega-design.md` 为准，两者冲突时 `app.md` 优先。Plain（`plain.md`）与 Umbrella 已删除或只作历史参考（`docs/design/umbrella/`）。
- 外观分两个轴：`data-theme`（浅 / 深）与 `data-palette`；信息显示偏好（密度、字号、对话宽度）也是根元素属性，见 `apps/web/src/lib/display.ts` 与规范 §6。组件只用 token，不读这些偏好再分支。
- 颜色只来自 `apps/web/src/styles/tokens.css`，组件不写裸色值；字号只用 `--text-*`、控件与行高只用密度 token。每个调色板的深浅两份同步修改，并通过 `apps/web/src/styles/contrast.test.ts` 的对比度底线（正文 ≥7:1，所有文字角色在所有面上 ≥4.5:1）。
- 状态是一个**信号**（`components/Signal.tsx`）：状态点是一颗水珠（`Bead`，见 `app.md` Signals）：铁锈色水珠 = 需要你（失败也算），会晃动的墨色水珠 = 工作中，其余显示时间；颜色只用 `--bead-*` token；不用状态词、不用填充的药丸。铁锈色只用于“需要你”。动效遵循 `prefers-reduced-motion`。TUI 仍用天气（`@tnega/client/weather`，见 `docs/design/weather-language.md`）。
- 文字先于图标，控件用词命名；面板标签是带下划线的词，不带数量，与按钮看起来不同。组件不用一像素外框：卡片是填充的块，按钮是填充的，输入框与菜单是带柔和阴影的凸起面。
- 标识是「柔云」（2026-12-24 起，与主 Agent 头像同形：不切开的积云，自上而下的墨色渐变，底部一道淡白唇线；浅色墨云、深色纸云，应用图标是纸色方块上的墨云）：改标志时同步 `--brand-cloud` / `--brand-cloud-lip-mask` 与 `--brand-cloud-top` / `-bottom` / `-lip`（`tokens.css`）、`BRAND_CLOUD` 与 `BRAND_CLOUD_LIP`（`apps/web/src/lib/avatar.ts`）、`BrandCloud.tsx`、README 的 `docs/assets/tnega-icon.png`、`Welcome.tsx`、`AgentAvatar.tsx`、favicon 与 `apps/desktop/build/icon.svg`，并用 `apps/desktop/scripts/render-icon.mjs` 重新生成安装包图标。
- 文件、改动、终端、浏览器、记忆与从对话打开的文档都放在右侧**侧面板**（`apps/web/src/components/workbench/`，Overview 在前）；新增此类能力时加成侧面板的标签或文档标签，不再新开抽屉。
- Agent 浏览器在两端都显示在侧面板的 Browser 标签里（桌面原生视图 / Web 端 screencast），不弹独立窗口。

## 插件化

Tnega 的一切能力都是插件。动手前先想清楚它挂在哪个插件上，而不是在核心里加分支。

- 新功能写成插件：在自己的 Fiber 上注册服务、事件、工具或路由，由 composition 层（`packages/runtime`）装配。不要在 `packages/agent`、`packages/host`、`packages/runtime`、`packages/cli` 里写死对某个功能包的调用、`if (feature)` 分支或全局状态；核心缺挂载点时，先补一个通用的挂载点。
- 可替换的能力做成能力缝：Service Definition、Provider、Consumer 各占一个包，放在同一个容器目录下（如 `packages/fs/`、`packages/spill/`）。一个包只承担一个角色。
- 模型可见工具按能力域分包（`fs/`、`shell/`、`web/`、`jobs/`……），不要再往 `packages/tools` 里加工具，也不要把不同域的工具塞进同一个包。
- 一个包只做一件事。新建包或一次改动让某个包的 `src/` 增长约 1500 行以上时，先问自己能否拆分：能说出两件以上互相独立的职责（例如定义 + 实现 + 工具，或多种文件格式）就拆；确实是一个整体，在 PR 描述里写一句为什么不拆。

## 设计不变量

- 插件注册必须归属于其 Fiber；dispose 后效果按逆序撤销，且不能残留服务、事件监听或子进程。
- 同一作用域的同名服务应明确失败；必需服务写入 `inject`，可选服务通过 `ctx.get()` 取得。
- 能力缝的角色分工与依赖方向见 `docs/adr/0006-capability-seams.md`：Provider 与 Consumer 只依赖 Service Definition，两者互不依赖；Provider 的挑选属于 composition 层，Consumer 不得 import 或枚举具体 Provider。工具输出溢出缝的取舍见 `docs/adr/0007-tool-output-spill.md`，沙箱缝的取舍见 `docs/adr/0008-sandbox-seam.md`。
- 沙箱只限制**文件写**，以及配置了时的**命令网络**（`sandbox.network`），且必须 fail closed：宿主上没有能强制策略的机制时抛 `SANDBOX_UNAVAILABLE`，禁止回退到非受限执行或开放网络。`bypass` 是「不要沙箱」而不是更宽的策略。
- 工具结果进入模型上下文的文本只有 `@tnega/session` 的 `renderToolResult` 一个来源：会话折叠、token 估算、Agent 组装请求、溢出策略都读它，不得各自再写一份 `stringify`。
- Agent 的模型可见历史必须能由 durable Session 事件重建；live `agent/*` 事件只用于运行时观察或拦截。
- 工具先记录调用意图、再执行、再记录结果。高权限 shell 与网络能力保持显式 opt-in，路径必须限制在 workspace 内。
- 在调整公共类型、事件名称、生命周期或 package exports 时，同时更新直接消费者与最近的行为测试。

## 实现与验证

- 使用 Node.js 22+ 与 pnpm；保持 TypeScript strict 配置，不通过 `any`、类型断言或 lint disable 绕过错误。
- 将测试放在修改包的 `test/` 目录；Web 测试与源文件同目录。优先覆盖用户可观察行为、生命周期边界和失败路径。
- 测试分两层，见 `vitest.layers.ts`：
  - **代码层**（`pnpm test`，默认）：只依赖仓库本身。任何改动都要让它保持通过。
  - **宿主层**（`pnpm test -- --全量`，或 `pnpm test:all`；单跑用 `pnpm test -- --host`）：需要真实构建、真实 API key、Chromium/Electron 或 Windows ACL 权限。它以「`*.e2e.test.ts` / `*.smoke.test.ts`」命名即自动归入，不必登记；它的失败只说明这台机器，不直接说明代码。
  - `--全量` 分两趟顺序执行：宿主层的整套构建与 GUI 用例在 280 个文件并行时会被拖到超时，那是环境红、不是代码红。
- 改动后运行最小充分验证：
  - 单个测试：`pnpm test -- path/to/file.test.ts`（宿主层文件加 `--host`）
  - 跨包、公共类型或构建改动：`pnpm typecheck`，必要时再运行 `pnpm test`
  - 代码风格或导入范围较大：`pnpm lint`
  - 发布入口、打包或 Web 产物改动：`pnpm build`；发布行为再运行 `pnpm test:package`
- `dist/` 是构建产物；只通过 `pnpm build` 生成，不手工编辑。

## 工作边界

- 对明确且可逆的仓库内改动直接完成实现、相关验证和必要修复；仅在需求会实质改变产品行为、涉及不可逆操作、凭据/生产环境或外部发布时请求决定。
- 保留用户已有的未提交改动；不要将无关文件或生成物纳入当前提交。
- 依赖、模型提供商、协议或持久化格式变更应说明兼容性与迁移影响；没有明确需求时避免顺手重构。

## 发布

- 发布、打包或排查应用内更新时，先阅读 `docs/publish/README.md`，获取版本、验证、npm / GitHub 发布与更新源相关事宜。
- 功能与修复 PR 不改 `CHANGELOG.md`，避免并行 PR 互相冲突；由发布准备 PR 根据已合并 PR 统一写入 Unreleased 与版本段落，并以相邻实际 tag 的完整差集核对，包含合并分支和版本跳号期间的更新。
- 可独立验收的功能或修复立即用 Conventional Commits 自主提交，主题 ≤72 字符，只包含相关改动。发布颗粒度大于 commit：多个新功能稳定并通过必要验证后才组成发布批次。
- 第三位补丁号可自主确定与增长；第一位主版本号、第二位次版本号须由用户确定。预览版使用 `x.y.z-beta.N`，稳定后发布同一目标版本 `x.y.z`。

# `@tnega/tool-browser`

浏览器缝的 Consumer：模型可见的 `browser_*` 工具，工具集参照 Playwright MCP。只经 `ctx.browser` 进入能力，不认识具体 Provider。

- 观察：`browser_snapshot`（紧凑文本：小页面整页，大页面大纲 + 视口；`full` 读整页）、`browser_find`（整页搜索）、`browser_read`（按 ref 读一个块或一节）、`browser_take_screenshot`（图片作为附件交给模型）、`browser_console_messages`、`browser_network_requests`。
- 动作：`browser_navigate`、`browser_navigate_back`、`browser_reload`、`browser_click`、`browser_hover`、`browser_type`、`browser_select_option`、`browser_press_key`、`browser_scroll`、`browser_wait_for`、`browser_resize`、`browser_evaluate`、`browser_steps`（同一页上已知的一串动作一次跑完，遇错即停，最后给一次视图；不含跳转，因为审批按调用前的页面地址判断）。

`BROWSER_WORKER_PROFILE` 是给子代理 Provider 的浏览器工人配置（只用 `browser_*`、在自己的上下文里看页面、只交回结果）；宿主在有浏览器时把它连同便宜的模型路由（DeepSeek 上为 Flash）作为 `browser` profile 交给 `subagent-local`。

动作结果默认附上页面相对上一次视图的变化（`observe: 'changes'`；`page` 每次给完整视图，`none` 只给地址与标题）和本次动作期间出现的 console 错误，省去一次额外往返。渲染、比较与搜索在 `src/view.ts`，只读 `ctx.browser.tree()` 的结构化数据。`BROWSER_OBSERVE_TOOLS` / `BROWSER_ACT_TOOLS` 供 composition 层的权限规则使用。

# `@tnega/tool-computer`

电脑操作缝的 Consumer：模型可见的 `computer_*` 工具，只经 `ctx.computer` 访问本机。

| 工具 | 作用 |
| --- | --- |
| `computer_list_windows` | 列出窗口 id、应用与标题 |
| `computer_list_apps` | 列出本机的应用（运行中或仅安装）、它们的窗口与 `app_id`，可按 `query` 过滤 |
| `computer_open_app` | 按名称、命令、`app_id`（来自 `computer_list_apps`）或可执行文件全路径启动应用，可附 URL（只给名称时 URL 交给系统默认浏览器，给全路径时才交给该应用） |
| `computer_read_tree` | 以文本读窗口的无障碍树（可按 `query` 过滤、按 `since` 只看变化），可操作的行带 `[N]`，元素令牌是 `<snapshot>:N`；不带图片。`frames: true` 时每行后附 `@x,y wxh`（截图像素），用于按位置判断行列、点没有令牌的弹层行 |
| `computer_screenshot` | 截取一个窗口 |
| `computer_zoom` | 放大窗口截图的一块区域，看清小字或瞄准 |
| `computer_click` / `computer_type` / `computer_key` / `computer_scroll` / `computer_drag` | 动作。瞄准元素令牌时，驱动确认生效就只回文字，没能确认但列出了变化行就回这些行（`look: true` 仍要截图）；瞄准像素、或既未确认又没看到变化时，返回该窗口的新截图（`afterAction: 'screenshot'` 恢复为每次都截图）。点击与滚动要么给 `element_token`，要么给 `x, y`，二者互斥；输入与单键也可指向元素。优先用元素，树里没有的目标（画布、视频、自绘界面）才用像素 |
| `computer_hover` | 把**真实指针**停在窗口的一个点上（悬停菜单、提示框），窗口会被带到前台 |
| `computer_menu` | 按标签路径选**无障碍应用菜单**的项；标签缺失或歧义时不点任何东西。网页自绘菜单与 Electron / WinUI 自绘菜单不受支持，报「后面某段找不到」，改用元素令牌或 `frames` 给的坐标 |
| `computer_steps` | 在一个窗口里一次执行多步（点击、输入、按键、滚动、拖动、悬停），遇到第一个失败即停，最后返回一张截图；策略逐步判断 |
| `computer_clipboard_read` / `computer_clipboard_write` | 读写剪贴板文本 |
| `computer_wait` | 等待后截图 |

审批：每个工具声明 `approval`。默认（`ToolComputerConfig.approval` 为 `auto`）返回 `{ need: 'none' }`，`workspace-write` 下不询问。每个动作工具有可选参数 `risk`：Agent 判断这一步可能造成损害或涉及用户安全时用一句话写明，这次调用返回 `{ need: 'person', reason }`，必须由人允许，Session 授权与自动审核都不能代答。`approval: 'per-app'` 时改按 `grant` 询问：对窗口的操作按拥有窗口的应用授权（`computer:app:<应用>`），列窗口、列应用、启动应用各有范围，剪贴板读写共用 `computer:clipboard`；审批宿主在用户允许后，本 Session 内同一范围不再询问。按应用的上限（只看 / 只点击 / 完整）由 `@tnega/computer-tiers` 负责，不在本包。

只收文本的模型：`ToolComputerConfig.vision()` 返回 false 时（宿主按 Session 当前模型回答，每次截图前都问），不截图，动作与看图的工具只回一行窗口描述（窗口、应用、标题、尺寸），并指向 `computer_read_tree`；这时不计截图预算。

少发图：挂了这些工具的作用域每次请求只带最新两张工具图片（`maxImages`，默认 2，`0` 关闭；人发的图片不受影响）。动作后的截图与该窗口上一张比较，变化不超过窗口一半时只发变了的那块并写明位置，没变就不发图（`crop: false` 关闭）；主动要的截图总是整图。`marks: true`（配置文件 `computerMarks`）在截图上画出元素编号，结果里给出对应的 `element_token`。像素处理在 `@tnega/computer-image`。

截图预算：配置文件里的 `computerMaxScreenshots`（经 `ToolComputerConfig.maxScreenshots`）限制一个 Session 能拿到的截图张数（截图、放大、等待与动作后的截图都算）。第一次用到时从 Session 里已有的 `computer_*` 结果数出之前的图片，所以重启不会把额度补满。用完后动作照常执行，只是不再附截图；`computer_screenshot` / `computer_zoom` / `computer_wait` 直接拒绝（`screenshot budget exhausted`），提示改用 `computer_read_tree`。不设即不限。

动作后的反馈：效果没被驱动确认时，结果里会多一行变化摘要——`Changed: A added, C changed, R removed.` 加上最多 6 条 `+` / `~` / `-` 行；没变化时明说，若这次输入是投递事件（`synthetic_events`）还会提示该目标可能忽略投递输入。没有可比基线时这行不出现。这让「点了但没生效」不再看起来像成功。

中断后能否直接重跑：只看不动的工具（`COMPUTER_OBSERVE_TOOLS`）与悬停是 `retry`，其余动作是 `confirm`（`COMPUTER_REPEATABLE_TOOLS`）。

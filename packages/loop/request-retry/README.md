# `@tnega/request-retry`

一步的模型请求在**已经开始输出之后**失败时重发整步（`agent/request-error`）：流半途断开、流没有结束标记就关闭（适配器把这类错误标为 `partial`），
或供应商以错误结束（如 DeepSeek 的 `insufficient_system_resource`）。输出开始前的失败（408 / 429 / 5xx、超时）适配器自己已重试过，这里不再叠加；拒绝类错误和上下文溢出也不重试；其他监听者已做出的决定（溢出压缩）优先。
默认最多 3 次，1 s 起指数退避，单次不超过 15 s。断掉的那次尝试不写进对话，重试的步骤从同一段历史作答。
由 `runtimeCapabilities` 的 `requestRetry: true` 挂载。

适配器只重试「还没产出任何内容」的请求；这个插件补上产出一半后断掉的情况。

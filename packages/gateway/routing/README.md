# `@tnega/gateway-routing`

网关与 agent 节点共用的路由词汇（`docs/plans/v2-gateway-and-box-scheduling.md` §2.2、§2.4）：

- `ownerKey(url, accountId)`：请求需要哪个 key 的主人。带 `workspace` 的 API 请求 → 这个人在这个工作区的 box key（`leaseKeys.box`），这样一次 run 和它 box 的 daemon 总在同一节点；其余请求任何节点都能处理。
- `placeKey(key, nodes)`：没人持有的 key 交给哪个节点——在可服务节点（非 gateway、未 draining、有私有地址）上做 rendezvous hash，每个网关选得一样，节点进出只挪动它那一份。
- `MISDIRECTED`（421）与 `OWNER_HEADER`：agent 节点不拥有 key 时的回答，带上主人的 id。

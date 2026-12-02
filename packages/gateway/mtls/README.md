# `@tnega/mtls`

服务器私有网络的证书（`docs/plans/v2-gateway-and-box-scheduling.md` §2.1、§2.9）：一个私有 CA，给每个角色（`gateway` / `agent`）签一张节点证书，角色写在证书的 OU 里。

- `serverTlsOptions(tls)`：只接受同一 CA 签发证书的门（agent 节点的私有端口）。
- `clientTlsOptions(tls, role)`：拨号时带自己的证书，并确认对端证书的角色是 `role`（按角色而不是主机名认人，节点换地址不必换证书）。
- `peerRole(socket)`：这条连接对端的角色；只认验证过的证书。agent 节点只在对端是 `gateway` 时才相信 `x-tnega-principal`。
- `ensureNodeTls(dir)` / `readNodeTls(dir, role)`：`tnega server init --gateway` 在 `<server>/tls` 里写 CA 与每个角色的证书，私钥只给属主读。
- X.509 只写了够用的部分（`src/x509.ts`，基于 node:crypto），egress 代理的根证书与主机叶子证书也用它。

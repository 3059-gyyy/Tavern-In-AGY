# Security & Compliance Policy (安全与合规策略)

本仓库（`3059-gyyy/Tavern-In-AGY`）为 [`FACK-ANTHROPEEC/Tavern-In-AGY`](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY) 的个人本地化安全加固 Fork，严格遵循原作者的 **Apache License 2.0** 协议与合规底线，并在此基础上进一步执行 **严格纯本机环回（Strict Local-Only）** 策略。

---

## 1. 对齐原作者核心合规底线

1. **100% 官方原生扩展路径**：仅使用 Antigravity 官方公开支持的 `plugin.json`、`mcp_config.json`、`hooks.json`、MCP Apps (`ui://`)、Custom Agents 与 Skills，绝不修改客户端二进制、绝不抽取 OAuth/Cookie/Token、绝不反代 Antigravity API。
2. **严禁作为远程中继 / 反向代理 / 自动化代理外壳（Non-Proxy / Non-Relay / Non-Harness）**：无无人值守自动续跑循环，无定时刷量、并发刷量或 GUI 模拟点击；所有正文创作轮仅由本机用户手动发起。
3. **无内置第三方受版权/违规内容与越狱绕过**：不内置任何角色卡、预设或世界书；用户须自行确保导入的本地资产合法合规并遵守 Google Antigravity 服务条款（ToS）。

---

## 2. 本 Fork 额外强化的严格纯本地化安全护栏

为彻底杜绝任何可能被误判为“远程接口 / 反向代理”的网络暴露面，本分支在代码层实施了以下硬性约束：

1. **物理锁定 `127.0.0.1` 本机环回监听**：
   - 本地浏览器重前端服务（`CompanionWebManager`）强制仅监听 `127.0.0.1`，彻底禁用 `0.0.0.0` 局域网网卡监听与 `cloudflared` 公网隧道（即使旧配置文件残留 `bindMode: "lan"` 或 `publicTunnel: true`，运行时也会被强制收敛为 `loopback` 且 `publicTunnel: false`）。
2. **网关层反代与隧道请求拦截（HTTP 403）**：
   - 任何非环回 Socket 来源、任何携带反向代理/隧道转发头（`CF-Connecting-IP`、`CF-Ray`、`X-Forwarded-For`、`X-Forwarded-Host`、`X-Forwarded-Proto`、`Forwarded`、`Via`、`X-Real-IP` 等）的请求、以及任何非 `127.0.0.1` / `localhost` / `[::1]` 的 `Host` / `Origin` / `Referer` 请求均在网关入口直接返回 `403 Forbidden`，防止反向代理转发与 DNS 重绑定攻击。
3. **移除远程 IM 后台入站触发**：
   - 打包构建脚本不再包含 `sidecars/im-bridge`，`im-bridge-sidecar` 独立入口与 `mcp-server` 均已物理禁用远程 IM（Telegram / 飞书 / Discord / Matrix）入站触发与后台监听。
4. **本机环回通道仍保持端到端认证与加密**：
   - 即使仅限 `127.0.0.1`，浏览器重前端依然采用随机 8 位配对密钥 + 本地 `desktopToken` HMAC 挑战-响应握手、`HttpOnly; SameSite=Strict` 会话 Cookie，以及全链路 **ChaCha20-Poly1305 AEAD** 载荷加密，防止本机其他网页或非授权进程越权访问。
5. **沙箱与隐私隔离**：
   - 角色卡前端组件隔离在 CSP `iframe` 沙箱内；EJS 模板在 QuickJS WASM 隔离沙箱中求值；`.gitignore` 严格排除个人角色卡、预设、存档与密钥文件。

---

## 3. 漏洞与安全问题反馈

如发现本 Fork 的本地隔离边界、加密握手或沙箱逃逸相关安全问题，请通过 GitHub Security Advisories 或 Private Issue 反馈，切勿在公开 Issue 中附带个人凭据、私钥或第三方受版权素材。上游通用问题亦可同步反馈至 [FACK-ANTHROPEEC/Tavern-In-AGY](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY)。

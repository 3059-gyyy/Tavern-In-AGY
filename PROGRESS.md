# Project Progress & Context Snapshot

## 1. 当前状态与里程碑
- **项目基底**：`TavernInAGY` — 基于 Antigravity 原生插件体系（MCP Apps + Local MCP Server + Lifecycle Hooks + Skill + Custom Agents）打造的本地互动小说与角色扮演创作引擎（Apache-2.0，纯本地官方协议，零反代、零凭据抽取）。
- **当前阶段**：`v0.14.5` 已发布在 `main`；当前 **`dev`** 已集成 PR #24 / #25（含非 ASCII 路径修复） / #27 / #28 / #29 / #30，并完成多轮针对「自动化测试测不出来的真实运行时 Bug」与跨 PR 冲突的红队加固（`main` 暂未动）。
- **最近完成（`dev` 集成与深度加固）**：
  - **PR #24 / #25 / #27 / #28 / #29 / #30 全量合并**：集成原生 ST & 酒馆助手运行时兼容、后台助手 `/trigger` 回执、正文方向键导航与 `.jsonl.swipes` 候选（含 Windows Node 24 非 ASCII `unlinkSync` 修复）、插件内检查与一键后台更新器、Windows 面板伪全屏（实验性，默认关闭）、以及原地编辑玩家发言并确认重 Roll。
  - **跨 PR 与真实运行时死角加固**：
    1. **前端与跨 PR 状态机**：修复首次开 `/rp` 侧栏 `panelPreview` 导致 `#send_textarea` 桥接永不挂载（P0）；`installPanelBridge` 改为 `.tavernCardStage` 命名空间解绑保护托管 ST 扩展；`MvuZodRuntimeHost` 补接 `/swipes-go`；Companion 手机端 `send_failed` 自动恢复 `pendingSwipe` 且拆分独立 `playerEditActiveRef`（避免编辑态污染 `imPendingRef` 写回 `turnId`）；PR #30 原地编辑玩家发言补齐 `updateFlowLocked` / `pendingSwipe` / `swiping` 互锁与无卡空 `cardId` 校验；`sendTextToChat` 切卡/切档守卫、`story_app_bootstrap` 精准清 `pendingSend`、`#extensionsMenu` 常驻、`handleSelectGreeting` 并发/更新锁。
    2. **更新器、代理与全屏侧车（Windows 实战）**：修复 `onEarlyExit` `readLockFile` + `launching` 阶段多窗口解锁（P0）；修复 `proxy-fetch.mjs` 代理 `HEAD` + `redirect: 'manual'` socket 泄漏与多代理超时拆分；`ready` 态离线 `.sha256` 安装、`UpdatePanel` 拆分 `submitting`/`pendingSend`、`importLibModule` 失败不永久缓存 `null`、`lifecycle.mjs` `pruneEmpty` 与重试；`panel-fullscreen.ts` 修复 `error`/超时/杂讯 stdout 导致的 `session` 永久卡死并兜底 `SystemRoot` 与 3 级脚本路径，`PanelFullscreen.tsx` 为跨域 iframe 读 `contentDocument` 补 `try/catch`。
  - **基线（已发布至 `v0.14.5`）**：EJS QuickJS 异步 `getwi` 与自检兼容；托管 ST 扩展第三方 `chat/completions`/`embeddings`/`rerank` API 转发；Node 20 CI CDP fallback；384/512 MiB 分片上传与多窗口 `/rp` 接管凭证；秒开优化与移动端 Companion Web PWA（ChaCha20-Poly1305 E2E 加密）。
- **验证状态**：`npm run typecheck`、Windows PowerShell 5.1 几何测试（`tests/tavern-fullscreen.ps1`）、全量 `vitest`（73/73 套件、813/813 用例，含真实 Chrome E2E 与全部新增回归测试）、`npm run build`、`npm run build:release`（126 文件含 `sidecars/tavern-fullscreen.ps1`）与本地安装全绿，`dev` 同步推至 `origin/dev`。

## 2. 架构约束与关键契约
- **目录与分层红线**：`src/core/` 零 AGY 宿主依赖；`src/agy/` 薄适配层；`src/ui/` 单文件打包（`vite-plugin-singlefile`），暖墨衬线书卷主题固定，移动端专属 UI/CSS 独立放在 `CompanionMobileChrome.tsx` + `companion-mobile.css`。
- **核心契约**：
  - `mcp-server.ts`：对外仅暴露 **7 个** MCP 工具（6 公开 + 1 `APP_ONLY_META` 网关 `story_app_call`），内部动作走 `registerAppAction`，大载荷经 `McpResponseChunker` / `McpRequestReassembler` 透明分片；
  - `sandbox-shim.ts`：`IS_HELPER_RUNTIME` 下 `window.parent` 被代理为 `parentProxy`，凡涉及 `postMessage` 或 `evt.source` 校验必须使用 `originalParent`；宿主共享 `jQuery`（`__tavernHostOwned`）卸载仅解绑 `.tavernCardStage` 命名空间，绝不调用无参 `.off()`；`createChatApiFetch` 必须保持 100% 自包含；
  - 发行与安装：程序目录 `~/.gemini/config/plugins/tavern-in-agy`（无 `node_modules`），用户数据目录 `~/.gemini/antigravity/plugin_data/tavern-in-agy`；`npm run bump:version -- <ver>` 同步 4 处版本号；GitHub Release 标题始终保留 **`TavernInAGY vX.Y.Z`** 前缀；启用插件内更新后绝不复用已发版本号；文案不写“推荐”；
  - 智能体清单：7 个 `plugin/agents/*.md` 保持 `excludeDefaultComponents: false`；加强版保留 `1o-11`；导演俏皮 `喵～` 进度便签规则不可误删；
  - 严禁提交未跟踪目录 `台账内容/`、`dist-release/` 及私人角色卡/预设文件。
- **环境约束**：Windows PowerShell 5.1 不支持 `&&` / `||`（用 `;` 并检查 `$LASTEXITCODE`）；远端 git/gh 操作配置 `$env:HTTPS_PROXY` / `$env:HTTP_PROXY`（`http://127.0.0.1:7897`）。

## 3. 下一步计划（按优先级）
1. 在本地 Antigravity 重启实测 `dev` 加固版（首次开侧栏输入框、切卡/托管扩展共存、方向键切候选/重 Roll、原地编辑玩家发言、Windows 面板伪全屏、后台 `/trigger` 与插件内更新），确认无误后择机合并 `dev → main` 并发布下一版本（大版本可先发 `-beta.1` 探路）。
2. 视性能体感拆分 `App.tsx` 输入框与楼层列表为 `React.memo` 独立组件，逐步瘦身核心大文件。
3. 视需求按 `docs/EXTENSION_AGENT_GENERATION_DESIGN.md` 评估是否落地带防刷护栏的 AGY 轻量子智能体代跑。

## 4. 核心文件索引
- `lib/update-manager.mjs` / `lib/lifecycle.mjs` / `lib/proxy-detect.mjs` / `lib/proxy-fetch.mjs` / `lib/activity-probe.mjs`：插件内自更新引擎、原位恢复、跨平台系统代理栈与活动探针
- `src/agy/update-service.ts` / `update-store.ts` / `update-runtime.ts` / `update-lock.ts` / `src/ui/UpdatePanel.tsx`：后端更新检查/缓存/锁判定/运行时桥接与更新 UI
- `src/ui/sandbox-shim.ts` / `MvuZodRuntimeHost.tsx` / `st-api-proxy.ts`：ST 兼容桥、helperRuntime 虚拟环境、`/trigger` 回执与 CSP 安全内联 ESM 执行器
- `src/core/story-log.ts` / `src/ui/reader-arrows.ts`：剧情 JSONL 与 `.jsonl.swipes` 候选回复管理、正文方向键导航
- `src/agy/external-api-client.ts` / `src/ui/sandbox-api-proxy.ts`：卡片与托管 ST 扩展的外部模型 API 转发与 SSRF 防护
- `src/agy/panel-fullscreen.ts` / `src/ui/PanelFullscreen.tsx` / `plugin/sidecars/tavern-fullscreen.ps1`：Windows 桌面端面板伪全屏侧车、状态机与可选快捷键
- `src/core/companion-crypto.ts` / `src/agy/companion-web.ts` / `companion-tunnel.ts`：E2E 加密移动端伴侣服务与安全黑名单

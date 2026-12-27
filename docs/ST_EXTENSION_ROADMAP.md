# SillyTavern 前端扩展兼容路线图

**状态**　P0、P1、P2 已在 `dev` 实现。合成存档与浏览器回归覆盖了从插件启动到生成提交的主要路径。真实 AGY 与社区插件仍待实测，暂不绑定版本号或发布日期。

**首个目标**　侧栏启动时直接进入正文页，扩展能自行初始化。玩家打开扩展设置、修改选项、执行一条命令，再重开侧栏，选项仍在，命令只执行一次。全程无需给角色卡额外挂助手脚本。

## 交付顺序

| 阶段 | 玩家能观察到的结果 | 完成依据 |
| --- | --- | --- |
| 0　保存与回执 | 保存成功后能读回，写不了时当场知道 | 重启后读回结果和磁盘数据一致，切档不串写 |
| 1　启动与交互 | 插件装好能用，切换页面不丢控件 | 新旧两种启动方式各执行一次，扩展命令能返回结果 |
| 2　生成与记忆 | 同一插件在普通卡和助手卡上都能参与生成 | 同一输入产生相同的注入结果，取消或重抽不残留 |
| 3　社区插件验证 | 玩家能查到哪些版本、哪些操作经过验证 | 提供可复现的实测记录、限制和回归用例 |

阶段 0 和 1 可以分别开发。阶段 2 依赖阶段 1 的事件顺序和阶段 0 的存档隔离。社区样本从第一批就开始收集，每修好一项就复测对应插件。

## 为什么先做这几件事

基线为 [SillyTavern 1.20.1](https://github.com/SillyTavern/SillyTavern/tree/591f1ebe607ef8939317be695b4c6235b98ae4fc) 和 [TavernInAGY 68bd681](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/tree/68bd6811bf30f8a10ee4c07d44013919710549d5)。统计按接口名称与静态调用点计算，包含占位实现，不能换算成社区插件可用率。

| 对照面 | 发现 | 对路线的影响 |
| --- | --- | --- |
| [扩展清单与激活](https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/scripts/extensions.js#L580-L654) | 14 个官方内置扩展均声明 `hooks.activate`。合成扩展入口执行 1 次，激活函数执行 0 次 | 先区分模块加载与插件可用 |
| [公开上下文](https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/scripts/st-context.js#L143) | 152 个顶层成员中有 49 个同名入口。内置扩展引用的 201 个跨目录具名导入中，47 个能取到值 | 按真实操作补齐依赖，检查返回值和副作用 |
| [事件](https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/scripts/events.js) | 114 个键中 82 个同名同值，18 个找到固定发射点，部分只在 iframe 内触发 | 验证发射时机、参数、顺序和次数 |
| 命令与路由 | 298 个静态命令主名中 21 个匹配已有名称或别名。340 条静态服务端路由中 23 条匹配显式分支，含拒绝和空回执 | 优先让自注册命令可执行、写入结果可信 |

最初的 Chrome 对照实验使用真实侧栏、模块加载器和 iframe，模拟 MCP 与模型通道。两组仅改变是否加载一个空助手。两组消息都能送出，只有带助手的一组能把扩展追加的系统消息交给宿主。阶段 2 已将这个差异加入[浏览器回归](../tests/st-extension-generation.fixture.tsx)。

## 阶段 0　让保存结果可信

- [x] **先补失败用例。** [网关与落盘测试](../tests/st-rest-save.test.ts)复现两条路由回 `ok` 却读不回请求体标志的问题。[侧栏测试](../tests/st-rest-save.fixture.tsx)用真实 React 页面和模拟 AGY 回执验证设置防抖、读取和失败反馈。
- [x] **扩展设置。** `POST /api/settings/save` 仅接受非空 `extension_settings` 对象，按扩展顶层键更新，未传入的键保留。与 [设置持久化](../src/ui/useExtensionSettings.ts) 共用[写入队列](../src/ui/compat/extension-settings-writer.ts)和[扩展动作](../src/agy/mcp/extensions.ts)，等分片和最终保存都确认后才返回成功。
- [x] **聊天正文与变量。** 先 `POST /api/chats/get` 读取当前档的侧栏可见记录，保留聊天头中的 `chat_metadata.tavernSnapshot` 和各行的 `tavernRowId`。每次只改一条已提交消息的 `mes` 或聊天头的 `chat_metadata.variables`，将数组放入 `chat` 字段提交到 `POST /api/chats/save`。成功后下一次编辑前重新读取。聊天变量按存档保存，正文按 `turnId` 写回。
- [x] **保护历史和候选回复。** [请求校验](../src/ui/compat/st-rest-save.ts)与[楼层编辑](../src/agy/mcp/history.ts)核对角色、存档、修订、目标和原文。[变量动作](../src/agy/mcp/state.ts)另核对变量旧值。切档、切换候选或历史损坏时拒绝不安全的正文写入，保留原有助手和编辑器入口。

**范围限制**　新增、删除、调序、修改开场白或隐藏 MVU 显示块、修改其他元数据、跨多行或同时修改正文和变量、整套 ST 设置覆盖均返回失败。请求方应检查 HTTP 状态，冲突时重新读取并核对目标。P0 不提供整份 JSONL 导入或强制覆盖。

**验收**　用超过侧栏显示上限的合成存档编辑末楼，重启后确认首楼仍在。同一楼层切换候选回复 A → B → A，核对正文、元数据和表格行锁。另开两个存档，让存档 1 的旧修订请求在切到存档 2 后到达，确认两份存档均未被覆盖且调用方收到失败。保留直接修改 `extensionSettings` 后防抖保存的原有用法。

## 阶段 1　让插件启动、交互和停用

- [x] **启动。** [存储层](../src/core/storage.ts)读取清单。[托管扩展 Hook](../src/ui/useManagedExtensions.ts)在首次设置读取结束后交给[生命周期模块](../src/ui/compat/extension-lifecycle.ts)检查依赖、最低版本和加载顺序，按声明从[模块图](../src/ui/compat/extension-graph.ts)的 `namespace` 调用激活函数。旧式顶层入口执行一次，不猜测 `init`。
- [x] **挂载。** [设置页](../src/ui/settings/ExtensionSettings.tsx)的 `#extensions_settings` 和 `#extensions_settings2` 在正文冷启动时已存在，切页保留原节点。设置页区分加载中、可用、缺依赖、激活失败和需要刷新。
- [x] **事件。** [宿主事件源](../src/ui/st-context.ts)按顺序等待监听器，单个监听失败不打断其余监听。首批加载结束后依次发一次 `APP_INITIALIZED`、`APP_READY`，晚订阅只补发给新增监听。助手 iframe 内部事件机制保持原样。
- [x] **命令。** [宿主命令表](../src/ui/compat/host-slash-commands.ts)供模块导入与 `getContext()` 共用。`executeSlashCommandsWithOptions` 支持自定义命令、别名、参数、管道结果、异常和取消。助手的 `/setinput`、`/send`、`/trigger` 继续走原有发送与回执流程。未加载助手时，这些内置命令会返回错误。未实现完整 STscript 闭包、调试和自动补全。
- [x] **停用与更新。** [宿主清理逻辑](../src/ui/compat/extension-effects.ts)回收可追踪的控件、监听、工具、命令及助手提示词。运行时释放模块图和样式。安装或更新在写入、校验阶段失败可恢复旧包，成功装入后新版脚本运行失败仍需手动处理。

**使用限制**　沿用项目原有的 `1.13.5` 兼容版本。依赖更高版本或 Extras 服务模块的插件会显示原因。运行时按清单处理 `activate`、`enable`、`disable` 和运行中删除时的 `delete`，尚未执行 `install`、`update`、`clean`。扩展自行绑定的全局事件、定时器和脱离宿主调用的异步操作无法保证自动回收。缺少有效卸载钩子的插件停用后需重新打开侧栏才能再次启动。

**回归入口**　[清单和生命周期](../tests/managed-extension-lifecycle.test.ts)、[就绪和事件顺序](../tests/st-extension-events.test.ts)、[命令分派](../tests/host-slash-commands.test.ts)、[浏览器冷启动与启停](../tests/st-extension-runtime.fixture.tsx)、[窄栏和横屏布局](../tests/extension-settings.fixture.tsx)、[助手回执与提示词](../tests/compatibility-fixes.test.ts)。

**验收**　同时开启一个旧式自启动扩展和一个清单激活扩展。从正文页冷启动，往返设置页两次，验证控件仍在、每次操作只触发一次。让一个异步监听器先写值，另一个随后读取。停用、刷新、重新启用后，重复检查命令与监听数量。覆盖窄栏和横屏。

## 阶段 2　让独立扩展参与生成

- [x] **统一派发。** [发送入口](../src/ui/App.tsx) 调用[生成事件模块](../src/ui/compat/extension-generation.ts)，对照 [Generate](https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/script.js#L4481) 先派发生成开始和命令结束，再派发普通发送的用户消息事件。重抽使用回退后的历史。助手独立运行时沿用原链路，混用时 [iframe](../src/ui/sandbox-shim.ts) 只派发本地事件。收到已提交正文后，宿主才通知扩展生成结束。
- [x] **原生注入。** [提示词注册表](../src/ui/compat/extension-prompts.ts) 对照 [setExtensionPrompt](https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/script.js#L9330) 支持按键覆盖、撤销、异步过滤和切档清理。经[提交动作](../src/agy/mcp/submissions.ts)进入[提示词组装](../src/core/prompt-assembler.ts)和[复用写手](../src/agy/turn-delta.ts)。`NONE` 配合 `scan` 时仅供世界书扫描。
- [x] **拦截和取消。** 对照 [runGenerationInterceptors](https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/scripts/extensions.js#L2044)，按清单顺序执行 [generate_interceptor](../src/ui/compat/extension-interceptors.ts)。插入文本消息和末尾追加仅影响本轮，替换、删除、调序或更改已有消息角色会提示原因并中止。携带注入时以提交 ID、角色卡、存档和上一条回复 ID 核验暂存。提交前取消、暂存失效或投递失败时保留同档输入，重抽失败时尝试恢复原候选。

**回归入口**　[侧栏与 iframe](../tests/st-extension-generation.fixture.tsx)、[派发和中断](../tests/extension-generation.test.ts)、[注册表](../tests/extension-prompts.test.ts)、[拦截器](../tests/extension-interceptors.test.ts)、[写手输入与落盘](../tests/st-extension-writer.test.ts)。

**适用范围**

- [提示词和请求事件](https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/scripts/openai.js#L1623) 暴露侧栏可见文本及拦截器改动，无法读取 AGY 私有指令或完整模型请求。拦截器收到的上下文预算使用写手上限估计，未配置或无限制时取 100000。
- AGY 通过文本接收角色、位置与深度。新建写手能在可见历史中按深度插入，摘要覆盖的旧消息只能定位到摘要边界。复用写手和已有对话只能追加本轮上下文，无法改写缓存。
- `stopGeneration()` 仅在发送准备期间生效。普通模式投递成功后，结束侧栏等待无法停止左侧模型。普通模式仍发送原文，若同一存档的两个窗口在同一楼层同时发送完全相同的文本，宿主无法区分来源。

**验收**　浏览器验证事件和投递次数，写手测试单独核对实际组装的内容与落盘结果。

| 场景 | 应观察到的结果 |
| --- | --- |
| 无助手、空助手、助手和扩展同时注入 | 扩展标志均出现一次，助手自己的标志独立保留 |
| 导演开关、新建与复用写手、普通发送与重抽 | 本轮注入一致，上一轮内容不重复 |
| 提交前取消、等待时切卡或切档 | 没有误发、残留提示词或跨档写入 |
| Stop 钩子与 MCP 提交 | 两条路径共用 [commitStoryTurn](../src/agy/commit-turn.ts)，每次只新增一个有效候选 |

### 跨阶段回归

| 连续操作 | 需要保留的行为 |
| --- | --- |
| [MCP 提交后立即编辑](../tests/st-rest-save.fixture.tsx) | 回复带回该档追加前后的修订号。只有原来显示的版本与追加前一致时才合并增量，同档版本不符重新同步，异档回执忽略。 |
| [切档后旧窗口继续写变量](../tests/st-rest-save.fixture.tsx) | `CHAT_CHANGED` 回调直接读到新档变量，旧上下文和已排队的助手消息不能改写新档。 |
| [设置第一次读取失败](../tests/st-extension-runtime.fixture.tsx) | 重新读取完整设置，成功后再启动扩展。连续失败时暂停加载并提示刷新，避免扩展写回默认值。 |
| [打开侧栏立即发送](../tests/st-extension-generation.fixture.tsx) | 玩家发送等待扩展初始化。直接从 `script.js` 导入的 `chat` 在发送、收到回复、切卡时都能按编号读到对应行。 |
| [取消仍在等待的生成监听器](../tests/extension-generation.test.ts) | 取消后立即释放该扩展的资源登记状态。迟到的监听结果不能继续本轮派发。 |

## 阶段 3　用社区插件决定下一批工作

先选三类真实插件各一个，记录仓库和固定提交，使用合成卡与存档副本。每个样本保留最小复现，不把私人数据或插件专名判断写进产品代码。

| 样本 | 必测操作 | 根据失败结果补齐 |
| --- | --- | --- |
| UI 与设置 | 冷启动、打开复杂弹窗、保存、切页、重启 | 挂载点、模板、表单事件、通知 |
| 快捷回复 | 注册命令、传参、执行、取消、停用 | 命令分派、枚举、输入框与元数据 |
| 记忆与提示词 | 读取历史、注入、重抽、回滚、切档 | 聊天写回、变量、世界书、生成事件 |

**验收记录**　每行对应一个确定版本和操作。状态使用「未验证」「通过」「部分通过」「失败」。部分通过要列出失败步骤和用户可见影响。上游升级后保留旧结果，新版本另起一行。

| 插件与提交 | 本项目提交与环境 | 操作及预期 | 实际结果与证据 | 状态 |
| --- | --- | --- | --- | --- |
| 待选 | 真实 AGY | 独立运行并与另一扩展共存 | 待实测 | 未验证 |

## 首批 PR 建议

| 顺序 | 范围 | 优先复用的测试 |
| --- | --- | --- |
| 1 | 聊天与设置保存回执，先覆盖失败再接通安全写入 | [ST 迁移](../tests/st-migration-compat.test.ts)、[消息写回](../tests/helper-message-writeback.test.ts)、[候选回复](../tests/story-log-swipes.test.ts) |
| 2 | 清单激活、设置挂载与停用 | [托管扩展](../tests/managed-extensions.test.ts)、[浏览器宿主](../tests/helper-runtime-browser.test.ts) |
| 3 | 事件顺序、就绪补发与命令分派 | [助手与输入框](../tests/tavern-helper-scripts-and-composer-bridge.test.ts)、[工具与世界书](../tests/wave-tool-manager-and-worldbook-cache.test.ts) |
| 4 | 无助手生成、原生注入与取消 | [轮次完整性](../tests/story-turn-integrity.test.ts)、[写手复用](../tests/writer-lease.test.ts)、[提示词](../tests/prompt-sanitization.test.ts) |

每批先验证最小失败样例，再跑相关回归。合入前按[贡献指南](../AGENTS.md)执行类型检查、全量测试和构建，记录真实宿主尚未覆盖的场景。

## 暂不纳入本路线

保留现有多文件加载器、分片网关和外部模型转发。按[架构分工](../ARCHITECTURE.md)扩展现有模块。完整 ST 服务端、群聊、向量索引、绘图与语音后台分别评估。向量化请求转发不能替代向量库。继续沿用用户配置的外部模型，[AGY 子智能体代跑](./EXTENSION_AGENT_GENERATION_DESIGN.md)保留为独立草案。

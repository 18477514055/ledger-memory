# pi-ledger-memory · Pi Coding Agent 原生项目台账

在 Pi 中读写与 DSH、Antigravity、Codex 共用的项目记忆。原生 TypeScript 扩展直接调用本地 Core，不要求启动桌面端、Daemon 或单独的 MCP 服务。Pi 的工具参数仍用 `projectRoot`，也接受 `root`；会话键由宿主提供，按 `pi:<sessionId>` 隔离。

## 安装与检查

```sh
npm install -g pi-ledger-memory
pi-ledger-memory
```

安装前请先启动过 Pi。找不到 Pi 目录时安装器默认跳过；明确需要创建时使用 `pi-ledger-memory --force`。国内镜像可给 `npm install` 增加 `--registry=https://registry.npmmirror.com`。主仓开发版改用 `node adapters/pi/install-pi.mjs`，直接引用当前仓库的 Core，移动源码后需要重装。

- 默认装入 `~/.pi/agent/extensions/ledger-memory/`，可用 `PI_CODING_AGENT_DIR` 指定 Pi 数据目录。独立版随附 `ledger-core.mjs`，开发版引用源码。安装器在 `index.ts` 中填入 Core 绝对路径。
- 已有扩展入口及开关文件会备份到 `~/.ledger-memory/plugin-backups/pi/`；不是整目录快照。共享数据目录可用 `LEDGER_MEMORY_HOME` 另设。
- 重启 Pi 或 `/reload`，输入 `/ledger` 检查当前目录与协议。新项目需确认后才调用 `ledger_init`，默认为 V4，兼容既有 V3 项目。普通读写不会主动搬迁目录。

## 会话如何接入

| Pi 事件 | 实际行为 |
|---|---|
| `session_start` → `before_agent_start` | 同步会话与项目，首轮把开局内容作为不展示的自定义消息交给模型，不替换系统提示。以后每次起跑检查增量；从用户 `prompt` 提取动态召回信号与尾置回查提示。扩展自定义消息不作为用户原文。 |
| `tool_call` / `tool_result` | 拦截命中原则保护规则的写入；按设置记录 L2 文件、L3 工具和失败信息。失败、预览、跳过不算完成。 |
| `turn_end` | 成功的助手回合以 `usage.output` 增量计量，供 V5 区块冷却使用；不把输入或缓存 token 算成工作量。 |
| `session_before_compact` | 高保真模式下预固化胶囊，不推进压缩周期。手动压缩缺少本周期落盘或分流时取消；阈值压缩和溢出恢复不因维护门被阻断。 |
| `session_compact` / `context` | 仅成功压缩后强制重注。Pi 延迟投递时给重试请求临时补入，实际消息可见后不再重复。不会另起一轮，也不替换 Pi 自己的摘要。 |
| `agent_end` / `agent_before_settle` | 前者仅审计；后者是 Pi 1.7 的可继续边界。正常结束且改过项目文件时，按 `stopRecoveryGate` 至多追回一次，要求更新活跃台账并分流；失败、中止或已有后续工作时不抢跑。L1 或卡片不替代正文。 |
| `session_shutdown` | 清理扩展内的会话暂存。 |

`display: false` 指 Pi 界面隐藏，**不是不存储**：自定义消息会参与 Pi 的会话历史并进入模型上下文。L4 按设置记录用户输入；需要关闭时修改 Pi 的 `logLevels.L4`。`before_agent_start` 面向发起运行的提示，不承诺每条流式插队消息都单独触发。扩展不发起额外的独立模型调用；启用收尾追回会让 Pi 本身多执行一次请求。

## 25 个原生工具

| 范围 | 工具 |
|---|---|
| 项目 | `ledger_status`、`ledger_init`、`ledger_lock`、`ledger_conform`、`ledger_migrate` |
| 读写与检索 | `ledger_read`、`ledger_write`、`ledger_archive`、`ledger_search`、`ledger_index` |
| 卡片与扩展 | `ledger_goals`、`ledger_lessons`、`ledger_extension` |
| 大记忆地图与意见 | `ledger_map`、`ledger_opinions` |
| 记录与交接 | `ledger_note`、`ledger_log`、`ledger_log_write`、`ledger_handoff` |
| 上下文 | `ledger_triage`、`ledger_compact`、`ledger_recall`、`ledger_checkpoint` |
| 原则 | `ledger_propose_principle`、`ledger_principles_access` |

- `ledger_write` 默认追加到 `active`；`journal` 只追加。`target="active"` 支持 Phase 1 稳定事项 `workItem` 与 `workAction`（`list`/`read`/`merge`/`restore`/`maintain`）。决策支持 `v5` 元数据；改已有决策需 `entry` 与最新 `ifMatch`。`ledger_write` / `ledger_log_write` 成功后可同时更新 `hotState`，例如 `{"cursor":"定位到事件分发","nextAction":"补回归"}`。
- `ledger_read` 读单卡时会自动附带大记忆地图的修订/候选沿革与开放意见注记（不改动原卡正文）。`ledger_search` 支持 `unified`（13 面统一检索）、`evidence`（跨面证据与冲突提示）与 `external`（项目源码/文档）。
- `ledger_map` 暴露大记忆地图全部 10 项操作（`overview`/`query`/`expand`/`occurrences`/`diff`/`relate`/`register_note`/`curate`/`origin`/`audit`）；`ledger_opinions` 读写项目级共用意见暂存（`list`/`add`/`resolve`/`dismiss`/`delete`），仅在用户主动询问或点名处理时使用。
- `ledger_archive` 可先传 `{"plan":true}`，再以当前 `ifRevision` 和 `blocks` 归档。`ledger_lessons` 支持 `add/revise/supersede/retire`，`rm` 是逻辑退役。`ledger_migrate` 的 `v5` 获取批次，`v5_commit` 提交；无剩余任务时 Core 可完成版本升级。V5 状态文件和块归档需要隔离记忆目录。
- `ledger_compact` 只在通过门控后发起 Pi 异步压缩，`requested` 不代表成功。`ledger_recall` 读取当前 Pi 分支，不接收任意文件路径；`index` 后按 `events` + `seqs` 查文字。序号从当前分支条目 0 起，不是 DSH 历史事件编号；不返回模型思考块或图片。
- `ledger_checkpoint` 在 TUI/RPC 通过 `ctx.ui.select` 询问使用者，非交互模式只返回选项，不代选、不自动执行。`ledger_principles_access` 只查授权状态，不能自行放权。原则提案需使用者在工作台审批；直接写入须工作台限时授权。钩子是防误操作措施，不是操作系统访问控制。

## 设置与验证

`PI_CODING_AGENT_DIR/ledger-memory.json` 的 `enabled:false` 或共享 `platform-state.json` 的 `enabled.pi:false` 会暂停工具和钩子。`LEDGER_MEMORY_HOME/settings/pi.json` 中 `piRegisterSlashLedger` 控制 `/ledger` 注册（改后重载），`piSyncSessionOnStart` 控制开局同步，`piBlockPrinciplesToolCall` 控制工具前拦截。它们互相独立；关闭开局同步不会关闭后续增量检查。共享项目文件不等于各平台的设置相同。

在主仓执行 `node tests/pi-parity.test.mjs`。默认使用临时数据目录、真实 Core 与隔离事件驱动器；设 `LEDGER_PI_SDK_MODULES` 为已安装 `@earendil-works/pi-coding-agent` 和 `@earendil-works/pi-ai` 的 `node_modules` 绝对路径，可改用 Pi 1.7.0 原生扩展加载器与参数验证器。两种方式均不访问真实项目或启动模型。测试模拟 Pi 事件与 UI，未覆盖真实模型自动压缩、代理供应商及桌面端交互。

[记忆枢纽与发布页](https://github.com/18477514055/ledger-memory/releases) · [主仓](https://github.com/18477514055/ledger-memory) · MIT

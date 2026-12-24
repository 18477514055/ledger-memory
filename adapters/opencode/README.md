# opencode-ledger-memory · OpenCode 原生项目台账

在 OpenCode 中无缝接入与 DSH、Antigravity、Codex、Pi 共用的本地项目台账（V5 / V4 / V3 兼容）。包含零外部依赖的 OpenCode 原生生命周期插件与 25 工具本地 MCP Stdio 桥接器，支持本地 Daemon 协同及全离线降级。会话状态按 `opencode:<sessionID>` 严格隔离。

## 安装与卸载

需要 Node.js 22.12+。

```sh
npm install -g opencode-ledger-memory
opencode-ledger-memory
```

如需无损卸载（还原 `opencode.json` 中的用户原有配置并移除插件文件）：

```sh
opencode-ledger-memory --uninstall
```

- 默认配置目录为 `~/.config/opencode`，可通过环境变量 `OPENCODE_CONFIG_DIR` 覆盖；共享数据与备份目录默认 `~/.ledger-memory`，可通过 `LEDGER_MEMORY_HOME` 覆盖。
- 安装前自动备份已有 `opencode.json`、`plugins/ledger-memory.js` 与 `skills/ledger-memory/SKILL.md` 到 `$LEDGER_MEMORY_HOME/plugin-backups/opencode/<backupId>/`，支持记忆枢纽一键回滚。
- 损坏的 `opencode.json` 会直接报错并中止安装，绝不覆盖用户文件；重新安装幂等，保留已有其他 MCP 服务与自定义字段。

## 原生插件生命周期

安装器将自包含插件部署到 `~/.config/opencode/plugins/ledger-memory.js`（同时提供 `default` 与命名导出 `LedgerMemoryPlugin`）：

| OpenCode 钩子 / 事件 | 行为 |
|---|---|
| `tool.execute.before` | 调用 `BeforeTool` 检查未授权的 `PRINCIPLES.md` 修改，命中即直接 `throw Error` 物理阻断。 |
| `tool.execute.after` | 调用 `AfterTool` 采集修改的工作区文件、工具报错、记忆查询与台账维护进度（失败与预览不计入完成）。 |
| `experimental.chat.system.transform` | 首回合合并 `SessionStart` + `BeforeTurn`，后续回合走 `BeforeTurn` 向 `output.system` 追加增量上下文（空转零注入、防重）。 |
| `experimental.session.compacting` | 调用 `BeforeCompact` 预固化逐字胶囊，并将恢复重点追加至 `output.context`（若存在）或 `output.prompt`。 |
| `event`（`session.created` / `session.compacted` / `session.idle`） | `session.created` 初始化会话上下文；`session.compacted` 标记压后待恢复并在下一次 `experimental.chat.system.transform` 触发 `AfterCompact` 高保真重注；`session.idle` 走 `TurnStop` 收尾检查。 |

插件优先通过本机 Daemon HTTP `/api/hooks/dispatch` 协同（当 `LEDGER_NO_DAEMON_BRIDGE !== "1"` 且 `~/.ledger-memory/daemon.json` 在线时）；Daemon 离线、超时或不可达时自动回落内置 Core，且实时尊重 `platform-state.json` 的 `enabled.opencode` 开关。

## 25 个标准 MCP 工具（对齐 DSH 1.10.0）

安装器在 `opencode.json` 的 `mcp.servers["ledger-memory"]` 注册本地 stdio 桥（自动设置 `LEDGER_PLATFORM=opencode`），暴露全部 25 个标准模型工具：

- **项目与核心读写**：`ledger_status`、`ledger_init`、`ledger_read`（读单卡自动附带地图沿革与开放意见注记）、`ledger_write`（支持 `workItem` 稳定事项与 `workAction`、V5 抬头与 `hotState`）、`ledger_archive`、`ledger_conform`、`ledger_migrate`、`ledger_lock`
- **检索、卡片与扩展**：`ledger_search`（支持 `unified` 13 面统一检索、`evidence` 跨面证据与 `external` 源码/文档）、`ledger_index`、`ledger_goals`、`ledger_lessons`、`ledger_extension`
- **大记忆地图与共用意见**：`ledger_map`（全部 10 项 op：`overview`/`query`/`expand`/`occurrences`/`diff`/`relate`/`register_note`/`curate`/`origin`/`audit`）、`ledger_opinions`（全部 5 项 op：`list`/`add`/`resolve`/`dismiss`/`delete`，仅在用户询问或点名处理时使用）
- **日志、压缩与原则**：`ledger_note`、`ledger_log`、`ledger_log_write`、`ledger_recall`、`ledger_handoff`、`ledger_triage`、`ledger_compact`、`ledger_checkpoint`、`ledger_propose_principle`、`ledger_principles_access`

## 主仓隔离验收

```sh
node tests/opencode-parity.test.mjs
```

在临时目录内完整验证安装/幂等/损坏保护/卸载/回滚、原生插件五大钩子（原则拦截、文件采集、系统提示注入、压前固化与压后恢复、停用开关）、MCP 25 工具实调以及 Daemon 在线桥接与离线降级。

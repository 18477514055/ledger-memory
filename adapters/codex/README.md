# codex-ledger-memory · Codex CLI 项目台账

项目记忆随工作区共享，会话进度按 `codex:<会话或子线程 ID>` 隔离。Codex 可与 DSH、Antigravity、Pi、OpenCode 共用本地文件。已有隔离目录的项目可以使用动态唤醒、热状态、净产出刻度、Phase 1–3 稳定事项（`workItem`）、13 面统一检索与大记忆地图（`ledger_map` / `ledger_opinions`）；补齐 V5 抬头后才能充分利用状态过滤与触发词。适配器不自动升级项目，不另调外部模型。

## 安装与启用

需要 Node.js 22.12+。本版协议核对基线为 **Codex CLI 0.179.0**，旧版可能没有全部事件。安装已发布的 npm 版本：

```sh
npm install -g codex-ledger-memory
codex-ledger-memory
```

测试当前源码时，在已安装依赖的主仓执行 `node adapters/codex/install-codex.mjs`，脚本直接引用工作树，移动仓库后须重装。源码安装要求已有 Codex 数据目录；npm 安装可新建目录，并把自包含脚本放到 `$LEDGER_MEMORY_HOME/runtime/codex/`，不依赖 npm 临时缓存。

1. 查看安装输出的 `configPath`、`hooksPath`、`skillPath` 与 `backupId`。`CODEX_HOME` 默认 `~/.codex`；`LEDGER_MEMORY_HOME` 默认 `~/.ledger-memory`。使用自定义目录时，安装和运行 Codex 均需设置同样的变量。
2. 重启 Codex，执行 `/hooks`，逐项核对路径并信任来源。**已发现或 enabled 不等于已信任**。更新命令、路径或选项后可能需要重新审阅。安装器不写信任状态，不改全局功能开关。`codex features list` 可检查 `hooks`。
3. 在 `/mcp` 查看 `ledger_memory`（共 25 个标准模型工具），调用 `ledger_status` 核对项目根和协议。已有项目先读 `ledger_read`；需要升级时先 `ledger_migrate({op:"v5"})` 检查待迁卡片，再分批 `v5_commit`。不要用初始化覆盖旧项目。

两个安装入口共用合并逻辑：更新 `config.toml` 的 `[mcp_servers.ledger_memory]` 启动命令、参数和平台环境变量，保留既有禁用态；在 `hooks.json` 中用 `hooks.<事件>[].hooks[]` 注册 `type: "command"`，替换旧版扁平台账命令并保留同组其他处理器；部署 `skills/ledger-memory/SKILL.md`。损坏的 JSON 先报错，不覆盖。安装器面向标准 TOML 表头与单行 args；自定义多行 args 请先整理。既有目标文件先备份到 `$LEDGER_MEMORY_HOME/plugin-backups/codex/<backupId>/`，可从记忆枢纽按快照恢复。回滚恢复旧文件，不会删除首次安装才新增的文件；如需撤销首次安装，仅移除本适配器的配置与脚本。

## 25 个标准 MCP 工具（对齐 DSH 1.10.0）

纯终端 MCP 桥默认暴露 25 个标准模型工具（裁剪侧边栏专属 `app_*` 按钮工具），在原有 23 工具基础上补齐 Phase 1–3 长程连续性能力：

- **稳定事项（`ledger_write`）**：`target="active"` 支持 `workItem` 结构化快照与 `workAction`（`list`/`read`/`merge`/`restore`/`maintain`）管理待合并项与历史版本。
- **13 面统一检索与跨面证据（`ledger_search`）**：新增 `unified`、`evidence`、`external` 参数，返回覆盖率、精确行号与跨面冲突提示；`ledger_read` 读单卡自动附带地图修订/候选沿革与开放意见注记。
- **大记忆地图（`ledger_map`）**：支持 `overview`、`query`、`expand`、`occurrences`、`diff`、`relate`、`register_note`、`curate`、`origin`、`audit` 全部 10 项操作，读写与 DSH 同源的 `_memory-map/` 存储与跨进程锁。
- **项目级共用意见暂存（`ledger_opinions`）**：支持 `list`、`add`、`resolve`、`dismiss`、`delete` 5 项操作，与记忆枢纽控制台双向互通；仅在用户询问或点名处理时使用。

## 十个原生事件如何工作

| Codex 事件 | 行为 |
|---|---|
| `SessionStart`、`SubagentStart` | 启动、恢复或分叉时注入项目上下文。子代理优先使用 `agent_id`，不挪用父会话的写入进度。 |
| `UserPromptSubmit` | `prompt` 作为 `userMessage`，连同 `turn_id`、工作区与 `transcript_path` 传到共享引擎，触发变更同步、V5 动态回忆与尾部提醒。 |
| `PreToolUse` | 解析 `apply_patch` 的 `tool_input.command` 和 Bash、MCP 调用。命中未授权原则改写时 stderr 说明并退出 2；处理器使用 `onFailure: "block"`。这是对已触发钩子的防误改，不是文件系统访问控制。 |
| `PostToolUse` | 从实际返回值判断成功、失败与预览；记录补丁文件、错误和台账写入进度，再以空用户输入请求增量同步。不会把工具回显冒充用户发言。 |
| `PostModelRequest` | 对有隔离记忆目录的项目，仅统计已完成 `sampling` 的 `token_usage.output_tokens`；排除缓存输入、压缩请求、失败及缺少 usage 的事件。 |
| `PreCompact` | 预固化胶囊。手动压缩未通过落盘门时返回 `continue:false` 及 `stopReason`；自动压缩仅发 `systemMessage` 提醒，避免在窗口满时陷入重试。 |
| `PostCompact` | 仅写会话与目录隔离的空标记。由 `SessionStart(source=compact)` 或下一次可注入的用户/工具事件再生成恢复正文；不会把台账打印成状态消息。 |
| `Stop`、`SubagentStop` | 有未完成的修改时以 `decision:"block"` 提醒补记；尊重 `stop_hook_active`，同轮不无限追回。 |

`SessionStart`、`SubagentStart`、`UserPromptSubmit`、`PostToolUse` 的输出为 `hookSpecificOutput.{hookEventName,additionalContext}`。`PreModelRequest` 是观察钩子，不是 DSH 的任意时刻注入口；`PostCompact` 的原生输出也不支持 `additionalContext`。若宿主没有触发后续事件，就没有即时重注。宿主有权对长上下文截断或转存；非工具执行的外部文件变化没有工具回执。具体协议见 [0.179.0 事件 schema](https://github.com/openai/codex/tree/rust-v0.179.0/codex-rs/hooks/schema/generated) 和 [配置 schema](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/config.schema.json)。

Hook 调用优先送本机 daemon 的 `HookLifecycleV5`；旧 daemon、离线或 `LEDGER_NO_DAEMON_BRIDGE=1` 时使用同一版内置引擎。`codexBlockPrinciplesExit2`、`codexPreCompactSolidify`、`codexPostCompactReinject` 和 `stopRecoveryGate` 由共享设置管理。MCP 可用工具以 `tools/list` 为准；项目写操作前先读取 revision，原则改动先提议交用户批准。

## 主仓隔离验收

```sh
node tests/codex-parity.test.mjs
node tests/codex-parity.test.mjs --live-cli
```

第一条在临时项目和数据目录内运行真实 Node 钩子、源码安装器、模拟 npm 布局的独立安装器、回滚、25 工具 MCP 校验（含 `ledger_map`、`ledger_opinions`、`workItem`）及本地 daemon。第二条另启本机 `codex app-server` 调 `hooks/list`，验证十条命令被宿主识别，**不授权、不发模型请求**。Windows 临时目录可能提示无法创建 PATH aliases，不影响枚举。该检查不等同于已在交互会话中执行所有事件。

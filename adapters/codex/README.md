# codex-ledger-memory（Codex CLI 项目台账记忆适配）

面向 **OpenAI Codex CLI** 的项目级统一记忆与台账适配器。装上它，Codex 与 DSH / Antigravity / Pi **共用同一份项目记忆**。

管的不是对话记录，是**项目自身的记忆载体 —— 台账**。台账的文件划分与字段结构由模型初始化时依项目类型自行确定；适配器只负责**接入、注入、回写与拦截**。

---

## 它真正兑现的两件事

### 一、Codex 里"换对话不丢进度"—— 因为记忆按项目统一，不按会话分家

同一个项目的记忆是**一份**（活跃台账 + 决策卡片 + 回合流水 + 经验教训 + 活动日志）：

- **跨端无损**：Codex 写的台账，DSH / Antigravity / Pi 立刻读得到；反过来同样成立；
- **写入不互吞**：写入带 `revision` 校验 —— 你没见过的其他会话条目不会被覆盖，而是自动保留进「其他会话的进展」；
- **身份可辨**：条目行首带会话编号，谁写的、什么时候写的，一眼可辨。

### 二、`PRINCIPLES.md` 是**物理**防线，不是"建议"

Codex CLI 的 `PreToolUse` 钩子命中「直接改写 `PRINCIPLES.md`」时：

```
stderr 输出说明  →  process.exit(2)  →  Codex 物理拒绝该次调用
```

⇒ 根本原则**只能**通过 `ledger_propose_principle` 提议、由使用者批准。**这是拦截，不是提示。**
★ 为什么值得用退出码而不是提示词：提示词只能"劝"，钩子能"拒"。

---

## 装了什么（三处，全部幂等）

安装器 `install-codex.mjs` 只动这三处，且**先备份再写**：

| 落点 | 做什么 | 安全约束 |
|---|---|---|
| `~/.codex/config.toml` | 追加/更新 `[mcp_servers.ledger_memory]`，桥接到本地 Daemon 的 `/mcp` | **幂等**；**绝不触碰文件里其他节**；写入前自动备份 |
| `~/.codex/hooks.json` | 合并 Ledger Memory 的钩子条目 | **幂等合并**；**保留用户已有的其他 hook** |
| `~/.codex/skills/ledger-memory/SKILL.md` | 安装工作流纪律技能 | 纯文本，可随时删 |

★ 未检测到 `~/.codex` 目录时**直接跳过**，不擅自创建。
★ 装完可**一键回滚**（备份由 `backupPluginConfig` 统一管理）。

### `SKILL.md` 里的四条核心纪律

1. **先读后写**：替换活跃台账前必须先 `ledger_read` 拿 `revision` / `etag`；增量更新优先 `mode: "append"`。
2. **先记后压**：改完代码或定了关键决策，及时 `ledger_write` + `ledger_log_write`（L1 回合小结）。
3. **原则物理防线**：`PRINCIPLES.md` 严禁直接修改，只能提议。
4. **V4 中立协议**：新项目默认 `.ledger-memory.json` + `<项目名>-ledger-memory/`，旧 `.dsh-ledger.json` 原地无损兼容；用 `ledger_migrate({ op: "v4", dryRun: true })` 渐进升级。

---

## 能用的工具（23 个，经 MCP 桥接）

```
ledger_init      ledger_status    ledger_read      ledger_write     ledger_archive
ledger_compact   ledger_conform   ledger_log       ledger_log_write ledger_recall
ledger_search    ledger_index     ledger_triage    ledger_handoff   ledger_note
ledger_goals     ledger_lessons   ledger_lock      ledger_migrate   ledger_extension
ledger_checkpoint  ledger_propose_principle        ledger_principles_access
```

工具**本身不带结论**：`ledger_search` 每行只给 ref + 分数 + 命中词 + 一行片段，并明写「分数只表示字面重合，不表示它就是答案」。

---

## 安装

```bash
# 国内高速镜像（推荐）
npm install -g codex-ledger-memory --registry=https://registry.npmmirror.com
codex-ledger-memory

# 或 npm 官方源
npm install -g codex-ledger-memory
codex-ledger-memory
```

装完重启 Codex CLI 会话即可生效。

---

## 诚实边界（Codex 这一端特有的）

1. **钩子面比 DSH / Antigravity 窄**：本适配器用到的是 `PreToolUse`（exit 2 物理阻断）与 `Pre/PostCompact`。Codex CLI **没有** Antigravity 那种 `PreInvocation` 级别的"每一拍注入"，所以「每回合自动续推」在这端主要靠 **`SKILL.md` 纪律 + 工具主动调用**，而不是机制强制。
2. **压缩前后的动作依赖宿主事件**：`PreCompact` 用来"压缩前把结论固化"，`PostCompact` 用来"压缩后补回指针"。宿主若未触发这些事件，对应动作不会发生。
3. **默认零外部模型**：适配器与 core 默认路径都不做任何外部模型调用；任何"再让模型判一次"的能力只能是旁路加分项（默认关、失败即降级）。
4. **跨端共享的是文件与运行时状态**：所以会话身份必须落盘，否则会出现"两边指纹各存一份、对方一写就整份重注"。

---

## 同系列生态

| 平台 | npm 包 |
|---|---|
| **「记忆枢纽」桌面控制台 + 跨平台 Core / Daemon** | [GitHub Releases](https://github.com/18477514055/ledger-memory/releases) · [主仓库](https://github.com/18477514055/ledger-memory) |
| DeepSeek Harness (DSH) | `dsh-ledger-memory` |
| Antigravity (反重力) | `agy-ledger-memory` |
| **OpenAI Codex CLI（本适配器）** | **`codex-ledger-memory`** |
| Pi Coding Agent | `pi-ledger-memory` |

---

## License

MIT

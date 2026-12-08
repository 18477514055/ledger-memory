# pi-ledger-memory（Pi Coding Agent 项目台账记忆适配）

面向 **Pi Coding Agent** 的项目级统一记忆与台账适配。以**原生 TypeScript Extension** 的形式接入，不靠外部桥接，与 DSH / Antigravity / Codex **共用同一份项目记忆**。

管的不是对话记录，是**项目自身的记忆载体 —— 台账**。台账结构由模型初始化时依项目类型自行确定；适配器只负责**接入、注入、回写与拦截**。

---

## 它真正兑现的两件事

### 一、Pi 里"换对话不丢进度"—— 因为记忆按项目统一，不按会话分家

- **开局即同步**：`session_start` 把当前项目的台账状态接上，新会话不必等谁交代；
- **跨端无损**：Pi 写的台账，DSH / Antigravity / Codex 立刻读得到；反过来同样成立（V4 中立协议 + 共享 core）；
- **写入不互吞**：写入带 `revision` 校验 —— 你没见过的其他会话条目不会被覆盖，而是自动保留进「其他会话的进展」；
- **身份可辨**：条目行首带会话编号。

### 二、`PRINCIPLES.md` 是**物理**防线，不是"建议"

`piBlockPrinciplesToolCall` 开启时，绕过 `ledger_propose_principle` 直接改写根本原则的 `tool_call` **会在执行前被拦下**：

⇒ 根本原则**只能**提议、由使用者批准。**这是拦截，不是提示。**

---

## 为什么用"原生 Extension"而不是 MCP 桥

| | 原生 Extension（本适配） | MCP 桥接 |
|---|---|---|
| 工具形态 | Pi 自己的 `registerTool`，参数与 Pi 惯例一致 | 通用 MCP 工具表 |
| 生命周期 | 能挂 `session_start` 等 Pi 原生事件 | 只能被动等模型调用 |
| 物理阻断 | 能在 `tool_call` 层面直接拒绝 | 一般做不到（除非宿主支持） |
| 用户入口 | `/ledger` 原生斜杠命令 | 只能靠模型自己记得调 |

★ 代价是：原生工具是**精选子集**（见下），不是全部 23 个。

---

## 装了什么（两处，全部备份后写）

安装器 `install-pi.mjs`：

| 落点 | 做什么 |
|---|---|
| `~/.pi/agent/extensions/ledger-memory/index.ts` | 部署扩展源码（构建时把 `__LEDGER_CORE_ENTRY__` 替换成本机 core 入口） |
| `~/.pi/agent/extensions/ledger-memory/manifest.json` | 写安装清单（版本 / 来源 / 安装时间） |
| `~/.pi/agent/ledger-memory.json` | 配置面（按平台独立，跨平台通用项与其他端共享） |

★ 未检测到 `~/.pi/agent` 时**直接跳过**，不擅自创建。
★ 写入前统一走 `backupPluginConfig`，可回滚。

---

## 能用的 8 个原生工具

```
ledger_status              ledger_read              ledger_write
ledger_init                ledger_log_write         ledger_search
ledger_migrate             ledger_propose_principle
```

外加：

- **`/ledger` 斜杠命令**（`piRegisterSlashLedger` 开启）—— 不靠模型记得调工具，你自己就能查；
- **`session_start` 同步**（`piSyncSessionOnStart` 开启）—— 新会话开局自动接上项目记忆。

★ 这 8 个是**覆盖日常读写主路径的精选子集**，不是全部 23 个（Pi 的工具表不是无限的）。
需要完整工具面（归档 / 胶囊回溯 / 分流 / 交接单 / 目标树 / 经验教训 / 扩展记忆 …）时，走 **「记忆枢纽」桌面端**或 Daemon 的 MCP 端点。

---

## 安装

```bash
# 国内高速镜像（推荐）
npm install -g pi-ledger-memory --registry=https://registry.npmmirror.com
pi-ledger-memory

# 或 npm 官方源
npm install -g pi-ledger-memory
pi-ledger-memory
```

装完重启 Pi 会话即可生效。

---

## 三个平台专属开关

| 键 | 作用 |
|---|---|
| `piBlockPrinciplesToolCall` | `PRINCIPLES.md` 的 `tool_call` 物理阻断 |
| `piRegisterSlashLedger` | 注册 `/ledger` 斜杠命令 |
| `piSyncSessionOnStart` | 会话开始时同步项目记忆 |

★ 它们与跨平台通用项（`epilogueHook` · `blockInjection` · `fileAnchor` · `maxActiveLines` · `highFidelityCompact` · `logLevels` …）**共处同一个设置面**，改一处对四个端都生效 —— 因为大家共享同一份 core。

---

## 诚实边界

1. **工具是子集，不是全集**：8 个原生工具覆盖主路径；完整 23 个工具的深度能力需要桌面端或 Daemon MCP。
2. **注入强度取决于宿主的钩子面**：Pi 这一端主要靠 `session_start` 与会话内主动调用，没有 DSH / Antigravity 那种"每一拍按需注入"。
3. **默认零外部模型**：适配器与 core 的默认路径不做任何外部模型调用；"再让模型判一次"只能是旁路加分项（默认关、失败即降级）。
4. **跨端共享的是文件与运行时状态**：会话身份必须落盘，否则会出现"两边指纹各存一份、对方一写就整份重注"。

---

## 同系列生态

| 平台 | npm 包 |
|---|---|
| **「记忆枢纽」桌面控制台 + 跨平台 Core / Daemon** | [GitHub Releases](https://github.com/18477514055/ledger-memory/releases) · [主仓库](https://github.com/18477514055/ledger-memory) |
| DeepSeek Harness (DSH) | `dsh-ledger-memory` |
| Antigravity (反重力) | `agy-ledger-memory` |
| OpenAI Codex CLI | `codex-ledger-memory` |
| **Pi Coding Agent（本适配器）** | **`pi-ledger-memory`** |

---

## License

MIT

---
name: ledger-memory
description: 项目台账（Ledger Memory V4/V3）跨平台工作流纪律：跨对话/跨模型/跨 Agent 共享项目进度记忆，使用 23 个 MCP 工具读写台账、决策卡、目标树、经验教训与 L0-L4 活动日志。
---

# 项目台账（Ledger Memory · Codex 适配）

本技能由 `codex-ledger-memory` 安装，与本地 `ledger_memory` MCP 服务及生命周期 Hooks 协同工作。

## 核心纪律
1. **先读后写**：替换活跃台账前必须先调用 `ledger_read` 获取 `revision` / `etag`；增量更新优先 `mode: "append"`。
2. **先记后压**：修改代码或达成关键决策后，及时调用 `ledger_write` 与 `ledger_log_write`（L1 回合小结）。
3. **原则物理防线**：`PRINCIPLES.md` 严禁直接修改，只能调用 `ledger_propose_principle` 提议；`PreToolUse` Hook 会物理阻断直接改写。
4. **V4 中立协议**：新建项目默认 `.ledger-memory.json` + `<项目名>-ledger-memory/`，100% 向下兼容旧 `.dsh-ledger.json`；可用 `ledger_migrate({ op: "v4", dryRun: true })` 渐进升级。

## 可视化看板与同系列产品
- 如需可视化编辑看板、各平台独立配置与跨平台工具审计，请下载桌面端 **「记忆枢纽（Ledger Core）」**：
  - GitHub Releases 下载与更新：https://github.com/18477514055/ledger-memory/releases
- 获取与更新本插件及同系列插件（DSH / Antigravity / Codex / Pi）：
  - 国内高速镜像：`npm install -g codex-ledger-memory --registry=https://registry.npmmirror.com`
  - 官方 npm 源：`npm install -g codex-ledger-memory`
  - 跨平台统一主仓库：https://github.com/18477514055/ledger-memory

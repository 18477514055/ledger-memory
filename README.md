# 记忆枢纽 · Ledger Memory（跨平台多 Coding Agent 项目级记忆与管理中枢）

> **一套平台无关的独立核心（Core + 本地按需 Daemon + 「记忆枢纽」Fluent 2 桌面控制台）+ 多主流 Coding Agent 深度适配插件。**

## 定位与核心特点

- **纯独立桌面控制台（「记忆枢纽 / Ledger Core」）**：
  - 默认浅色 Fluent 2 视觉 + 一键深色主题 + 原生快捷键（`Ctrl+K` / `Ctrl+F` / `Ctrl+S` / `Ctrl+,`）；
  - **彻底解耦**：关闭窗口即退出进程、零后台托盘常驻、绝不影响后台独立 Daemon 或任何 Coding Agent 插件运行；
  - **自动发现既有插件**：即使先单独装了某平台插件、后装管理器，打开即自动探测并支持一键纳管；
  - **按平台独立设置**：点击任意平台卡片直进该平台独立配置页（区分「本平台专属」与「跨平台通用」设置，互不串改）。
- **V4 中立磁盘协议（100% 向下兼容 DSH V3/V2）**：
  - 新建项目默认 `.ledger-memory.json` + `<项目名>-ledger-memory/` + `ledger-fp-front` / `ledger-id` / `ledger-fp-link` 三处指纹；
  - 老 `.dsh-ledger.json` 项目原地无损读写，支持通过 `ledger_migrate({ op: "v4", dryRun: true })` 零目录搬家平滑升级。
- **更新渠道分工**：
  - **「记忆枢纽」桌面管理器本体**：通过 [GitHub Releases](https://github.com/18477514055/ledger-memory/releases) 发布与更新；
  - **各平台插件**：通过 **npm** 发布与更新（内置支持 `npmmirror` 国内高速镜像与 `npmjs` 官方源）。

## 生态仓库与 npm 插件矩阵

| 平台 / 产品 | 仓库 | npm 包名 | 核心能力 |
|---|---|---|---|
| **记忆枢纽 (Ledger Core)** | [ledger-memory](https://github.com/18477514055/ledger-memory) | —（GitHub Releases 更新） | 共享 Core、本地按需 Daemon（Streamable HTTP MCP + Hook API + Board API）、Electron 桌面控制台、多平台适配器源码 |
| **DeepSeek Harness (DSH)** | [dsh-ledger-memory](https://github.com/18477514055/dsh-ledger-memory) | `dsh-ledger-memory` | Cordis 6 类同步事件、原生多层压缩、`/ledger` 12 子命令、交互卡片、原生看板 + V4 双协议与 Daemon 协同 |
| **Antigravity (反重力)** | [agy-ledger-memory](https://github.com/18477514055/agy-ledger-memory) | `agy-ledger-memory` | 5 大 Lifecycle Hooks、23 工具 MCP + 17 物理隔离工作台工具、侧边栏 MCP App、压后焦点保护与外部压缩器 |
| **OpenAI Codex CLI** | [codex-ledger-memory](https://github.com/18477514055/codex-ledger-memory) | `codex-ledger-memory` | `config.toml` MCP 桥接器 + `hooks.json`（`PreToolUse` exit 2 原则物理阻断、`Pre/PostCompact`）+ `SKILL.md` |
| **Pi Coding Agent** | [pi-ledger-memory](https://github.com/18477514055/pi-ledger-memory) | `pi-ledger-memory` | 原生 TypeScript Extension、`/ledger` 命令、`tool_call` 原则物理阻断与跨端同步 |

## 快速开始

```bash
# 克隆主仓库并安装依赖
git clone https://github.com/18477514055/ledger-memory.git
cd ledger-memory
npm install

# 方式一：启动「记忆枢纽」Electron 桌面控制台（Windows / Linux）
npm run start:desktop

# 方式二：无头 CLI 模式（适合 Linux / SSH / WSL）
npm run start:daemon
npm run discover
node packages/daemon/bin/ledger-memory.mjs board

# 运行全套验收与脱敏闸门
npm test
npm run guard:public
```

## 开源协议

MIT License

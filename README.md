# 记忆枢纽 · Ledger Memory

> **一套平台无关的项目级记忆内核（Core + 本地 Daemon + 桌面控制台），加上五个主流 Coding Agent 的深度适配。**
> 管的不是聊天记录，是**项目自身的记忆载体 —— 台账**。

`github.com/18477514055/ledger-memory` · MIT · 核心 `@ledger-memory/core` 零第三方运行时依赖（纯 Node.js ESM）

---

## 它真正兑现的三件事

能力可以罗列很多条，但**兑现价值的只有三件**。下面每一条都写明它靠什么成立，不是愿景。

### 一、一份记忆，四个 Agent 共用 —— 换对话、换模型、换宿主，进度不断

同一个项目的记忆是**一份**（活跃台账 + 决策卡片 + 回合流水 + 经验教训 + 活动日志），**按项目统一，不按会话分家，也不按平台分家**：

- **开局即推**：任何一端的新会话，第一回合就收到当前状态的注入 —— 不必等谁交代，也不必自己想起来去查；
- **同源可辨**：条目行首带会话编号，谁写的、什么时候写的，一眼可辨；
- **冲突保护**：整份替换请传 `ifMatch`，冲突时重新读取；活跃台账也可用 `ifRevision` 保留其他会话新增的列表项。选块归档要求精确修订号，不接受过期编号。
- **跨端验证**：`tests/cross-platform-compat.test.mjs` 和 `tests/v5-bridge.test.mjs` 可直接导入 DSH 源码，检查磁盘互写、三处指纹和相同输入下的动态唤醒结果。

⇒ 差别在一句话：**项目只有一份进度，谁进来看到的都是同一份。**

### 二、超长对话下，仍然守得住四条底线

长对话里最先崩的从来不是"记得多不多"，而是这四条：**准确性 · 可回溯 · 延续性 · 主动回查**。
它们各自绑着具体机制：

| 底线 | 它靠什么成立 |
|---|---|
| **准确性** | 结论必须带证据（`文件:行号` 或原样输出）；拿不到写「未知 / 需复核」，禁止编造；关键口径由自检**自己数**，不照抄报告 |
| **可回溯** | 压缩**之前**把用户原话、报错原文、变更文件清单与重读入口落成**逐字胶囊**；被压掉的每一段都留 `seq` 区间，`ledger_recall` 可按区间读回**逐字原文**（含推理过程）；宿主官方会话日志是最后一道底牌 |
| **延续性** | 台账持续注入 + 归档只追加不删除 + 交接单把指针推进新会话首轮；决策一卡一文件，永不参与归档 |
| **主动回查** | **索引是推给模型的，不是等模型来查**：每回合自动带上「最近的工作」（带真实时间戳、倒序、明说"已经做过了，不要重做"）、记忆面地图与阅读顺序 —— 让"还有哪些没读"也可见 |

★ 关于「超长」的一处实测：注入正文**没有被砍过**。某具体宿主上 1770 条注入里 0 条含「已截断」——
GUI 上那句"已截断"是**客户端预览的显示折行**，模型拿到的是全量。二者不是一回事，判「有没有丢」只能回会话日志量字符数。

### 三、控制台关掉，不影响任何插件 —— 解耦不是口号，是进程边界

- 桌面控制台**关闭窗口即彻底退出本进程**：不强驻托盘、零后台常驻内存；
- 它退出时 **绝不停止独立后台 Daemon**；
- 各平台插件**自带降级内核**：Daemon 不在线时毫秒级优雅降级，功能照常，只是少了跨平台视图。

⇒ 三个进程各自独立：**插件**（宿主内）· **Daemon**（后台按需）· **控制台**（你看的时候才存在）。任一缺席都不影响其余两者。

---

## 架构：三件套 + 五个适配

```
┌──────────────────────────────────────────────────────────────┐
│  「记忆枢纽」桌面控制台 (Electron)   ← 你看的时候才存在，关即退出 │
└───────────────────────────┬──────────────────────────────────┘
                            │ HTTP /api/*
┌───────────────────────────▼──────────────────────────────────┐
│  本地 Daemon  (127.0.0.1, 按需拉起, Bearer Token)              │
│  /mcp  Streamable HTTP MCP   ·   /api/*  Hook / Board / Audit  │
└───────────────────────────┬──────────────────────────────────┘
                            │ 共享 core
┌───────────────────────────▼──────────────────────────────────┐
│  @ledger-memory/core   同源 Phase 1–3 内核 · 零第三方运行时依赖 │
│  协议 · 指纹 · 台账 · 稳定事项 · 卡片 · 统一检索 · 大记忆地图   │
└───────┬──────────┬──────────┬──────────┬─────────────────────┘
        │          │          │          │          │
      DSH     Antigravity    Codex       Pi      OpenCode
```

| 包 | 职责 |
|---|---|
| `packages/core` | 平台无关协议内核：V5 卡片与状态、Phase 1–3 稳定事项 `workItem`、13 面统一检索与跨面证据、大记忆地图与共用意见暂存、V4/V3 清单、文件指纹、台账读写、扩展记忆、日志与胶囊、文件锚定、注入、压缩保护、共享生命周期与看板服务 |
| `packages/daemon` | 本地统一服务：标准 Streamable HTTP MCP 端点（25 标准模型工具）+ Hook API + Board/Map API + 设置/原则/插件管理 + 审计流 + 插件自动发现 |
| `packages/desktop` | 「记忆枢纽」桌面控制台（Fluent 2，浅色默认 + 一键深色，原生快捷键，含单项目大记忆地图与意见暂存） |
| `adapters/codex` | Codex CLI 适配：`config.toml` MCP 桥（25 工具）+ `hooks.json` + `SKILL.md` |
| `adapters/pi` | Pi Coding Agent 适配：原生 TypeScript Extension（25 工具） |
| `adapters/opencode` | OpenCode 适配：`opencode.json` MCP 桥（25 工具）+ 原生 JS 插件钩子（`tool.execute.before` / `system.transform` / `session.compacting` / `event`） |

---

## 平台矩阵

| 平台 | npm 包 | 接入方式 | 这个平台做的事 |
|---|---|---|---|
| **DeepSeek Harness (DSH)** | `dsh-ledger-memory` | Cordis 宿主插件 | 1.10.0 参考实现：Phase 1–3 长程连续性、大记忆地图、25 工具、内核压缩、交互卡片、原生看板 |
| **Antigravity (反重力)** | `agy-ledger-memory` | 5 个 Lifecycle Hooks + 25 个 MCP 工具 + MCP App 工作台 | 通过 PreInvocation 与轨迹识别压缩、预存胶囊并恢复；内置大记忆地图与共用意见工作台；有无 Daemon 都走同一生命周期 |
| **OpenAI Codex CLI** | `codex-ledger-memory` | 本地 MCP 桥（25 工具）+ 10 个事件 + Skill | 须信任钩子。PostCompact 只登记，在 SessionStart(compact) 或下一个可注入事件恢复 |
| **Pi Coding Agent** | `pi-ledger-memory` | 原生 TypeScript Extension | 25 个原生工具、隐藏上下文消息、压前压后事件、收尾检查与 `/ledger` 命令 |
| **OpenCode** | `opencode-ledger-memory` | 本地 MCP 桥（25 工具）+ 原生 JS 进程内插件 | `tool.execute.before` 原则物理防线、`experimental.chat.system.transform` 注入、`experimental.session.compacting` 压前固化与 `event` 生命周期 |

DSH 是独立的参考实现，另四端共用本仓 Core。五端可以指向同一项目目录；会话 ID、压缩周期及工具回执仍按宿主隔离。上表描述当前源码，不代表 npm 已发布版本。

### V5 记忆在各端如何工作

1. 开局推送状态锚点和记忆地图。回合内用用户问题、相关文件与报错按需唤醒，单次最多 3 条决策和 2 条经验教训。退役卡退出常规榜；有替代关系时可追到新卡。
2. 写入决策可附 `v5`，写入台账或回合小结可附 `hotState`。`STATE.md` 聚合项目现状及最近三个会话现场。`ledger_lessons` 支持修订、替代和退役。
3. `ledger_archive({plan:true})` 列出块编号和冷却候选。确认后将返回的 `revision` 作为 `ifRevision`，提交 `blocks` 和 `tier`（1 留摘要、2 留指针、3 只归档）。净产出计量依赖宿主报告，不把上下文总量当成产出。
4. 已有隔离目录可明确调用 `ledger_migrate({op:"v5"})` 开始分批升级；`v5_commit` 写入已核实抬头，待补为空时更新协议号。V5 不要求更换清单名。普通开局不会自动升级，旧扁平项目须先隔离目录。
5. 压前保存胶囊不等于宿主已压缩。改文件后，成功更新活跃台账并分流才清除回合欠账；L1 可计入压缩周期落盘，但不是活跃台账更新。宿主支持时，收尾最多追回一次。

---

## V4 中立磁盘协议与旧清单

新建项目默认落 **V4 中立形态**；老项目**原地无损读写**，不需要搬家。

| 项 | V4（新） | V3/V2（旧，仍完整支持） |
|---|---|---|
| 清单文件 | `.ledger-memory.json` | `.dsh-ledger.json` |
| 记忆目录 | `<项目名>-ledger-memory/` | 同（可由 `memoryRoot` 指定） |
| frontmatter 指纹 | `ledger-fp-front:` | `dsh-fp-front:` |
| 行内信标 | `<!--ledger-id:…-->` | `<!--dsh-id:…-->` |
| 链接引用定义 | `[ledger-fp-link]: ledger-memory-fp …` | `[dsh-fp-link]: dsh-ledger-fp …` |

★ **读侧双认**：任何一端都能同时读懂两套前缀；**写侧按项目代次决定**写哪一套。
★ **升级是渐进式**：`ledger_migrate({ op: "v4", dryRun: true })` 先预览。正式迁移会切换清单名并更新旧指纹载体，不搬动 V3 隔离目录。

### 为什么指纹要"中立"

记忆文件会被改名、搬家、被 Markdown 渲染器清洗、被整理脚本重排。指纹在三处冗余落款（frontmatter / 行内 / 链接定义），**任一处还在就能认回原身份**。
★ 中性名（`ledger-*`）不是审美：**同一份记忆会被四个不同宿主读写**，前缀里带某一家的名字是错的。

---

## 本地 Daemon：一个后台进程统一服务所有平台

按需拉起，监听 `127.0.0.1`；端口冲突自动递增；运行时状态落 `~/.ledger-memory/daemon.json`（`LEDGER_MEMORY_HOME` 可重定向）。

**安全三条**（都有端到端测试守着）：
1. `/health` 与静态页面之外的全部 `/mcp` 与 `/api/*` 路由均**强校验 Bearer Token（或同源 `HttpOnly; SameSite=Strict` Cookie）**，并校验 `Host` 与 `Origin` 头（非法跨源返回 `403`）；`ledger-stdio-bridge` 会自动从 `~/.ledger-memory/daemon.json`（权限 `0600`）读取 Token 注入；
2. **Host 头校验**（防 DNS Rebinding）；
3. 对宿主私有配置（如 DSH 的 `cordis.patch.yml`）**只读解析，绝不擅自改写**。

| 面 | 端点 |
|---|---|
| **MCP** | `/mcp` —— 标准 Streamable HTTP，供 Codex / Pi / 任意 MCP 客户端接入 |
| **Hooks** | `/api/hooks/dispatch` —— 各平台 Lifecycle Hook 统一投递口 |
| **看板 / 回溯** | `/api/board/{items,item,logs,capsules,archives,shadowed,save,extension,migrate,readonly-file}` |
| **设置** | `/api/settings` · `-reset` · `-broadcast`（改动实时广播给所有平台） |
| **原则** | `/api/principles` · `-decide` · `-grant`（`PRINCIPLES.md` 只能提议，不能直改） |
| **插件管理** | `/api/plugins/{discover,adopt,toggle,sync,rollback}` |
| **生态** | `/api/ecosystem` · `/api/ecosystem/check-update` · `/api/bootstrap` · `/api/sync/project` |
| **审计** | `/api/audit/{tools,record,export}` |

### 插件自动发现：先装插件、后装管理器，一样能用

这一点单独说，因为它是最容易被忽略的现实路径：**用户往往先单独装了某个平台插件，很久以后才装管理器**。

`plugin-discovery` 会**全只读**地探测本机已有安装：

- **DSH** —— `~/.dsh/profiles/<profile>/node_modules/dsh-ledger-memory` + `cordis.patch.yml` + `plugin-data`
- **Antigravity** —— `~/.gemini/config/plugins/agy-ledger-memory` + `dist` 完整性 + `mcp_config` / `hooks`
- **Codex CLI** —— `~/.codex/config.toml` + `hooks.json`
- **Pi / OpenCode** —— 各自插件目录

发现即可**一键纳管**，纳管前**自动备份**，不满意可**回滚**。

---

## 「记忆枢纽」桌面控制台

- **彻底解耦**：关闭窗口即退出进程，零托盘常驻，**绝不影响后台 Daemon 或任何平台插件**；
- **自动发现既有插件**：打开即探测本机已装的插件，支持一键纳管；
- **按平台独立设置**：点平台卡片直进该平台配置页，明确区分「本平台专属」与「跨平台通用」，**互不串改**；
- **一处看全部**：核心记忆看板 + 四类只读回溯视图（归档 / 胶囊与交接 / L0–L4 日志 / 被压段）+ 原则审批 + 本机工具审计。

---

## 快速开始

```bash
# 1) 拿到主仓库
git clone https://github.com/18477514055/ledger-memory.git
cd ledger-memory
npm install

# 2) 二选一
npm run start:desktop     # 图形控制台（Windows / Linux）
npm run start:daemon      # 无头 CLI（Linux / SSH / WSL）

# 3) 无头模式下常用
npm run discover                             # 探测本机已装插件
node packages/daemon/bin/ledger-memory.mjs board   # 在终端看记忆看板
```

**再装你需要的那一端插件**（只装你要用的，不必全装）：

```bash
# 国内镜像（推荐）
npm install -g dsh-ledger-memory    --registry=https://registry.npmmirror.com
npm install -g agy-ledger-memory    --registry=https://registry.npmmirror.com
npm install -g codex-ledger-memory  --registry=https://registry.npmmirror.com
npm install -g pi-ledger-memory     --registry=https://registry.npmmirror.com
```

★ **更新渠道是分开的**：桌面管理器走 **GitHub Releases**；各平台插件走 **npm**。
★ 桌面端更新与插件更新互不牵连 —— 这是上面那条"解耦"的直接结果。

---

## 验证：各测试覆盖的行为

`npm test` 跑全套；`npm run guard:public` 跑发布前脱敏闸门。

| 测试 | 它证明什么 |
|---|---|
| `tests/core-v4.test.mjs` | V4 中立协议、V3/V2 向下兼容、渐进迁移、按平台开关 |
| `tests/cross-platform-compat.test.mjs` | 共享 Core ⇄ DSH 源码双向互写；本地设置 `DSH_LEDGER_LIB_DIR` 指向 DSH 插件的 `lib` 目录，CI 缺失即失败 |
| `npm run test:parity` | V5 迁移与 DSH 对照、看板无损编辑、注入与压缩、MCP、Codex 与 Pi 事件。主仓无同级反重力源码时只测自身 MCP；实际双端比较另需同级源码和依赖 |
| `tests/daemon-mcp.test.mjs` | 监听绑定 + 端口冲突自动递增 + `daemon.json` 落盘 + Bearer 防 CSRF + Host 防 DNS Rebinding |
| `tests/mutation-probes.test.mjs` | **反向/变异探针**：每条核心安全守卫被破坏时必须报错 —— 杜绝"全绿但其实没在守" |
| `tests/plugin-discovery.test.mjs` | "先装插件、后装管理器"的自动探测、一键纳管、备份回滚、本机实盘探测 |

★ 为什么单独列"变异探针"：**"我改坏了"≠"断言看得见"** —— 一条守卫只要没有被反向验证过，就不知道它到底还在不在。
★ `scripts/pre-push-guard.mjs` 是发布前的**内容闸门**：扫描将被推送的那棵树，命中记忆面内容就拦下（git 历史推上去就撤不回来）。

---

## 已知边界（不粉饰）

1. **不预设任何模板**：台账的文件划分、命名与字段结构由模型初始化时依项目类型自行确定；本套件只承担**检测、注入、回写、归档、跨端同步**这些流程性职责。
2. **主线的准确性不依赖第二个 AI**：默认路径做**零外部模型调用**。任何"用模型再判一次"的能力都只能是旁路加分项（默认关、失败即降级、预算中性），**不得成为任何能力的前置**。
3. **提示词级干预 ≠ 机制级强制**：注入能做的是"在最容易出错的那一刻，把'先查原文'放到注意力最近的位置"；它做不到"保证模型一定去查"。要量效果，只能靠回归语料说话。
4. **跨平台共享的是"文件与运行时状态"，不是"进程内存"**：所以身份（会话编号）必须落盘，否则会出现"两边各存一份指纹、对方一写就整份重注"这类问题 —— 见各平台插件的实现说明。
5. **各平台能力不对等**：钩子多的宿主（如 DSH / Antigravity）能拿到 Lifecycle 级别的拦截与采集；只支持 MCP 的宿主只能拿到工具级能力。**这不是缺陷，是宿主能力差异**。

---

## 许可

MIT License

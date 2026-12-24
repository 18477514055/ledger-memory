---
name: ledger-memory
description: 使用 ledger-memory MCP（25 工具）与 OpenCode 原生插件维护跨会话项目台账、稳定事项、大记忆地图与共用意见暂存；用于恢复进度、跨面取证、记录变更与教训、压缩前分流、V5 热状态和交接。
---

# OpenCode 项目台账工作流

1. **先核对项目。** 调用 `ledger_status` 核对项目根、协议与 revision；没有台账时先判断是否需要长期维护。若已存在旧清单，直接兼容使用，不重建、不自动迁移。
2. **按需回查与跨面取证。** 原生插件会在开局与增量变化时通过 `experimental.chat.system.transform` 自动向系统提示注入最新上下文（空转零注入）。需要核对细节时，先用 `ledger_search`（支持 `unified:true` 13 面统一检索、`evidence:true` 跨面证据与冲突提示、`external:true` 源码/文档），再用 `ledger_read` 指定 `entry` 核对原文（读单卡会自动附带大记忆地图修订/候选沿革与开放意见注记）。压后如有疑点，用 `ledger_recall` 回查原始记录。
3. **大记忆地图（`ledger_map`）与共用意见（`ledger_opinions`）。** 使用 `ledger_map` 进行全库导航与覆盖率检查（`overview`）、多维或历史日期检索（`query`）、按事件地址前后翻页读连续原文（`expand`）、统计逐字出现频次（`occurrences`）、双日期变更对比（`diff`）、关系与主线登记（`relate`）、自由笔记登记（`register_note`）、分批整理/合并/撤销与离线总图（`curate`）、同源冲突解决（`origin`）与非递归审计回查（`audit`）。`ledger_opinions` 读写项目级共用意见暂存（`list`/`add`/`resolve`/`dismiss`/`delete`），仅在用户主动询问或点名处理时使用，不得主动发问或擅自改写记忆。
4. **写前读，冲突重读，稳定事项优先结构化更新。** 替换活跃台账前取当前 revision，增量内容优先 `mode:"append"`；持续推进中的长期事项优先通过 `ledger_write({ target:"active", workItem:{ id, goal, progress, gap, next, evidence, status } })` 按同一 `id` 更新，待合并项与历史版本通过 `workAction`（`list`/`read`/`merge`/`restore`/`maintain`）管理。可用 V5 时用 `hotState` 更新当前落点和下一步。
5. **先记后压。** 修改工作区或形成重要结论后用 `ledger_write` 更新现状、`ledger_log_write` 记 L1 小结、`ledger_triage` 分流（留/落/丢）。L1 不替代活跃台账。OpenCode 压缩触发时插件会自动执行 `BeforeCompact` 预固化胶囊并在 `session.compacted` 后的下一轮走 `AfterCompact` 恢复。
6. **原则须由用户决定。** 原生插件的 `tool.execute.before` 会物理拦截对 `PRINCIPLES.md` 的未授权写入。提出原则变更请使用 `ledger_propose_principle`，未批准前不宣称生效；限时直接写入须经用户通过工作台授权并通过 `ledger_principles_access` 核实状态。

---
name: ledger-memory
description: 使用 ledger_memory MCP（25 工具）维护跨会话项目台账、稳定事项、大记忆地图与共用意见暂存；用于恢复进度、查找既有决策、跨面取证、记录变更与教训、压缩前分流、V5 热状态和交接。
---

# Codex 项目台账工作流

1. **先核对项目。** 调用 `ledger_status` 核对项目根、协议与 revision；没有台账时先判断是否需要长期维护。若已存在旧清单，直接兼容使用，不重建、不自动迁移。
2. **按需回查与跨面取证。** 启动和每次用户提交时会收到上下文；V5 动态召回的命中只是线索。先用 `ledger_search`（可传 `unified:true` 启用 13 面统一检索，`evidence:true` 附带跨面证据与冲突提示，`external:true` 纳入源码/文档）精确检索符号、文件名和卡号，再用 `ledger_read` 指定 `entry` 核对原文（读单卡会自动附带大记忆地图的修订/候选沿革与开放意见注记）。压后如有疑点，用 `ledger_recall` 查原始记录。钩子缺失时主动读取 `active`、目标和相关卡片。
3. **大记忆地图（`ledger_map`）与共用意见（`ledger_opinions`）。** 需要把握全库脉络、查历史视角、核对改口或翻阅连续原文时，调用 `ledger_map`：`overview` 看覆盖率与主线总览，`query` 按关键词/卡号/历史日期 `asOf` 检索，`expand` 按事件地址 `ev:<scope>:<ref>@<ver>#L<start>-L<end>` 前后翻页读连续原文，`occurrences` 统计逐字出现频次，`diff` 对比双日期变更，`relate` 登记主线/关系，`register_note` 登记自由笔记，`curate` 评估/分批整理/合并/撤销与离线总图，`origin` 处理同源冲突，`audit` 非递归回查送达审计。`ledger_opinions` 读写项目级共用意见暂存（`list`/`add`/`resolve`/`dismiss`/`delete`），仅在用户主动询问或点名处理时使用，不得主动发问或擅自改写记忆。
4. **写前读，冲突重读，稳定事项优先结构化更新。** 替换活跃台账前取当前 revision，增量内容优先 `mode:"append"`；持续推进中的长期事项优先使用 `ledger_write({ target:"active", workItem:{ id, goal, progress, gap, next, evidence, status } })` 按同一 `id` 更新，待合并或历史版本通过 `workAction`（`list`/`read`/`merge`/`restore`/`maintain`）处理。使用工具返回的 `ifRevision` 或 `etag` 并遵循实际参数说明，不要把新的 revision 套在未经复核的旧稿上。可用 V5 时用 `hotState` 标明当前落点和下一步。
5. **先记后压。** 修改工作区或形成重要结论后用 `ledger_write` 更新现状，`ledger_log_write` 记 L1 小结，`ledger_triage` 分流必须保留、可回查和已过期的信息。L1 不替代活跃台账。失败、预览和跳过不算写成功。收到 Stop 提醒时检查本轮欠项，完成后再结束；不要为了通过检查虚构变更。
6. **原则须由用户决定。** 不直接改写 `PRINCIPLES.md` 或项目另行指定的原则文件；通过 `ledger_propose_principle` 提议，未批准前不宣称生效。只在用户明确同意并且宿主支持时使用 `ledger_principles_access`。

若 `/mcp` 中没有 `ledger_memory`，或 `/hooks` 显示未信任，告知用户检查安装、启用状态与命令路径；不要替用户批准。宿主钩子不是完整对话备份，不把未核实的摘要当作证据。

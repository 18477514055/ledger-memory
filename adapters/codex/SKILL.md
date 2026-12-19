---
name: ledger-memory
description: 使用 ledger_memory MCP 维护跨会话项目台账；用于恢复进度、查找既有决策、记录变更与教训、压缩前分流、V5 热状态和交接。
---

# Codex 项目台账工作流

1. **先核对项目。** 调用 `ledger_status` 核对项目根、协议与 revision；没有台账时先判断是否需要长期维护。若已存在旧清单，直接兼容使用，不重建、不自动迁移。
2. **按需回查。** 启动和每次用户提交时会收到上下文；V5 动态召回的命中只是线索。先用 `ledger_search` 精确检索符号、文件名和卡号，再用 `ledger_read` 指定 `entry` 核对原文。压后如有疑点，用 `ledger_recall` 查原始记录。钩子缺失时主动读取 `active`、目标和相关卡片。
3. **写前读，冲突重读。** 替换活跃台账前取当前 revision，增量内容优先 `mode:"append"`；使用工具返回的 `ifRevision` 或 `etag` 并遵循实际参数说明。不要把新的 revision 套在未经复核的旧稿上。可用 V5 时用 `hotState` 标明当前落点和下一步。
4. **先记后压。** 修改工作区或形成重要结论后用 `ledger_write` 更新现状，`ledger_log_write` 记 L1 小结，`ledger_triage` 分流必须保留、可回查和已过期的信息。L1 不替代活跃台账。失败、预览和跳过不算写成功。收到 Stop 提醒时检查本轮欠项，完成后再结束；不要为了通过检查虚构变更。
5. **原则须由用户决定。** 不直接改写 `PRINCIPLES.md` 或项目另行指定的原则文件；通过 `ledger_propose_principle` 提议，未批准前不宣称生效。只在用户明确同意并且宿主支持时使用 `ledger_principles_access`。

若 `/mcp` 中没有 `ledger_memory`，或 `/hooks` 显示未信任，告知用户检查安装、启用状态与命令路径；不要替用户批准。宿主钩子不是完整对话备份，不把未核实的摘要当作证据。

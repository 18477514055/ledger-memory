# 记忆枢纽（Ledger Core）设计系统规范 — `DESIGN_SYSTEM.md`

> 基于本机 `desktop-principles` + `fluent-tokens` + `fluent-adapter-css` 技能构建，采用 Windows 原生 Fluent 2 设计语言。

## 1. 品牌与定位
- **产品名称**：`记忆枢纽` / `Ledger Core`（桌面快捷方式不带“控制台”字样）
- **运行定位**：纯独立桌面控制台——关窗即退出、零托盘常驻、绝不影响后台独立 Daemon 或任何 Coding Agent 插件的正常工作。
- **默认主题**：**浅色（`data-theme="light"`）**，支持一键切换深色（`data-theme="dark"`），全部颜色严格来自官方 `fluent.css`（184 语义 token，0 魔法色值）。

## 2. 色彩与层次（Fluent 2 Semantic Tokens）
- **画布背景**：`--colorNeutralBackground3`（侧栏与外层画布）、`--colorNeutralBackground2`（工作区底板）、`--colorNeutralBackground1`（主卡片、编辑器、输入框表面）。
- **前景文字**：`--colorNeutralForeground1`（标题/主文）、`--colorNeutralForeground2`（次级内容）、`--colorNeutralForeground3`（说明/时间戳/辅助标签）。
- **描边分层**：Windows 风格使用 `1px solid var(--colorNeutralStroke2)` 勾勒面板边缘，浮层（命令面板/弹窗）使用 `var(--shadow16)` / `var(--shadow64)`。
- **语义状态色**：品牌主操作 `--colorBrandBackground` / `--colorBrandBackgroundHover`；成功 `--colorStatusSuccessBackground1` / `--colorStatusSuccessForeground1`；警告 `--colorStatusWarningBackground1` / `--colorStatusWarningForeground1`；高危 `--colorStatusDangerBackground1` / `--colorStatusDangerForeground1`。

## 3. 桌面 UX 硬纪律（可审计）
- **无汉堡菜单**：左栏永久可见（232px），高信息密度 8px 栅格。
- **0 层嵌套卡片**：所有信息区扁平分块，不在卡片内再套卡片。
- **指针与交互反馈**：每个可点击控件具备 `120ms ease-out` 的 `:hover` 反馈（不做弹跳/缩放动画）与 `2px solid var(--colorCompoundBrandStroke)` `:focus-visible` 焦点环；按钮高度 28–32px（满足 WCAG 2.5.8 ≥24×24px）。
- **原生快捷键**：`Ctrl+K` 命令面板 · `Ctrl+F` 聚焦搜索 · `Ctrl+S` 保存 · `Ctrl+,` 全局设置 · `Esc` 关闭浮层。

# 多仓库单一真源发布指引（RELEASING）

本生态由 **1 个跨平台主仓 + 4 个独立平台插件仓** 组成。为了避免任何协作者或 Agent 再次遇到「找不到打包源 / README 改了但包里还是旧版」的问题，所有插件均遵循**单一真源 + 默认预演 + 自动脱敏**原则：

| 目标 | 单一真源位置 | 发布渠道 | 预演命令（安全只读） | 正式发布命令 |
|---|---|---|---|---|
| **主仓（记忆枢纽 / Core / Daemon）** | 本仓库根目录 | GitHub + Releases（**不发 npm**） | `npm run guard:public && npm test` | `git push origin main` + `gh release create` |
| **codex-ledger-memory** | 本仓库 `adapters/codex/` | GitHub + npm | `npm run release:codex` | `node scripts/release-adapters.mjs codex --push-github --publish-npm` |
| **pi-ledger-memory** | 本仓库 `adapters/pi/` | GitHub + npm | `npm run release:pi` | `node scripts/release-adapters.mjs pi --push-github --publish-npm` |
| **agy-ledger-memory** | `agy-ledger-memory` 源码目录 | GitHub + npm | `npm run release:dry` | `npm run release:apply` |
| **dsh-ledger-memory** | `dsh-ledger-memory` 仓库 | 私有库 → `tools/public-sync.mjs --apply` → GitHub + npm | `node tools/public-sync.mjs` | `node tools/public-sync.mjs --apply` + `npm publish` |

## 只同步 Git 源码，不发版

主仓运行 `node scripts/release-adapters.mjs all --source-only`，反重力源码目录运行 `node scripts/release-agy.mjs --source-only`。两条命令只构建并验证 `dist-release` 下的候选树，不运行 npm publish、Git 推送或标签/Release 操作。该参数与发布开关互斥。

在独立仓库最新 main 的干净检出中按已跟踪路径同步候选树；反重力只同步源码和测试，不复制 dist。对照差异，核实远端没有独有改动，明确列出新增源码和测试后再提交，普通快进推送。最后核对远端 main 与提交号。不要使用 `--push-github` 代替此流程：它还可能创建标签和 Release。

## 关键约定

1. **改文档直接改真源**：修改 `adapters/codex/README.md`、`adapters/pi/README.md` 或 `adapters/*/package.json` 版本号后，直接运行 `release-adapters.mjs` 即可把改动同步进零依赖构建产物、独立 GitHub 仓库与 npm 包。
2. **保留远端历史**：`release-adapters.mjs` 与 `release-agy.mjs` 在 `--push-github` 时会先拉取对应独立仓库的 `origin/main`，在其上生成增量快进提交，绝不强推覆盖历史。
3. **脱敏与冒烟前置**：所有脚本在推送或发包前都会自动执行本机路径 / 记忆目录 / 凭据扫描与核心冒烟测试；任一未过立即中止。
4. **npm 凭据**：发布脚本自动读取环境变量 `NPM_CONFIG_USERCONFIG`（Windows 下若存在本地插件上传器 `npmrc` 也会自动识别），严禁将令牌写入仓库。

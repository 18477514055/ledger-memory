/**
 * 生态产品清单、多源下载引导与版本更新检查模块
 *
 * 更新渠道分工：
 * - 管理器本体（「记忆枢纽 / Ledger Core」）：通过 GitHub Releases 检查更新与下载（https://github.com/18477514055/ledger-memory/releases）
 * - 各平台插件（dsh / agy / codex / pi）：通过 npm 检查更新与安装（默认支持国内 npmmirror 镜像与官方 npmjs 源）
 */
import https from "node:https";
import { CORE_VERSION, formatLocalTime } from "@ledger-memory/core";
import { discoverAllLocalPlugins } from "./plugin-discovery.js";

export const MAIN_REPO_URL = "https://github.com/18477514055/ledger-memory";
export const MAIN_RELEASES_API = "https://api.github.com/repos/18477514055/ledger-memory/releases/latest";

export const DOWNLOAD_MIRRORS = [
  {
    id: "npmmirror",
    name: "国内镜像 (npmmirror 淘宝源 · 插件 npm 更新)",
    registryUrl: "https://registry.npmmirror.com",
    recommendedInCn: true,
    cliFlag: "--registry=https://registry.npmmirror.com",
  },
  {
    id: "npmjs",
    name: "npm 官方源 (registry.npmjs.org · 插件 npm 更新)",
    registryUrl: "https://registry.npmjs.org",
    recommendedInCn: false,
    cliFlag: "",
  },
];

export const ECOSYSTEM_PRODUCTS = [
  {
    id: "ledger-core-desktop",
    name: "记忆枢纽 (Ledger Core)",
    role: "独立桌面控制台 · 通过 GitHub Releases 更新",
    updateChannel: "github",
    npmPackage: null,
    localVersion: CORE_VERSION,
    githubUrl: MAIN_REPO_URL,
    releasesUrl: `${MAIN_REPO_URL}/releases`,
    description: "纯独立桌面控制台（Fluent 2 浅色默认），聚合本机所有 Coding Agent 的项目台账、按平台独立配置、工具流水审计与插件中心；关闭即退出，绝不影响后台插件运行。",
  },
  {
    id: "dsh-ledger-memory",
    platform: "dsh",
    name: "DSH 台账记忆插件",
    role: "DeepSeek Harness 原生 Cordis 深度插件 · 通过 npm 更新",
    updateChannel: "npm",
    npmPackage: "dsh-ledger-memory",
    githubUrl: "https://github.com/18477514055/dsh-ledger-memory",
    description: "原生挂载 DSH 6 类同步事件、多层高保真压缩、/ledger 12 子命令、交互卡片与原生看板，已支持 V4 中立协议与 Daemon 协同。",
  },
  {
    id: "agy-ledger-memory",
    platform: "antigravity",
    name: "Antigravity 台账记忆插件",
    role: "反重力原生 MCP + 5 Hooks + MCP App 工作台 · 通过 npm 更新",
    updateChannel: "npm",
    npmPackage: "agy-ledger-memory",
    githubUrl: "https://github.com/18477514055/agy-ledger-memory",
    description: "提供 23 工具 + 17 工作台工具、5 大生命周期钩子、压后焦点保护与外部高保真压缩器。",
  },
  {
    id: "codex-ledger-memory",
    platform: "codex",
    name: "Codex CLI 台账记忆适配器",
    role: "Codex MCP + hooks.json 生命周期/压缩钩子 + Skills · 通过 npm 更新",
    updateChannel: "npm",
    npmPackage: "codex-ledger-memory",
    githubUrl: "https://github.com/18477514055/codex-ledger-memory",
    description: "通过 config.toml 接入本地 MCP 桥接器（23 标准模型工具）与 hooks.json 拦截 PRINCIPLES.md、采集活动日志并编排压缩前后重注。",
  },
  {
    id: "pi-ledger-memory",
    platform: "pi",
    name: "Pi Coding Agent 台账记忆扩展",
    role: "Pi 进程内 TypeScript Extension + /ledger 命令 · 通过 npm 更新",
    updateChannel: "npm",
    npmPackage: "pi-ledger-memory",
    githubUrl: "https://github.com/18477514055/pi-ledger-memory",
    description: "原生注册台账核心工具与 /ledger 命令，通过 tool_call 阻断误改原则、挂载会话周期钩子并与记忆枢纽同步状态。",
  },
];

function fetchJsonHttps(url, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": `ledger-core-desktop/${CORE_VERSION}`,
          Accept: "application/json",
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          try {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: JSON.parse(body) });
          } catch {
            resolve({ ok: false, status: res.statusCode, error: "invalid_json" });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "timeout" });
    });
    req.on("error", (err) => resolve({ ok: false, error: String(err?.message || err) }));
  });
}

/** 完整 Semver 比较（支持主/次/修订号与 prerelease 优先级，如 3.0.0-alpha.1 < 3.0.0） */
export function compareSemver(a = "0.0.0", b = "0.0.0") {
  const parse = (raw) => {
    const clean = String(raw || "0.0.0").trim().replace(/^v/i, "").split("+")[0];
    const dashIdx = clean.indexOf("-");
    const mainStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const preStr = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
    const main = mainStr.split(".").map((n) => parseInt(n, 10) || 0);
    const pre = preStr ? preStr.split(".") : [];
    return { main, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pa.main[i] || 0) < (pb.main[i] || 0)) return -1;
    if ((pa.main[i] || 0) > (pb.main[i] || 0)) return 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na < nb) return -1;
      if (na > nb) return 1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else {
      if (ia < ib) return -1;
      if (ia > ib) return 1;
    }
  }
  return 0;
}

function resolveProductsWithLocalVersions(discoverOpts = {}) {
  const discoveredByPlatform = new Map();
  try {
    const scan = discoverAllLocalPlugins(discoverOpts);
    for (const p of scan.plugins || []) {
      discoveredByPlatform.set(p.id, p);
    }
  } catch {
    // 忽略探测异常
  }
  return ECOSYSTEM_PRODUCTS.map((prod) => {
    if (prod.updateChannel === "github") {
      return { ...prod, localVersion: CORE_VERSION, installed: true };
    }
    const found = prod.platform ? discoveredByPlatform.get(prod.platform) : null;
    return {
      ...prod,
      localVersion: found?.installed ? found.version || null : null,
      installed: Boolean(found?.installed),
    };
  });
}

export function getEcosystemInfo(discoverOpts = {}) {
  return {
    ok: true,
    brand: {
      zh: "记忆枢纽",
      en: "Ledger Core",
      version: CORE_VERSION,
      repoUrl: MAIN_REPO_URL,
      releasesUrl: `${MAIN_REPO_URL}/releases`,
    },
    mirrors: DOWNLOAD_MIRRORS,
    products: resolveProductsWithLocalVersions(discoverOpts),
  };
}

/**
 * 发起只读远端版本检查：
 * - 管理器本体固定通过 GitHub Releases 检查更新
 * - 各平台插件通过所选 npm 源（npmmirror 国内镜像 / npmjs 官方源）检查更新
 */
export async function checkUpdates({ mirror = "npmmirror", discoverOpts = {} } = {}) {
  const chosen = DOWNLOAD_MIRRORS.find((m) => m.id === mirror) || DOWNLOAD_MIRRORS[0];
  const checkedAt = formatLocalTime(new Date(), true);
  const products = resolveProductsWithLocalVersions(discoverOpts);
  const results = [];

  for (const prod of products) {
    let remoteVersion = null;
    let status = "not_published_yet";
    let error = null;
    let channelUsed = prod.updateChannel;

    if (prod.updateChannel === "github") {
      const r = await fetchJsonHttps(MAIN_RELEASES_API, 4500);
      if (r.ok && r.data?.tag_name) {
        remoteVersion = String(r.data.tag_name).replace(/^v/, "");
        status = compareSemver(prod.localVersion || "0.0.0", remoteVersion) < 0 ? "update_available" : "up_to_date";
      } else {
        status = "unreachable";
        error = r.error || `HTTP ${r.status}`;
      }
    } else {
      const url = `${chosen.registryUrl}/${encodeURIComponent(prod.npmPackage)}/latest`;
      const r = await fetchJsonHttps(url, 4000);
      if (r.ok && r.data?.version) {
        remoteVersion = r.data.version;
        status = !prod.localVersion
          ? "not_installed"
          : compareSemver(prod.localVersion, remoteVersion) < 0
            ? "update_available"
            : "up_to_date";
      } else if (r.status === 404) {
        status = "not_published_yet";
      } else {
        status = "unreachable";
        error = r.error || `HTTP ${r.status}`;
      }
    }

    results.push({
      id: prod.id,
      name: prod.name,
      updateChannel: channelUsed,
      npmPackage: prod.npmPackage,
      localVersion: prod.localVersion,
      remoteVersion,
      status,
      error,
      installCmd: prod.npmPackage
        ? chosen.cliFlag
          ? `npm install -g ${prod.npmPackage} ${chosen.cliFlag}`
          : `npm install -g ${prod.npmPackage}`
        : `从 GitHub Releases 下载最新「记忆枢纽」：${prod.releasesUrl}`,
    });
  }

  return {
    ok: true,
    mirror: chosen,
    checkedAt,
    results,
  };
}

/**
 * 记忆枢纽（Ledger Core）—— 纯独立 Electron 桌面控制台主进程
 *
 * 彻底解耦设计（严格遵守用户拍板 A3）：
 * 1. 本程序只是纯控制台：关闭窗口即彻底退出本进程（不强驻托盘、零后台常驻内存）。
 * 2. 控制台启动时连接独立后台运行的 Daemon（若未运行则拉起独立 detached 后台进程）。
 * 3. 关闭/退出本控制台时 **绝不停止独立后台 Daemon**，无论本软件开不开，DSH / Antigravity / Codex / Pi 等所有平台插件均 100% 独立正常工作。
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, shell, ipcMain, Menu } from "electron";
import { ensureDaemonRunning, startDaemon } from "@ledger-memory/daemon";
import { CORE_VERSION, getLedgerMemoryHome, writeJsonAtomic, formatLocalTime } from "@ledger-memory/core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let mainWindow = null;
let fallbackInlineDaemon = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function registerDesktopInstallMarker() {
  try {
    const markerPath = path.join(getLedgerMemoryHome(), "desktop-app.json");
    writeJsonAtomic(markerPath, {
      name: "记忆枢纽",
      enName: "Ledger Core",
      version: CORE_VERSION,
      desktopDir: path.resolve(__dirname, ".."),
      execPath: process.execPath,
      updatedAt: formatLocalTime(new Date(), true),
    });
  } catch {
    // 忽略标记写入异常
  }
}

async function resolveDaemonEndpoint() {
  const cliPath = path.resolve(__dirname, "../../daemon/bin/ledger-memory.mjs");
  const ensured = await ensureDaemonRunning({
    cliScriptPath: cliPath,
    autoSpawn: true,
    waitTimeoutMs: 4500,
  });
  if (ensured.ok && ensured.state?.port && ensured.state?.token) {
    return { port: ensured.state.port, token: ensured.state.token, external: true };
  }
  // 极端兜底：仅当独立进程拉起受阻时才进程内临时启动
  fallbackInlineDaemon = await startDaemon({ idleExitMinutes: 0 });
  return { port: fallbackInlineDaemon.port, token: fallbackInlineDaemon.token, external: false };
}

async function createMainWindow({ port, token }) {
  Menu.setApplicationMenu(null);
  const iconPath = path.resolve(__dirname, "../assets/icon.png");
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 980,
    minHeight: 640,
    title: "记忆枢纽 · Ledger Core",
    backgroundColor: "#f5f5f5",
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const originUrl = `http://127.0.0.1:${port}`;
  // 通过 HttpOnly; SameSite=Strict Cookie 实现免密无感鉴权，绝不在 URL 或 window 全局暴露裸 Token
  await win.webContents.session.cookies.set({
    url: originUrl,
    name: "ledger_session",
    value: token,
    httpOnly: true,
    sameSite: "strict",
    path: "/",
  });
  win.loadURL(`${originUrl}/`);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(`${originUrl}/`)) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  // 禁止主窗口导航跳离本地 Daemon 源（外链自动交由系统默认浏览器打开）
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`${originUrl}/`) && url !== originUrl) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) {
        shell.openExternal(url);
      }
    }
  });

  win.on("closed", () => {
    mainWindow = null;
  });

  return win;
}

ipcMain.handle("ledger:open-external", (_ev, url) => {
  if (typeof url === "string" && /^https?:\/\//.test(url)) {
    return shell.openExternal(url);
  }
  return false;
});

if (gotLock) {
  app.whenReady().then(async () => {
    registerDesktopInstallMarker();
    const ep = await resolveDaemonEndpoint();
    mainWindow = await createMainWindow(ep);
  });
}

// 严格纯控制台策略：关窗即彻底退出本应用，绝不驻留托盘，也绝不停止独立后台 Daemon
app.on("window-all-closed", async () => {
  if (fallbackInlineDaemon) {
    try {
      await fallbackInlineDaemon.stop();
    } catch {
      // 忽略
    }
  }
  app.quit();
});

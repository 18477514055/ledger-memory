/**
 * 生成 Fluent 2 蓝色几何品牌图标（assets/icon.png + assets/icon.ico）
 * 并在 Windows 桌面创建原生快捷方式「记忆枢纽.lnk」（零黑色终端窗、双击直接启动完整 Electron 应用）
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const desktopPkgDir = path.join(rootDir, "packages", "desktop");
const assetsDir = path.join(desktopPkgDir, "assets");
fs.mkdirSync(assetsDir, { recursive: true });

// 生成 128x128 精致 Fluent 2 蓝色圆角矩阵图标 PNG（纯 Node zlib 零依赖）
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeBrandPng(size = 128) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const r = size * 0.22;
  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x++) {
      const px = rowOff + 1 + x * 4;
      // 圆角矩形判定
      const dx = Math.max(0, r - x, x - (size - 1 - r));
      const dy = Math.max(0, r - y, y - (size - 1 - r));
      const dist = Math.hypot(dx, dy);
      if (dist > r + 0.5) {
        raw[px] = 0; raw[px + 1] = 0; raw[px + 2] = 0; raw[px + 3] = 0;
        continue;
      }
      // Fluent 2 Brand Blue 渐变 (#0f6cbd -> #115ea3)
      const t = (x + y) / (2 * size);
      let R = Math.round(15 + (17 - 15) * t);
      let G = Math.round(108 + (94 - 108) * t);
      let B = Math.round(189 + (163 - 189) * t);
      let A = dist > r - 0.8 ? Math.round(255 * Math.max(0, 1 - (dist - (r - 0.8)) / 1.3)) : 255;

      // 中心绘制清晰白色“四节点枢纽 + 账本条纹”几何图腾
      const nx = x / size;
      const ny = y / size;
      const inBar1 = nx >= 0.26 && nx <= 0.74 && ny >= 0.27 && ny <= 0.36;
      const inBar2 = nx >= 0.26 && nx <= 0.62 && ny >= 0.45 && ny <= 0.54;
      const inBar3 = nx >= 0.26 && nx <= 0.74 && ny >= 0.63 && ny <= 0.72;
      const inHub = Math.hypot(nx - 0.71, ny - 0.495) <= 0.068;
      if (inBar1 || inBar2 || inBar3 || inHub) {
        R = 255; G = 255; B = 255;
      }

      raw[px] = R; raw[px + 1] = G; raw[px + 2] = B; raw[px + 3] = A;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngToIco(pngBuf, size = 128) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(1, 4); // 1 image
  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

const pngBuf = makeBrandPng(128);
const pngPath = path.join(assetsDir, "icon.png");
const icoPath = path.join(assetsDir, "icon.ico");
fs.writeFileSync(pngPath, pngBuf);
fs.writeFileSync(icoPath, pngToIco(pngBuf, 128));

if (process.platform === "win32") {
  const electronExe = path.join(rootDir, "node_modules", "electron", "dist", "electron.exe");
  if (!fs.existsSync(electronExe)) {
    throw new Error(`未找到 Electron 二进制: ${electronExe}`);
  }
  const desktopDir = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", "[Environment]::GetFolderPath('Desktop')"],
    { encoding: "utf8" }
  ).trim();
  const lnkPath = path.join(desktopDir, "记忆枢纽.lnk");
  const psScript = `
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut('${lnkPath.replace(/'/g, "''")}')
$sc.TargetPath = '${electronExe.replace(/'/g, "''")}'
$sc.Arguments = '"${desktopPkgDir.replace(/'/g, "''")}"'
$sc.WorkingDirectory = '${desktopPkgDir.replace(/'/g, "''")}'
$sc.IconLocation = '${icoPath.replace(/'/g, "''")},0'
$sc.Description = '记忆枢纽 (Ledger Core) — 跨平台台账记忆管理与全局看板'
$sc.Save()
`;
  execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], { stdio: "inherit" });
  console.log("✅ 已生成图标并创建桌面快捷方式:", lnkPath);
}

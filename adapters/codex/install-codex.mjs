#!/usr/bin/env node
// 源码安装：直接引用工作树内脚本，不复制或改写 npm 稳定运行时。
import { fileURLToPath } from "node:url";
import { installCodex } from "./standalone-installer.mjs";

const sourceDir = fileURLToPath(new URL(".", import.meta.url));
console.log(JSON.stringify(installCodex({ sourceDir }), null, 2));

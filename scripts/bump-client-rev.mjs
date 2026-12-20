// 让浏览器重新拉取包内的 client.*.js 分块。
//
// 为什么需要：DSH 给 `/plugins/<包>/<chunk>` 的缓存键是**入口 client.js 的 rev**
// （由 client.js 的 mtime/ctime/size 算出）。只改分块、不动 client.js 时，
// rev 不变 → 浏览器按 immutable 缓存继续用旧分块，表现就是「改了代码但界面没变」。
//
// 用法：改完任何 client.*.js 之后跑一次 `node scripts/bump-client-rev.mjs`
// （或 `npm run bump:rev`），再刷新页面。宿主代码改动仍需重启 DSH。
import { utimesSync } from "node:fs";
import { fileURLToPath } from "node:url";

const target = fileURLToPath(new URL("../client.js", import.meta.url));
const now = new Date();
utimesSync(target, now, now);
console.log(`client.js mtime → ${now.toISOString()}（浏览器会重新拉分块）`);

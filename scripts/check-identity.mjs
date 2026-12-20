/**
 * 身份一致性检查 —— 改名前后的「静默炸点」都在这儿堵住。
 *
 * ═══ 为什么需要这个 ═══
 *
 * 2026-12-10 本插件从 `dsh-prompt-easymanager` 复制出来独立维护，改名涉及
 * 六处**互相必须一致**的东西：
 *
 *   ① `package.json` 的 `name`
 *   ② 十几个 `client*.js` 里 `window.__ModuleLoader__.load({ id })` 的 id
 *   ③ `client.js` 的 `exports.name`（cordis fiber 的 entry 名）
 *   ④ `cordis.patch.yml` 的 id / name
 *   ⑤ `index.js` 的 `PLUGIN_ID` + 8 条路由前缀
 *   ⑥ `package.json` 的 `dsh.id` / `dsh.version` / `version`
 *
 * DSH 的模块表**直接拿包名当键**（`client-modules/src/client/manifest.ts`：
 * `Entry name == package name`）。所以这六处只要有一处漏改，症状都是
 * 「设置页整片空白」或 `loaded without registering` —— **不会**是启动报错，
 * 排查起来很绕。这个脚本把它们变成一条命令能查的事。
 *
 * 用法：`node scripts/check-identity.mjs`（也是 `npm run check:identity`）
 *
 * ⚠️ **不需要** DSH 运行时，纯读文件 + 正则。
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

/** 记录失败项；末尾统一报告，不要一有问题就 exit（一次看完所有问题）。 */
const problems = [];
function fail(message) {
  problems.push(message);
}
function check(condition, message) {
  if (!condition) fail(message);
}

function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8");
}

function readJson(rel) {
  return JSON.parse(read(rel));
}

const pkg = readJson("package.json");
const NAME = pkg.name;
const VERSION = pkg.version;

// ── ① 包名自身 ──────────────────────────────────────────────────────────────
check(typeof NAME === "string" && NAME !== "", "package.json 缺少 name");
check(
  pkg.dsh && pkg.dsh.id === NAME,
  `package.json dsh.id（${pkg.dsh?.id}）必须等于 name（${NAME}）`,
);

// ── ⑥ 版本三处一致 ──────────────────────────────────────────────────────────
check(
  pkg.dsh && pkg.dsh.version === VERSION,
  `package.json dsh.version（${pkg.dsh?.version}）必须等于 version（${VERSION}）`,
);

const indexJs = read("index.js");
const versionInCode = /const PLUGIN_VERSION = "([^"]+)"/.exec(indexJs)?.[1];
check(
  versionInCode === VERSION,
  `index.js 的 PLUGIN_VERSION（${versionInCode}）必须等于 package.json 的 version（${VERSION}）`,
);

const pluginIdInCode = /const PLUGIN_ID = "([^"]+)"/.exec(indexJs)?.[1];
check(
  pluginIdInCode === NAME,
  `index.js 的 PLUGIN_ID（${pluginIdInCode}）必须等于包名（${NAME}）`,
);

// ── ② / ③ 客户端 chunk 的注册 id ────────────────────────────────────────────
const clientFiles = readdirSync(ROOT).filter((f) => f === "client.js" || /^client\..+\.js$/.test(f));
check(clientFiles.length > 0, "一个 client*.js 都没找到，目录是不是不对？");

for (const file of clientFiles.sort()) {
  const src = read(file);
  const ids = [...src.matchAll(/__ModuleLoader__\.load\(\{\s*\n?\s*id:\s*"([^"]+)"/g)].map((m) => m[1]);
  check(ids.length > 0, `${file}: 没有找到 __ModuleLoader__.load({ id }) —— 结构变了？`);
  for (const id of ids) {
    check(id === NAME, `${file}: load({ id: "${id}" }) 必须等于包名 "${NAME}"（否则 loaded without registering）`);
  }
}

// chunk 名必须真的存在（宿主 require.async 拼错文件名同样是白屏）
const chunkNames = [...clientFiles]
  .map((f) => [f, read(f)])
  .flatMap(([f, src]) => [...src.matchAll(/chunk:\s*"([^"]+)"/g)].map((m) => [f, m[1]]))
  .filter(([, chunk]) => !clientFiles.includes(chunk));
for (const [file, chunk] of chunkNames) {
  fail(`${file}: chunk: "${chunk}" 指向的文件不在包目录里`);
}

const exportsName = /exports\.name = "([^"]+)"/.exec(read("client.js"))?.[1];
check(
  exportsName === NAME,
  `client.js 的 exports.name（${exportsName}）必须等于包名（${NAME}）`,
);

// ── ④ cordis 补丁 ──────────────────────────────────────────────────────────
const patch = read("cordis.patch.yml");
const patchIds = [...patch.matchAll(/^\s*(?:-\s*)?(?:id|name):\s*(\S+)\s*$/gm)].map((m) => m[1]);
check(patchIds.length > 0, "cordis.patch.yml 里没找到 id / name");
for (const id of patchIds) {
  check(id === NAME, `cordis.patch.yml 的 ${id} 必须等于包名 "${NAME}"`);
}

// ── ⑤ 路由：宿主声明的那几条，客户端必须一模一样地请求 ──────────────────────
const hostRoutes = new Set(
  [...indexJs.matchAll(/export const \w+_PATH = "([^"]+)"/g)].map((m) => m[1]),
);
check(hostRoutes.size > 0, "index.js 里没找到 export const *_PATH —— 路由声明方式变了？");
for (const route of hostRoutes) {
  check(
    route.startsWith(`/api/${NAME}/`),
    `index.js 的路由 ${route} 前缀必须是 /api/${NAME}/`,
  );
}

const clientRoutes = new Set(
  [...read("client.js").matchAll(/const ROUTE_\w+ = "([^"]+)"/g)].map((m) => m[1]),
);
for (const route of clientRoutes) {
  check(hostRoutes.has(route), `client.js 请求了 ${route}，但 index.js 没声明这条路由`);
}
for (const route of hostRoutes) {
  check(clientRoutes.has(route), `index.js 声明了 ${route}，但 client.js 没用到 —— 漏改还是多余？`);
}

// 客户端分块里也不能出现其它前缀的路由（复制粘贴改名的典型漏网）
for (const file of clientFiles.sort()) {
  const src = read(file);
  const bad = [...src.matchAll(/["'`](\/api\/[a-z0-9-]+)\//g)]
    .map((m) => m[1])
    .filter((p) => p !== `/api/${NAME}`);
  for (const p of new Set(bad)) {
    fail(`${file}: 出现了别的路由前缀 ${p}/，应该是 /api/${NAME}/`);
  }
}

// ── 旧名字的残留 ────────────────────────────────────────────────────────────
//
// ⚠️ 先**剥掉注释和字符串之外的东西**再扫：改名说明里必然要写旧名字
//    （「本插件从 `dsh-prompt-easymanager` 独立出来」），那不算残留。
//    真正危险的是**代码里**还指着旧名字 —— 那种不会报错，只会静默失效。
//    所以注释整段跳过，字符串**保留**（`"prompt-easymanager"` 这种正是要抓的）。
function stripComments(src) {
  let out = "";
  let i = 0;
  let state = "code";
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (state === "code") {
      if (c === "/" && next === "/") {
        state = "line";
        i += 2;
        continue;
      }
      if (c === "/" && next === "*") {
        state = "block";
        i += 2;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        state = c;
        out += c;
        i++;
        continue;
      }
      out += c;
      i++;
      continue;
    }
    if (state === "line") {
      if (c === "\n") {
        state = "code";
        out += c;
      }
      i++;
      continue;
    }
    if (state === "block") {
      if (c === "*" && next === "/") {
        state = "code";
        i += 2;
        continue;
      }
      if (c === "\n") out += c; // 保留换行，行号才对得上
      i++;
      continue;
    }
    // 字符串内部
    if (c === "\\") {
      out += c + (next ?? "");
      i += 2;
      continue;
    }
    if (c === state) {
      state = "code";
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const LEGACY_ALLOWED = [
  // 旧插件的状态文件名 —— 首次启动要照着它去找、去复制
  ["index.js", "dsh-prompt-easymanager-state.json"],
  // 旧心跳的 .tmp 残留 —— 顺手清掉
  ["scripts/lib/heartbeat.mjs", "dsh-prompt-easymanager-heartbeat.json.tmp"],
  // 旧的环境变量名 —— 作为兜底仍然认
  ["index.js", "DSH_PROMPT_EASYMANAGER_CATALOG"],
];

const codeFiles = [
  ...clientFiles,
  "index.js",
  ...readdirSync(join(ROOT, "scripts", "lib")).filter((f) => f.endsWith(".mjs")).map((f) => `scripts/lib/${f}`),
  ...readdirSync(join(ROOT, "scripts", "lib", "routes"))
    .filter((f) => f.endsWith(".mjs"))
    .map((f) => `scripts/lib/routes/${f}`),
  "cordis.patch.yml",
];

for (const file of codeFiles.sort()) {
  // yml 没有 JS 注释，但 `#` 注释同样要跳过。
  const isYml = file.endsWith(".yml");
  const src = isYml ? read(file) : stripComments(read(file));
  src.split("\n").forEach((line, i) => {
    if (!line.includes("prompt-easymanager")) return;
    if (isYml && line.trim().startsWith("#")) return;
    const allowed = LEGACY_ALLOWED.some(([f, needle]) => f === file && line.includes(needle));
    if (!allowed) {
      fail(`${file}:${i + 1}: 残留旧名字（非注释）—— ${line.trim().slice(0, 110)}`);
    }
  });
}

// ── ⑦ docs/permissions.md 里手抄的 engines 必须跟 package.json 一致 ─────────
// 那份文档是给人看的，但抄错就会对外宣称一个错的兼容范围，所以让它可校验。
{
  const doc = read("docs/permissions.md");
  const block = doc.match(/```json\n([\s\S]*?)```/);
  if (!block) {
    fail("docs/permissions.md 找不到 ```json 代码块（兼容范围那段）");
  } else {
    let documented;
    try {
      // 文档里那段是 `"engines": { … }` 这样的片段（不带外层花括号），补一层再解析。
      const raw = block[1].trim();
      documented = JSON.parse(raw.startsWith("{") ? raw : `{${raw}}`);
    } catch (error) {
      fail(`docs/permissions.md 的 json 代码块不是合法 JSON：${error.message}`);
    }
    if (documented) {
      const same =
        JSON.stringify(documented.engines ?? null) === JSON.stringify(pkg.engines ?? null);
      check(
        same,
        "docs/permissions.md 手抄的 engines 与 package.json 不一致：\n" +
          `      文档: ${JSON.stringify(documented.engines ?? null)}\n` +
          `      包内: ${JSON.stringify(pkg.engines ?? null)}`,
      );
    }
  }
}

// ── 报告 ────────────────────────────────────────────────────────────────────
if (problems.length > 0) {
  console.error(`✗ 身份检查失败（${problems.length} 项）：\n`);
  for (const p of problems) console.error(`  · ${p}`);
  console.error(
    "\n提示：改名时最容易漏的是 client*.js 里的 load({ id })，" +
      "它不改不会报错，只会让设置页整片空白。",
  );
  process.exit(1);
}

console.log(
  `✓ 身份检查通过：包名 ${NAME}@${VERSION}` +
    `（${clientFiles.length} 个客户端文件、${hostRoutes.size} 条路由全部对齐）`,
);

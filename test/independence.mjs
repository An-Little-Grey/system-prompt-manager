// system-prompt-manager · 「独立于旧插件」专项自测
//
// 用法：node test/independence.mjs
//
// 覆盖 v0.5.0 改名（dsh-prompt-easymanager → system-prompt-manager）里
// **错了就丢数据 / 静默白屏**的那几件事：
//
//   1. 身份一致性（包名 / chunk 注册 id / 路由 / 版本四处对齐）—— 跑脚本本体
//   2. 状态文件继承：旧 → 新，**复制**、旧文件不动、新文件已有就不覆盖
//   3. 提示词库迁移：旧用户目录 → 新目录，catalog + 正文一起搬、旧目录保留
//   4. 两个旧位置的先后顺序：近的搬到了就不搬远的
//   5. 旧段落名前缀仍然被当成「本插件注入」（不认就会把自家段落显示成原生段落）
//
// 全程用临时目录，不碰真实用户数据。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 默认导入仓库根目录（本文件在 <仓库根>/test/ 下）；也可用 PM_PLUGIN_DIR 指向别处的插件目录。
const PLUGIN_ROOT = process.env.PM_PLUGIN_DIR
  ? `${process.env.PM_PLUGIN_DIR.replace(/\/?$/, "")}/`
  : new URL("../", import.meta.url).pathname;
const PLUGIN = new URL(`file://${PLUGIN_ROOT}`);

const { inheritStateFile } = await import(new URL("scripts/lib/state-inherit.mjs", PLUGIN));
const { migrateLibraryOutOfPackage } = await import(
  new URL("scripts/lib/library-migration.mjs", PLUGIN)
);
const { listSectionsForAgent } = await import(
  new URL("scripts/lib/session-sections.mjs", PLUGIN)
);

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

// ⚠️ 异步用例必须走这个 —— 用 test() 包 async 函数的话，断言在 Promise 里跑，
//    而计数是同步做的：断言炸了也照报 ✓，等于没测。
async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

/** 每个用例一个一次性目录，跑完就删。 */
function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "spm-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── 1. 身份一致性（直接跑插件自带的那支脚本）────────────────────────────────
test("身份检查脚本通过（包名/chunk id/路由/版本全部对齐）", () => {
  const r = spawnSync(process.execPath, [join(PLUGIN_ROOT, "scripts", "check-identity.mjs")], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `脚本退出码 ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /身份检查通过/);
});

test("包名与 dsh.id 一致，且不再叫 dsh-prompt-easymanager", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "system-prompt-manager");
  assert.equal(pkg.dsh.id, "system-prompt-manager");
  assert.equal(pkg.version, pkg.dsh.version, "version 与 dsh.version 必须一致");
});

// ── 2. 状态文件继承 ─────────────────────────────────────────────────────────
test("继承：旧文件存在、新文件不存在 → 复制过去，旧文件原样保留", () => {
  withTmp((dir) => {
    const oldFile = join(dir, "dsh-prompt-easymanager-state.json");
    const newFile = join(dir, "system-prompt-manager-state.json");
    writeFileSync(oldFile, '{"schemaVersion":4,"presets":[]}', "utf8");

    const { from } = inheritStateFile({ targetFile: newFile, legacyFiles: [oldFile], log() {} });

    assert.equal(from, oldFile);
    assert.ok(existsSync(newFile), "新文件应该被创建");
    assert.equal(readFileSync(newFile, "utf8"), readFileSync(oldFile, "utf8"));
    assert.ok(existsSync(oldFile), "旧文件必须还在（复制不是移动）");
  });
});

test("继承：新文件已存在 → 一个字都不动，也不再看旧文件", () => {
  withTmp((dir) => {
    const oldFile = join(dir, "dsh-prompt-easymanager-state.json");
    const newFile = join(dir, "system-prompt-manager-state.json");
    writeFileSync(oldFile, '{"presets":["旧的"]}', "utf8");
    writeFileSync(newFile, '{"presets":["新的"]}', "utf8");

    const { from } = inheritStateFile({ targetFile: newFile, legacyFiles: [oldFile], log() {} });

    assert.equal(from, null, "不该继承");
    assert.equal(readFileSync(newFile, "utf8"), '{"presets":["新的"]}', "新文件不能被覆盖");
  });
});

test("继承：旧文件都不在 → 什么都不做，不报错", () => {
  withTmp((dir) => {
    const newFile = join(dir, "system-prompt-manager-state.json");
    const { from } = inheritStateFile({
      targetFile: newFile,
      legacyFiles: [join(dir, "没有这个.json")],
      log() {},
    });
    assert.equal(from, null);
    assert.ok(!existsSync(newFile));
  });
});

test("继承：按「新 → 旧」顺序取第一个存在的旧文件", () => {
  withTmp((dir) => {
    const near = join(dir, "dsh-prompt-easymanager-state.json");
    const far = join(dir, "dsh-prompt-manager-state.json");
    const newFile = join(dir, "system-prompt-manager-state.json");
    writeFileSync(near, '{"who":"near"}', "utf8");
    writeFileSync(far, '{"who":"far"}', "utf8");

    const { from } = inheritStateFile({ targetFile: newFile, legacyFiles: [near, far], log() {} });

    assert.equal(from, near, "应该取更近的那个（easymanager），不是更早的");
    assert.equal(readFileSync(newFile, "utf8"), '{"who":"near"}');
  });
});

// ── 3./4. 提示词库迁移 ──────────────────────────────────────────────────────
function makeLibrary(dir, entries) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "catalog.json"),
    JSON.stringify({ version: 1, prompts: entries.map(([id]) => ({ id, file: `${id}.md` })) }),
    "utf8",
  );
  for (const [id, text] of entries) writeFileSync(join(dir, `${id}.md`), text, "utf8");
}

test("库迁移：catalog 和正文一起搬，旧目录保留不动", () => {
  withTmp((dir) => {
    const legacy = join(dir, "prompts");
    const target = join(dir, "system-prompt-manager", "prompts");
    const catalog = join(target, "catalog.json");
    makeLibrary(legacy, [["a", "正文 A"], ["b", "正文 B"]]);

    const r = migrateLibraryOutOfPackage({
      legacyDir: legacy,
      targetDir: target,
      targetCatalog: catalog,
      log() {},
      warn() {},
    });

    assert.equal(r.moved, true);
    assert.equal(r.entries, 2);
    assert.equal(r.bodies, 2);
    assert.equal(readFileSync(join(target, "a.md"), "utf8"), "正文 A");
    assert.equal(readFileSync(join(target, "b.md"), "utf8"), "正文 B");
    assert.ok(existsSync(join(legacy, "a.md")), "旧目录必须保留（复制不是移动）");
  });
});

test("库迁移：新位置已经有库 → 不覆盖", () => {
  withTmp((dir) => {
    const legacy = join(dir, "prompts");
    const target = join(dir, "system-prompt-manager", "prompts");
    const catalog = join(target, "catalog.json");
    makeLibrary(legacy, [["a", "旧的"]]);
    makeLibrary(target, [["a", "新的"]]);

    const r = migrateLibraryOutOfPackage({
      legacyDir: legacy,
      targetDir: target,
      targetCatalog: catalog,
      log() {},
      warn() {},
    });

    assert.equal(r.moved, false);
    assert.equal(readFileSync(join(target, "a.md"), "utf8"), "新的");
  });
});

test("库迁移：链式调用时近处搬到了就不再搬远处", () => {
  withTmp((dir) => {
    const near = join(dir, "prompts");
    const far = join(dir, "in-package-prompts");
    const target = join(dir, "system-prompt-manager", "prompts");
    const catalog = join(target, "catalog.json");
    makeLibrary(near, [["near", "近的"]]);
    makeLibrary(far, [["far", "远的"]]);

    // 复刻 index.js 里 migrateLibrary() 的顺序
    let first = null;
    for (const legacyDir of [near, far]) {
      const result = migrateLibraryOutOfPackage({
        legacyDir,
        targetDir: target,
        targetCatalog: catalog,
        label: "system-prompt-manager",
        log() {},
        warn() {},
      });
      if (result?.moved && !first) first = { ...result, from: legacyDir };
      if (result?.moved) break;
    }

    assert.ok(first, "应该搬过一次");
    assert.equal(first.from, near);
    assert.ok(existsSync(join(target, "near.md")), "近处的库应该在");
    assert.ok(!existsSync(join(target, "far.md")), "远处的库不该被合并进来");
  });
});

test("库迁移：空的出厂库不算「有货」，不搬", () => {
  withTmp((dir) => {
    const legacy = join(dir, "prompts");
    const target = join(dir, "system-prompt-manager", "prompts");
    const catalog = join(target, "catalog.json");
    makeLibrary(legacy, []);

    const r = migrateLibraryOutOfPackage({
      legacyDir: legacy,
      targetDir: target,
      targetCatalog: catalog,
      log() {},
      warn() {},
    });

    assert.equal(r.moved, false);
    assert.ok(!existsSync(catalog), "不该凭空造出一个库");
  });
});

// ── 5. 旧段落名前缀仍然算「自己的」──────────────────────────────────────────
await testAsync("段落读取：新旧两个前缀的自家段落都被过滤掉", async () => {
  const sections = [
    { name: "harness:identity", text: "原生" },
    { name: "system-prompt-manager:补丁", text: "新的自家段落" },
    { name: "prompt-manager:老补丁", text: "旧的自家段落" },
    { name: "team:policy", text: "原生 2" },
  ];
  const agent = {
    ctx: { systemPrompt: { assemble: async () => ({ sections }) } },
  };

  const found = await listSectionsForAgent({
    agent,
    readOriginal: Symbol("read-original"),
    selfPrefix: ["system-prompt-manager:", "prompt-manager:"],
    sessionIdOf: () => "s1",
  });

  assert.equal(found.outcome, "ok");
  assert.deepEqual(
    found.sections.map((s) => s.name),
    ["harness:identity", "team:policy"],
    "两个前缀的自家段落都该被滤掉，只留原生段落",
  );
});

await testAsync("真机启动：首次启动继承旧数据，并在心跳里写明来源", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spm-boot-"));
  try {
    // 造旧插件的数据
    writeFileSync(
      join(dir, "dsh-prompt-easymanager-state.json"),
      '{"schemaVersion":4,"presets":{"p1":{"name":"我的组合"}}}',
      "utf8",
    );
    mkdirSync(join(dir, "prompts"), { recursive: true });
    writeFileSync(
      join(dir, "prompts", "catalog.json"),
      '{"version":1,"prompts":[{"id":"a","name":"a","file":"a.md"}]}',
      "utf8",
    );
    writeFileSync(join(dir, "prompts", "a.md"), "A 的正文", "utf8");

    // 真的跑一遍宿主入口（它顶层的启动逻辑就是被测对象）
    const r = spawnSync(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(`file://${PLUGIN_ROOT}index.js`)})` +
          ".then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })",
      ],
      { encoding: "utf8", env: { ...process.env, DSH_HOME: dir } },
    );
    assert.equal(r.status, 0, `宿主入口导入失败：\n${r.stderr}`);

    // ⚠️ **直接读心跳文件**，不验调用方传了什么 —— 曾经有过「调用方传了、
    //    makeHeartbeat 里忘了挑」的坑，只验入参是发现不了的。
    const hb = JSON.parse(readFileSync(join(dir, "system-prompt-manager-heartbeat.json"), "utf8"));
    assert.equal(hb.plugin, "system-prompt-manager");
    assert.equal(
      hb.inheritedStateFrom,
      join(dir, "dsh-prompt-easymanager-state.json"),
      "心跳必须写明这次从哪个旧文件继承的",
    );
    assert.equal(hb.paths.state, join(dir, "system-prompt-manager-state.json"));
    assert.equal(
      hb.paths.prompts,
      join(dir, "system-prompt-manager", "prompts"),
      "库必须落在新命名空间下",
    );
    assert.equal(hb.libraryMigration.moved, true);
    assert.equal(hb.libraryMigration.from, join(dir, "prompts"));

    // 数据真的到位了，旧的原样留着
    assert.ok(existsSync(join(dir, "system-prompt-manager-state.json")));
    assert.equal(readFileSync(join(dir, "system-prompt-manager", "prompts", "a.md"), "utf8"), "A 的正文");
    assert.ok(existsSync(join(dir, "dsh-prompt-easymanager-state.json")), "旧状态文件必须保留");
    assert.ok(existsSync(join(dir, "prompts", "a.md")), "旧库必须保留");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("真机启动：第二次启动不再继承（不会把删掉的预设复活）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spm-boot2-"));
  try {
    writeFileSync(
      join(dir, "dsh-prompt-easymanager-state.json"),
      '{"schemaVersion":4,"presets":{"old":{"name":"旧插件的"}}}',
      "utf8",
    );
    writeFileSync(
      join(dir, "system-prompt-manager-state.json"),
      '{"schemaVersion":4,"presets":{}}',
      "utf8",
    );

    const boot = () =>
      spawnSync(
        process.execPath,
        [
          "-e",
          `import(${JSON.stringify(`file://${PLUGIN_ROOT}index.js`)})` +
            ".then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })",
        ],
        { encoding: "utf8", env: { ...process.env, DSH_HOME: dir } },
      );

    const r = boot();
    assert.equal(r.status, 0, r.stderr);

    const hb = JSON.parse(readFileSync(join(dir, "system-prompt-manager-heartbeat.json"), "utf8"));
    assert.equal(hb.inheritedStateFrom, null, "新文件已存在，不该再继承");
    assert.equal(
      readFileSync(join(dir, "system-prompt-manager-state.json"), "utf8"),
      '{"schemaVersion":4,"presets":{}}',
      "新状态文件不能被旧文件覆盖",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} 项通过`);

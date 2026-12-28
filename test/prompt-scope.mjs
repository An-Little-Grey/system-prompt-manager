// system-prompt-manager 提示词作用域回归（不启动 DSH）
//
// 覆盖新功能：非通用 Agent 预设下新建/编辑的提示词只属于该预设。
//   · 目录条目能带上 agentPreset
//   · 跨作用域编辑会复制一条专用条目，原共享条目不动
//   · 同一作用域内继续编辑仍是原来那条
//   · 预设变体能把引用从旧 id 换到专用副本
//   · Markdown 预设包导出/导入保留 agentPreset

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = process.env.PM_PLUGIN_DIR
  ? new URL(`file://${process.env.PM_PLUGIN_DIR.replace(/\/?$/, "/")}`)
  : new URL("../", import.meta.url);

const { createPromptLibrary, createPromptStore } = await import(
  new URL("scripts/lib/prompt-library.mjs", PLUGIN)
);
const { capturePreset, variantOf, replacePromptInVariant } = await import(
  new URL("scripts/lib/presets.mjs", PLUGIN)
);
const { serializePresetBundle, parsePresetBundle } = await import(
  new URL("scripts/lib/preset-transfer.mjs", PLUGIN)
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

function tempLibrary(entries) {
  const dir = mkdtempSync(join(tmpdir(), "pm-scope-"));
  const catalogPath = join(dir, "catalog.json");
  writeFileSync(catalogPath, JSON.stringify({ version: 1, prompts: entries }, null, 2));
  for (const entry of entries) {
    if (entry.file) writeFileSync(join(dir, entry.file), entry.text ?? "", "utf8");
  }
  return {
    dir,
    catalogPath,
    library: createPromptLibrary({ catalogPath, baseDir: dir }),
    store: createPromptStore({ catalogPath, baseDir: dir }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("提示词目录：agentPreset 会被读出并带到列表", () => {
  const t = tempLibrary([
    { id: "shared", name: "共享", mode: "append", file: "shared.md", text: "共享正文" },
    { id: "chat-only", name: "聊天专用", mode: "append", file: "chat-only.md", text: "聊天正文", agentPreset: "chat" },
  ]);
  try {
    const list = t.library.list();
    const shared = list.find((p) => p.id === "shared");
    const only = list.find((p) => p.id === "chat-only");
    assert.equal(shared.agentPreset, null);
    assert.equal(only.agentPreset, "chat");
    assert.equal(t.library.resolve("chat-only").agentPreset, "chat");
  } finally {
    t.cleanup();
  }
});

test("跨作用域编辑：复制专用条目，原共享条目和正文都不动", () => {
  const t = tempLibrary([
    { id: "shared", name: "共享", mode: "append", file: "shared.md", text: "原共享正文" },
  ]);
  try {
    const result = t.store.save({
      id: "shared",
      name: "共享",
      mode: "append",
      text: "只给聊天用的正文",
      agentPreset: "chat",
    });
    assert.equal(result.ok, true);
    assert.equal(result.clonedFrom, "shared");
    assert.notEqual(result.id, "shared");
    assert.equal(result.created, true);

    const raw = JSON.parse(readFileSync(t.catalogPath, "utf8"));
    const oldOne = raw.prompts.find((p) => p.id === "shared");
    const copy = raw.prompts.find((p) => p.id === result.id);
    assert.equal(oldOne.agentPreset, undefined, "原共享条目不能被写上作用域");
    assert.equal(readFileSync(join(t.dir, "shared.md"), "utf8"), "原共享正文", "原正文不能被改");
    assert.equal(copy.agentPreset, "chat");
    assert.equal(readFileSync(join(t.dir, copy.file), "utf8"), "只给聊天用的正文");

    t.library.reload();
    assert.equal(t.library.resolve(result.id).agentPreset, "chat");
    assert.equal(t.library.resolve("shared").agentPreset, null);
  } finally {
    t.cleanup();
  }
});

test("同一作用域再编辑：仍然更新那条专用提示词", () => {
  const t = tempLibrary([{ id: "shared", name: "共享", mode: "append", file: "shared.md", text: "原正文" }]);
  try {
    const first = t.store.save({
      id: "shared",
      name: "共享",
      mode: "append",
      text: "专用一版",
      agentPreset: "chat",
    });
    const second = t.store.save({
      id: first.id,
      name: "共享",
      mode: "append",
      text: "专用二版",
      agentPreset: "chat",
    });
    assert.equal(second.ok, true);
    assert.equal(second.id, first.id);
    assert.equal(second.created, false);
    assert.equal(second.clonedFrom, null);
    const raw = JSON.parse(readFileSync(t.catalogPath, "utf8"));
    assert.equal(raw.prompts.length, 2, "只应有原共享 + 一条专用");
    const copy = raw.prompts.find((p) => p.id === first.id);
    assert.equal(readFileSync(join(t.dir, copy.file), "utf8"), "专用二版");
  } finally {
    t.cleanup();
  }
});

test("新建专用提示词：直接落成当前 Agent 预设的条目", () => {
  const t = tempLibrary([]);
  try {
    const result = t.store.save({
      id: "only-chat",
      name: "只给聊天",
      mode: "append",
      text: "正文",
      agentPreset: "chat",
    });
    assert.equal(result.ok, true);
    assert.equal(result.created, true);
    assert.equal(result.id, "only-chat");
    const raw = JSON.parse(readFileSync(t.catalogPath, "utf8"));
    assert.equal(raw.prompts[0].agentPreset, "chat");
  } finally {
    t.cleanup();
  }
});

test("预设变体：把旧提示词引用换成专用副本，锚点一起搬", () => {
  const preset = capturePreset({
    name: "P",
    prompts: ["shared", "other"],
    anchors: { shared: "tool:bash", other: "__end__" },
  });
  const next = replacePromptInVariant(preset, "chat", "shared", "shared--chat");
  assert.deepEqual(variantOf(next, "chat").prompts, ["shared--chat", "other"]);
  assert.equal(variantOf(next, "chat").anchors["shared--chat"], "tool:bash");
  assert.equal(variantOf(next, "chat").anchors.shared, undefined);
  assert.deepEqual(variantOf(next, "standard").prompts, ["shared", "other"], "其他 Agent 预设不受影响");
  assert.deepEqual(next.prompts, ["shared", "other"], "通用层不受影响");
});

test("预设包导出/导入：提示词的 agentPreset 不丢", () => {
  const preset = capturePreset({ name: "P", prompts: [] });
  const markdown = serializePresetBundle({
    preset,
    prompts: [
      {
        id: "chat-only",
        name: "聊天专用",
        description: "",
        mode: "append",
        text: "正文",
        after: "__end__",
        agentPreset: "chat",
      },
    ],
  });
  const parsed = parsePresetBundle(markdown);
  assert.equal(parsed.preset.prompts[0].agentPreset, "chat");
});

test("跨作用域复制：副本沿用原条目的插入位置", () => {
  const t = tempLibrary([
    { id: "shared", name: "共享", mode: "append", file: "shared.md", text: "原正文", after: "tool:bash" },
  ]);
  try {
    const result = t.store.save({
      id: "shared",
      name: "共享",
      mode: "append",
      text: "专用正文",
      agentPreset: "chat",
    });
    assert.equal(result.ok, true);
    const raw = JSON.parse(readFileSync(t.catalogPath, "utf8"));
    const copy = raw.prompts.find((p) => p.id === result.id);
    assert.equal(copy.after, "tool:bash", "副本不能掉到 __end__");
  } finally {
    t.cleanup();
  }
});

test("批量创建（saveMany）：一次写盘；中途出错不留下半截文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-many-"));
  const promptsDir = join(dir, "a", "b", "prompts");
  const catalog = join(promptsDir, "catalog.json");
  try {
    const store = createPromptStore({ catalogPath: catalog, baseDir: promptsDir });
    const ok = store.saveMany([
      { id: "a", name: "A", mode: "append", text: "AAA", after: "__start__" },
      { id: "b", name: "B", mode: "none", after: "__end__" },
    ]);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.ids, ["a", "b"]);
    const raw = JSON.parse(readFileSync(catalog, "utf8"));
    assert.deepEqual(raw.prompts.map((p) => p.id), ["a", "b"]);
    assert.equal(readFileSync(join(promptsDir, "a.md"), "utf8"), "AAA");
    assert.equal(existsSync(join(promptsDir, "b.md")), false, "none 模式不写正文文件");
    // 重复 id 整批拒绝，不写新文件也不破坏已有目录
    const bad = store.saveMany([
      { id: "c", name: "C", mode: "append", text: "CCC" },
      { id: "c", name: "C2", mode: "append", text: "CCC2" },
    ]);
    assert.equal(bad.ok, false);
    assert.equal(existsSync(join(promptsDir, "c.md")), false);
    assert.deepEqual(JSON.parse(readFileSync(catalog, "utf8")).prompts.map((p) => p.id), ["a", "b"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} 项通过${process.exitCode ? "（有失败）" : ""}`);

// Markdown 预设包（导入 / 导出）自测。
//
// 用法：node test/transfer.mjs
//
// 覆盖：
//   1. 导出 → 解析 round-trip（version 3：变体 + 锚点 + 通用/按预设改写正文都不丢）
//   2. 能读上游 0.4.0 的 version 1 包（没有变体）
//   3. 坏包一律拒绝：太大 / 不是本格式 / 未知版本 / 重复 id / 变体引用不存在的提示词
//   4. 路由：import-preview 不落盘；import-commit 落盘且**不自动启用**
//   5. 冲突：同 id 正文不同 → 另存 `<id>-imported`，原条目不动；
//      改写正文不同 → 默认不覆盖，要求 overwriteSections 才覆盖
//   6. 路由：导出只带「被勾选过」的改写正文；按 Agent 预设独立的改写随包带出；
//      缺提示词明确报错；未知预设 404
//
// 全程用内存假库，不碰真实用户数据。

import assert from "node:assert/strict";

const PLUGIN = process.env.PM_PLUGIN_DIR
  ? new URL(`file://${process.env.PM_PLUGIN_DIR.replace(/\/?$/, "/")}`)
  : new URL("../", import.meta.url);

const transfer = await import(new URL("scripts/lib/preset-transfer.mjs", PLUGIN));
const presets = await import(new URL("scripts/lib/presets.mjs", PLUGIN));
const selectionLib = await import(new URL("scripts/lib/prompt-selection.mjs", PLUGIN));
const overridesLib = await import(new URL("scripts/lib/section-overrides.mjs", PLUGIN));
const { handlePresets } = await import(new URL("scripts/lib/routes/presets.mjs", PLUGIN));

let passed = 0;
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

const jsonOf = (body, status) => ({ status: status ?? 200, body });
const PRESETS_PATH = "/api/system-prompt-manager/presets";

function makeStore(initial) {
  const state = {
    global: { enabled: true, presetId: null },
    assignments: {},
    sectionOverrides: {},
    sectionOverridesByAgentPreset: {},
    sessionSectionOverrides: {},
    presets: {},
    hasLoaded: true,
    ...initial,
  };
  return {
    read: () => JSON.parse(JSON.stringify(state)),
    write(patch) {
      if (patch.presets) state.presets = JSON.parse(JSON.stringify(patch.presets));
      if (patch.global) state.global = { ...state.global, ...patch.global };
      if (patch.assignments) state.assignments = { ...patch.assignments };
      // 跟真实 writeState 一样走一遍 normalizeOverrides：缺 action 的记录会被丢，
      // 这样「解析漏 action → 导入后改写正文全没了」的回归才拦得住。
      if (patch.sectionOverrides) {
        state.sectionOverrides = overridesLib.normalizeOverrides(patch.sectionOverrides);
      }
      if (patch.sectionOverridesByAgentPreset) {
        state.sectionOverridesByAgentPreset = overridesLib.normalizeOverrideTables(
          patch.sectionOverridesByAgentPreset,
        );
      }
    },
    state,
  };
}

/** 内存版提示词库：raw / resolve / has / reload / save 都在这份 Map 上。 */
function makeLibrary(entries = []) {
  const map = new Map(entries.map((e) => [e.id, { mode: "append", description: "", ...e }]));
  return {
    map,
    raw: () => [...map.values()].map(({ id, name, mode, description, after }) => ({ id, name, mode, description, after })),
    resolve: (id) => map.get(id),
    has: (id) => map.has(id),
    reload: () => {},
    save(input) {
      map.set(input.id, {
        id: input.id,
        name: input.name || input.id,
        description: input.description || "",
        mode: input.mode === "none" ? "none" : "append",
        text: input.text ?? "",
        after: input.after,
      });
      return { ok: true, id: input.id };
    },
    remove(id) {
      map.delete(id);
      return { ok: true, id };
    },
    saveMany(inputs) {
      const ids = [];
      for (const input of inputs) {
        const result = this.save(input);
        if (!result?.ok) {
          for (const id of ids) this.remove(id);
          return { ok: false, error: result?.error || "saveMany 失败" };
        }
        ids.push(result.id);
      }
      return { ok: true, ids };
    },
  };
}

function depsOf(store, library) {
  return {
    ctx: {},
    PRESETS_PATH,
    readState: store.read,
    writeState: store.write,
    syncInjector: () => {},
    libraryOf: () => library,
    storeOf: () => library,
    diag: {},
    jsonOf,
    presetId: presets.presetId,
    presetSignature: presets.presetSignature,
    presetLabel: presets.presetLabel,
    summarizePreset: presets.summarizePreset,
    presetForSession: presets.presetForSession,
    capturePreset: presets.capturePreset,
    selectionFromSectionsInput: () => ({ listed: [], excluded: [], sections: {}, known: [] }),
    normalizeSelection: selectionLib.normalizeSelection,
    isEmptySelection: selectionLib.isEmptySelection,
    variantOf: presets.variantOf,
    hasVariant: presets.hasVariant,
    setVariant: presets.setVariant,
    removeVariant: presets.removeVariant,
    isPresetEmpty: presets.isPresetEmpty,
    fullPresetSignature: presets.fullPresetSignature,
    listAgentPresets: async () => [],
    agentPresetName: (id) => id,
    getNotices: () => [],
    serializePresetBundle: transfer.serializePresetBundle,
    parsePresetBundle: transfer.parsePresetBundle,
    dshVersion: () => "0.3.0-rc.4",
  };
}

async function post(deps, payload) {
  return handlePresets(
    new Request(new URL(`http://x${PRESETS_PATH}`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    new URL(`http://x${PRESETS_PATH}`),
    deps,
  );
}

// ── 1. 纯模块：round-trip ─────────────────────────────────────────────────
await testAsync("导出 → 解析：变体、锚点、改写正文、提示词正文全部保留", () => {
  const preset = presets.setVariant(
    presets.capturePreset({
      name: "写代码",
      note: "给后端用",
      prompts: ["a"],
      selection: { listed: ["tool:bash"], excluded: ["harness:identity"], sections: {}, known: [] },
      anchors: { a: "harness:identity" },
    }),
    "standard",
    {
      prompts: ["b"],
      selection: { listed: [], excluded: [], sections: {}, known: [] },
      anchors: { b: "__start__" },
    },
  );
  const prompts = [
    { id: "a", name: "A", text: "AAA", after: "__end__" },
    { id: "b", name: "B", text: "BBB", after: "tool:read" },
  ];
  const overrides = {
    "tool:bash": { text: "改过的 bash", original: "原 bash", originalHash: "h1", savedAt: "2026-12-20T00:00:00Z" },
    "tool:read": { text: "没被勾选", original: "x", originalHash: "h2", savedAt: "" },
  };
  const md = transfer.serializePresetBundle({ preset, prompts, sectionOverrides: overrides, dshVersion: "0.3.0-rc.4" });
  const parsed = transfer.parsePresetBundle(md);

  assert.equal(parsed.version, 3);
  assert.equal(parsed.dshVersion, "0.3.0-rc.4");
  assert.equal(parsed.preset.name, "写代码");
  assert.equal(parsed.preset.note, "给后端用");
  assert.deepEqual(parsed.preset.prompts.map((p) => p.id).sort(), ["a", "b"]);
  assert.equal(parsed.preset.prompts.find((p) => p.id === "b").text, "BBB");
  assert.equal(parsed.preset.prompts.find((p) => p.id === "b").after, "tool:read");
  assert.deepEqual(parsed.preset.selection.listed, ["tool:bash"]);
  assert.deepEqual(parsed.preset.selection.excluded, ["harness:identity"]);
  assert.deepEqual(parsed.preset.anchors, { a: "harness:identity" });
  assert.deepEqual(parsed.preset.genericPrompts, ["a"]);
  assert.deepEqual(parsed.preset.byAgentPreset.standard.prompts, ["b"]);
  assert.deepEqual(parsed.preset.byAgentPreset.standard.anchors, { b: "__start__" });
  assert.equal(parsed.preset.sectionOverrides["tool:bash"].text, "改过的 bash");
  assert.equal(parsed.preset.sectionOverrides["tool:bash"].action, "replace");
});

await testAsync("导出 → 解析：按 Agent 预设独立的改写正文（含空表）也保留", () => {
  const preset = presets.setVariant(
    presets.capturePreset({ name: "多预设", prompts: ["a"] }),
    "chat",
    {
      prompts: [],
      selection: { listed: ["deployment:persona-prefix"], excluded: [], sections: {}, known: [] },
    },
  );
  const md = transfer.serializePresetBundle({
    preset,
    prompts: [{ id: "a", name: "A", text: "AAA", after: "__start__" }],
    sectionOverrides: { "tool:bash": { text: "通用改写", original: "o", originalHash: "h", savedAt: "" } },
    sectionOverridesByAgentPreset: {
      chat: {
        "deployment:persona-prefix": {
          action: "replace",
          text: "聊天专属人设",
          original: "原生人设",
          originalHash: "h2",
          savedAt: "",
        },
      },
      minimal: {},
    },
  });
  const parsed = transfer.parsePresetBundle(md);
  assert.equal(parsed.version, 3);
  assert.equal(parsed.preset.sectionOverridesByAgentPreset.chat["deployment:persona-prefix"].text, "聊天专属人设");
  assert.equal(parsed.preset.sectionOverridesByAgentPreset.chat["deployment:persona-prefix"].action, "replace");
  assert.deepEqual(parsed.preset.sectionOverridesByAgentPreset.minimal, {});
});

await testAsync("解析：上游 0.4.0 的 version 1 包能读，且变体为空", () => {
  const upstream = {
    format: "dsh-prompt-preset",
    version: 1,
    dshVersion: null,
    preset: {
      name: "上游预设",
      note: "",
      selection: { listed: ["tool:bash"], excluded: [], sections: {}, known: [] },
      prompts: [{ id: "a", name: "A", description: "", category: "other", mode: "append", order: 100, text: "AAA" }],
      sectionOverrides: { "tool:bash": { action: "replace", text: "T", original: "O", originalHash: "h", savedAt: "" } },
    },
  };
  const md = `# x\n\n\`\`\`json dsh-prompt-preset\n${JSON.stringify(upstream, null, 2)}\n\`\`\`\n`;
  const parsed = transfer.parsePresetBundle(md);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.preset.prompts.length, 1);
  assert.deepEqual(parsed.preset.byAgentPreset, {});
  assert.equal(parsed.preset.prompts[0].after, "__end__");
});

// ── 2. 纯模块：坏包拒绝 ───────────────────────────────────────────────────
function mdOf(payload) {
  return `\`\`\`json dsh-prompt-preset\n${JSON.stringify(payload)}\n\`\`\``;
}
const goodPreset = {
  name: "P",
  note: "",
  selection: { listed: [], excluded: [], sections: {}, known: [] },
  prompts: [{ id: "a", name: "A", mode: "append", text: "AAA" }],
  sectionOverrides: {},
};

await testAsync("坏包：超过 1 MB 拒绝", () => {
  const huge = "x".repeat(transfer.MAX_BYTES + 10);
  assert.throws(() => transfer.parsePresetBundle(huge), /太大/);
});

await testAsync("坏包：不是预设文件 / 版本不认识", () => {
  assert.throws(() => transfer.parsePresetBundle("# 随便一段 Markdown"), /不是 dsh 提示词预设文件/);
  assert.throws(
    () => transfer.parsePresetBundle(mdOf({ format: "dsh-prompt-preset", version: 99, preset: goodPreset })),
    /不支持的预设格式版本/,
  );
  assert.throws(
    () => transfer.parsePresetBundle(mdOf({ format: "other", version: 1, preset: goodPreset })),
    /不支持的预设格式/,
  );
});

await testAsync("坏包：提示词 id 重复 / 变体引用包里没有的提示词", () => {
  const dup = { ...goodPreset, prompts: [goodPreset.prompts[0], goodPreset.prompts[0]] };
  assert.throws(() => transfer.parsePresetBundle(mdOf({ format: "dsh-prompt-preset", version: 2, preset: dup })), /id 重复/);
  const badVariant = { ...goodPreset, byAgentPreset: { standard: { prompts: ["zzz"] } } };
  assert.throws(
    () => transfer.parsePresetBundle(mdOf({ format: "dsh-prompt-preset", version: 2, preset: badVariant })),
    /引用了包里没有的提示词/,
  );
});

// ── 3. 路由：预览不落盘 ───────────────────────────────────────────────────
const LIB = [
  { id: "a", name: "A", text: "AAA" },
  { id: "b", name: "B", text: "BBB" },
];
function bundleMarkdown() {
  const preset = presets.setVariant(
    presets.capturePreset({
      name: "导入的预设",
      prompts: ["a"],
      selection: { listed: ["tool:bash"], excluded: [], sections: {}, known: [] },
      anchors: { a: "tool:read" },
    }),
    "standard",
    { prompts: ["b"], selection: { listed: [], excluded: [], sections: {}, known: [] }, anchors: { b: "__start__" } },
  );
  return transfer.serializePresetBundle({
    preset,
    prompts: [
      { id: "a", name: "A", text: "AAA", after: "__end__" },
      { id: "b", name: "B", text: "BBB", after: "__end__" },
    ],
    sectionOverrides: { "tool:bash": { text: "导入的改写", original: "原生", originalHash: "h", savedAt: "" } },
    sectionOverridesByAgentPreset: {
      chat: {
        "deployment:persona-prefix": {
          action: "replace",
          text: "导入的聊天人设",
          original: "原生人设",
          originalHash: "h3",
          savedAt: "",
        },
      },
    },
  });
}

await testAsync("路由：import-preview 只返回预览，不写任何状态", async () => {
  const store = makeStore({ presets: { p1: presets.capturePreset({ name: "现有" }) } });
  const library = makeLibrary(LIB);
  const deps = depsOf(store, library);
  const before = JSON.stringify(store.state);
  const res = await post(deps, { action: "import-preview", markdown: bundleMarkdown() });
  assert.equal(res.status, 200);
  assert.equal(res.body.preview.name, "导入的预设");
  assert.equal(res.body.preview.prompts, 2);
  assert.equal(res.body.preview.rewrites, 2);
  assert.equal(res.body.preview.variants, 1);
  assert.equal(res.body.preview.conflicts.name, false);
  assert.equal(JSON.stringify(store.state), before, "预览不能改状态");
});

await testAsync("路由：import-commit 写入库 + 预设（含变体与锚点），且不自动启用", async () => {
  const store = makeStore({ presets: { p1: presets.capturePreset({ name: "现有" }) } });
  const library = makeLibrary(LIB);
  const deps = depsOf(store, library);
  const res = await post(deps, { action: "import-commit", markdown: bundleMarkdown() });
  assert.equal(res.status, 200);
  const id = res.body.id;
  assert.ok(store.state.presets[id], "预设必须写进状态");
  assert.equal(store.state.presets[id].name, "导入的预设");
  assert.deepEqual(store.state.presets[id].prompts, ["a"]);
  assert.deepEqual(store.state.presets[id].anchors, { a: "tool:read" });
  assert.deepEqual(store.state.presets[id].byAgentPreset.standard.prompts, ["b"]);
  assert.deepEqual(store.state.presets[id].byAgentPreset.standard.anchors, { b: "__start__" });
  assert.equal(store.state.sectionOverrides["tool:bash"].text, "导入的改写");
  assert.equal(
    store.state.sectionOverridesByAgentPreset.chat["deployment:persona-prefix"].text,
    "导入的聊天人设",
    "按 Agent 预设独立的改写正文也要写进独立表（不能丢 action）",
  );
  assert.equal(store.state.global.presetId, null, "导入不能自动启用");
});

// ── 4. 路由：冲突处理 ─────────────────────────────────────────────────────
await testAsync("冲突：同 id 正文不同 → 另存 <id>-imported，原条目不动", async () => {
  const store = makeStore({});
  const library = makeLibrary([{ id: "a", name: "旧 A", text: "原来的正文" }]);
  const deps = depsOf(store, library);
  const preview = await post(deps, { action: "import-preview", markdown: bundleMarkdown() });
  assert.equal(preview.body.preview.conflicts.prompts.length, 1);
  assert.equal(preview.body.preview.conflicts.prompts[0].id, "a");

  const res = await post(deps, { action: "import-commit", markdown: bundleMarkdown() });
  assert.equal(res.status, 200);
  assert.deepEqual(library.map.get("a").text, "原来的正文", "原条目不能被覆盖");
  assert.ok(library.map.has("a-imported"), "冲突条目要另存一份");
  assert.deepEqual(store.state.presets[res.body.id].prompts, ["a-imported"]);
});

await testAsync("冲突：改写正文不同 → 默认不覆盖，overwriteSections 才覆盖", async () => {
  const lib = makeLibrary(LIB);
  const store1 = makeStore({
    sectionOverrides: {
      "tool:bash": { action: "replace", text: "本地已经改过", original: "o", originalHash: "h", savedAt: "" },
    },
  });
  const r1 = await post(depsOf(store1, lib), { action: "import-commit", markdown: bundleMarkdown() });
  assert.equal(r1.status, 200);
  assert.equal(store1.state.sectionOverrides["tool:bash"].text, "本地已经改过", "默认保留本地正文");

  const store2 = makeStore({
    sectionOverrides: {
      "tool:bash": { action: "replace", text: "本地已经改过", original: "o", originalHash: "h", savedAt: "" },
    },
  });
  const r2 = await post(depsOf(store2, makeLibrary(LIB)), {
    action: "import-commit",
    markdown: bundleMarkdown(),
    overwriteSections: true,
  });
  assert.equal(r2.status, 200);
  assert.equal(store2.state.sectionOverrides["tool:bash"].text, "导入的改写");
});

await testAsync("冲突：按 Agent 预设独立的改写正文，默认保留本地、overwriteSections 才覆盖", async () => {
  const md = bundleMarkdown();
  const existingScoped = {
    chat: {
      "deployment:persona-prefix": {
        action: "replace",
        text: "本地聊天人设",
        original: "原生人设",
        originalHash: "h3",
        savedAt: "",
      },
    },
  };
  const store1 = makeStore({ sectionOverridesByAgentPreset: existingScoped });
  const preview = await post(depsOf(store1, makeLibrary(LIB)), {
    action: "import-preview",
    markdown: md,
  });
  assert.ok(
    preview.body.preview.conflicts.sections.some(
      (x) => x.agentPreset === "chat" && x.name === "deployment:persona-prefix",
    ),
    "预览要报出按 Agent 预设的改写冲突",
  );
  const r1 = await post(depsOf(store1, makeLibrary(LIB)), {
    action: "import-commit",
    markdown: md,
  });
  assert.equal(r1.status, 200);
  assert.equal(
    store1.state.sectionOverridesByAgentPreset.chat["deployment:persona-prefix"].text,
    "本地聊天人设",
  );

  const store2 = makeStore({ sectionOverridesByAgentPreset: existingScoped });
  const r2 = await post(depsOf(store2, makeLibrary(LIB)), {
    action: "import-commit",
    markdown: md,
    overwriteSections: true,
  });
  assert.equal(r2.status, 200);
  assert.equal(
    store2.state.sectionOverridesByAgentPreset.chat["deployment:persona-prefix"].text,
    "导入的聊天人设",
  );
});

// ── 5. 路由：导出 ─────────────────────────────────────────────────────────
await testAsync("导出：带出被勾选过的改写正文，未被任何一层勾选的不带", async () => {
  const preset = presets.capturePreset({
    name: "要导出的",
    prompts: ["a"],
    selection: { listed: ["tool:bash"], excluded: [], sections: {}, known: [] },
  });
  const store = makeStore({
    presets: { p1: preset },
    sectionOverrides: {
      "tool:bash": { action: "replace", text: "带出去", original: "o", originalHash: "h", savedAt: "" },
      "tool:read": { action: "replace", text: "不该带", original: "o", originalHash: "h", savedAt: "" },
    },
  });
  const deps = depsOf(store, makeLibrary(LIB));
  const url = new URL(`http://x${PRESETS_PATH}?export=1&id=p1`);
  const res = await handlePresets(new Request(url), url, deps);
  assert.equal(res.status, 200);
  const md = await res.text();
  assert.match(md, /```json dsh-prompt-preset/);
  const parsed = transfer.parsePresetBundle(md);
  assert.deepEqual(Object.keys(parsed.preset.sectionOverrides), ["tool:bash"]);
  assert.equal(parsed.preset.prompts[0].id, "a");
});

await testAsync("导出：按 Agent 预设独立的改写正文随包带出（与通用一致的不用重复带）", async () => {
  let preset = presets.capturePreset({
    name: "多预设导出",
    prompts: ["a"],
    selection: { listed: ["tool:bash"], excluded: [], sections: {}, known: [] },
  });
  preset = presets.setVariant(preset, "chat", {
    prompts: [],
    selection: {
      listed: ["tool:bash", "deployment:persona-prefix"],
      excluded: [],
      sections: {},
      known: [],
    },
  });
  const sharedBash = {
    action: "replace",
    text: "通用 bash",
    original: "o",
    originalHash: "h",
    savedAt: "",
  };
  const store = makeStore({
    presets: { p1: preset },
    sectionOverrides: { "tool:bash": sharedBash },
    sectionOverridesByAgentPreset: {
      chat: {
        "tool:bash": { ...sharedBash, text: "chat 专用 bash" },
        "deployment:persona-prefix": {
          action: "replace",
          text: "chat 人设",
          original: "原生人设",
          originalHash: "h2",
          savedAt: "",
        },
        "tool:read": { action: "replace", text: "未勾选不该带", original: "o", originalHash: "h", savedAt: "" },
      },
      minimal: { "tool:bash": { ...sharedBash } },
    },
  });
  const deps = depsOf(store, makeLibrary(LIB));
  const url = new URL(`http://x${PRESETS_PATH}?export=1&id=p1`);
  const res = await handlePresets(new Request(url), url, deps);
  assert.equal(res.status, 200);
  const parsed = transfer.parsePresetBundle(await res.text());
  assert.deepEqual(Object.keys(parsed.preset.sectionOverridesByAgentPreset), ["chat"]);
  assert.deepEqual(
    Object.keys(parsed.preset.sectionOverridesByAgentPreset.chat).sort(),
    ["deployment:persona-prefix", "tool:bash"],
  );
  assert.equal(parsed.preset.sectionOverridesByAgentPreset.chat["tool:bash"].text, "chat 专用 bash");
  assert.equal(
    parsed.preset.sectionOverridesByAgentPreset.chat["deployment:persona-prefix"].text,
    "chat 人设",
  );
});

await testAsync("导出：提示词库里缺条目时明确报错，不产出导不回去的坏包", async () => {
  const preset = presets.capturePreset({ name: "缺提示词", prompts: ["ghost"] });
  const store = makeStore({ presets: { p1: preset } });
  const deps = depsOf(store, makeLibrary(LIB));
  const url = new URL(`http://x${PRESETS_PATH}?export=1&id=p1`);
  const res = await handlePresets(new Request(url), url, deps);
  assert.equal(res.status, 400);
  assert.match(res.body.error, /ghost/);
});

await testAsync("导出：未知预设 404", async () => {
  const deps = depsOf(makeStore({}), makeLibrary(LIB));
  const url = new URL(`http://x${PRESETS_PATH}?export=1&id=nope`);
  const res = await handlePresets(new Request(url), url, deps);
  assert.equal(res.status, 404);
  assert.match(res.body.error, /没有这条预设/);
});

// ── 6. 路由：坏包走 400 而不是 500 ────────────────────────────────────────
await testAsync("路由：坏包返回 400 和可读原因", async () => {
  const deps = depsOf(makeStore({}), makeLibrary(LIB));
  const res = await post(deps, { action: "import-preview", markdown: "随便一段话" });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /不是 dsh 提示词预设文件/);
});

await testAsync("解析：容忍 BOM / CRLF / 围栏尾随空格，并跳过前面的其它代码块", () => {
  const payload = {
    format: "dsh-prompt-preset",
    version: 3,
    dshVersion: null,
    preset: {
      name: "P",
      note: "",
      selection: { listed: [], excluded: [], sections: {}, known: [] },
      prompts: [{ id: "a", name: "A", mode: "append", text: "T" }],
      sectionOverrides: {},
    },
  };
  const json = JSON.stringify(payload, null, 2).replace(/\n/g, "\r\n");
  const md =
    "\uFEFF# 说明\r\n\r\n```js\r\nconsole.log(1)\r\n```\r\n\r\n" +
    "```json dsh-prompt-preset   \r\n" +
    json +
    "\r\n```   \r\n";
  const parsed = transfer.parsePresetBundle(md);
  assert.equal(parsed.version, 3);
  assert.equal(parsed.preset.name, "P");
  assert.equal(parsed.preset.prompts[0].text, "T");
});

await testAsync("解析：非法 id / 重复 id / 危险键都明确拒绝", () => {
  const badId = { ...goodPreset, prompts: [{ id: "bad/id", name: "X", mode: "append", text: "T" }] };
  assert.throws(
    () => transfer.parsePresetBundle(mdOf({ format: "dsh-prompt-preset", version: 3, preset: badId })),
    /id 不合法/,
  );
  const trimDup = {
    ...goodPreset,
    prompts: [
      { id: "a", name: "A", mode: "append", text: "1" },
      { id: " a ", name: "A2", mode: "append", text: "2" },
    ],
  };
  assert.throws(
    () => transfer.parsePresetBundle(mdOf({ format: "dsh-prompt-preset", version: 3, preset: trimDup })),
    /id 重复/,
  );
  const protoScoped = JSON.parse(
    '{"name":"P","selection":{"listed":[],"excluded":[],"sections":{},"known":[]},"prompts":[],"sectionOverridesByAgentPreset":{"__proto__":{}}}',
  );
  assert.throws(
    () =>
      transfer.parsePresetBundle(
        mdOf({ format: "dsh-prompt-preset", version: 3, preset: protoScoped }),
      ),
    /不合法/,
  );
  const protoSection = JSON.parse(
    '{"name":"P","selection":{"listed":[],"excluded":[],"sections":{},"known":[]},"prompts":[],"sectionOverrides":{"__proto__":{"text":"x"}}}',
  );
  assert.throws(
    () =>
      transfer.parsePresetBundle(
        mdOf({ format: "dsh-prompt-preset", version: 3, preset: protoSection }),
      ),
    /不合法/,
  );
});

await testAsync("解析：旧的 disable 改写转成 excluded，不留成 replace 正文", () => {
  const preset = {
    name: "旧 disable",
    note: "",
    selection: {
      listed: ["tool:bash", "tool:read"],
      excluded: [],
      sections: {},
      known: [],
    },
    prompts: [],
    sectionOverrides: {
      "tool:bash": { action: "disable", text: "旧正文" },
      "tool:read": { action: "replace", text: "新正文" },
    },
    sectionOverridesByAgentPreset: {
      chat: { "tool:bash": { action: "disable", text: "聊天里关掉" } },
    },
  };
  const parsed = transfer.parsePresetBundle(
    mdOf({ format: "dsh-prompt-preset", version: 3, preset }),
  );
  assert.deepEqual(parsed.preset.selection.excluded, ["tool:bash"]);
  assert.deepEqual(parsed.preset.selection.listed, ["tool:read"]);
  assert.deepEqual(Object.keys(parsed.preset.sectionOverrides), ["tool:read"]);
  assert.equal(parsed.preset.sectionOverrides["tool:read"].text, "新正文");
  assert.deepEqual(parsed.preset.sectionOverridesByAgentPreset.chat, {});
  assert.equal(parsed.preset.byAgentPreset.chat.selection.excluded.includes("tool:bash"), true);
  assert.equal(parsed.preset.byAgentPreset.chat.selection.listed.includes("tool:bash"), false);
});

await testAsync("导入：冲突改名避开包内后续 id，两个提示词都保落盘", async () => {
  const store = makeStore({});
  const library = makeLibrary([{ id: "a", name: "旧 A", text: "旧正文" }]);
  const deps = depsOf(store, library);
  const preset = presets.capturePreset({ name: "冲突不撞名", prompts: ["a", "a-imported"] });
  const md = transfer.serializePresetBundle({
    preset,
    prompts: [
      { id: "a", name: "新 A", text: "新正文 A" },
      { id: "a-imported", name: "包里的副本", text: "新正文 B" },
    ],
  });
  const res = await post(deps, { action: "import-commit", markdown: md });
  assert.equal(res.status, 200);
  assert.equal(library.map.get("a").text, "旧正文", "原条目不能被覆盖");
  assert.equal(library.map.get("a-imported").text, "新正文 B");
  assert.equal(library.map.get("a-imported-2").text, "新正文 A");
  const ids = store.state.presets[res.body.id].prompts;
  assert.equal(new Set(ids).size, 2, "预设里的两个引用必须指向不同条目");
  assert.deepEqual(ids, ["a-imported-2", "a-imported"]);
});

await testAsync("导入：写入提示词中途失败会回滚已建条目，不留半截库", async () => {
  const store = makeStore({ presets: { keep: presets.capturePreset({ name: "现有" }) } });
  const base = makeLibrary([]);
  let failedOnce = false;
  const library = {
    ...base,
    // 专门走「没有 saveMany 时的逐条保存 + 回滚」路径
    saveMany: undefined,
    save(input) {
      if (input.id === "b" && !failedOnce) {
        failedOnce = true;
        return { ok: false, error: "模拟磁盘写入失败" };
      }
      return base.save(input);
    },
    remove(id) {
      base.map.delete(id);
      return { ok: true, id };
    },
  };
  const deps = depsOf(store, library);
  const res = await post(deps, {
    action: "import-commit",
    markdown: bundleMarkdown(),
  });
  assert.equal(res.status, 400);
  assert.equal(library.map.has("a"), false, "先写成功的条目要回滚");
  assert.equal(library.map.has("b"), false);
  assert.equal(Object.keys(store.state.presets).length, 1, "不能留下半截预设");
});

await testAsync("导入：同名预设自动改名，不出现两条同名组合", async () => {
  const store = makeStore({
    presets: { p1: presets.capturePreset({ name: "导入的预设" }) },
  });
  const deps = depsOf(store, makeLibrary(LIB));
  const res = await post(deps, { action: "import-commit", markdown: bundleMarkdown() });
  assert.equal(res.status, 200);
  assert.equal(res.body.name, "导入的预设（导入）");
  assert.equal(store.state.presets[res.body.id].name, "导入的预设（导入）");
  assert.equal(store.state.presets.p1.name, "导入的预设");
});

console.log(`\n${passed} 项通过`);

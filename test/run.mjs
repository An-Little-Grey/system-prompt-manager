// system-prompt-manager 自测（不依赖 DSH 运行时）
//
// 用法：node test/run.mjs
//
// 覆盖：
//   1. 预设变体模型（通用 + byAgentPreset）
//   2. /presets 路由：GET 返回变体与 agentPresets；POST 按 agentPreset 写
//      · 新建空预设必须能在列表里看到（v0.3.9「新建了看不见」的回归）
//   3. /sections 路由：按 agentPreset 读段落、按变体投影、disable 写到变体
//   4. /edit 路由：保存后的响应必须带正文（v0.3.9「保存后正文变空」的回归）
//
// 只测纯逻辑与路由函数，不启动 DSH、不读写真实用户数据。

import assert from "node:assert/strict";

// 默认导入仓库根目录（本文件在 <仓库根>/test/ 下）；也可用 PM_PLUGIN_DIR 指向别处的插件目录。
const PLUGIN = process.env.PM_PLUGIN_DIR
  ? new URL(`file://${process.env.PM_PLUGIN_DIR.replace(/\/?$/, "/")}`)
  : new URL("../", import.meta.url);

const presets = await import(new URL("scripts/lib/presets.mjs", PLUGIN));
const selectionLib = await import(new URL("scripts/lib/prompt-selection.mjs", PLUGIN));
const slots = await import(new URL("scripts/lib/section-slots.mjs", PLUGIN));
const overrideLib = await import(new URL("scripts/lib/section-overrides.mjs", PLUGIN));
const { handlePresets } = await import(new URL("scripts/lib/routes/presets.mjs", PLUGIN));
const { handleSections } = await import(new URL("scripts/lib/routes/sections.mjs", PLUGIN));
const { handleLibrary } = await import(new URL("scripts/lib/routes/library.mjs", PLUGIN));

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

// ── 1. 变体模型 ────────────────────────────────────────────────────────────
test("变体：没有独立配置时用通用", () => {
  const p = presets.capturePreset({
    name: "P",
    prompts: ["a"],
    selection: { listed: ["x"], excluded: [], sections: {}, known: [] },
  });
  const v = presets.variantOf(p, "standard");
  assert.deepEqual(v.prompts, ["a"]);
  assert.equal(v.own, false);
});

test("变体：独立配置覆盖通用", () => {
  const p0 = presets.capturePreset({ name: "P", prompts: ["a"] });
  const p1 = presets.setVariant(p0, "standard", {
    prompts: ["b"],
    selection: { listed: [], excluded: ["tool:bash"], sections: {}, known: [] },
  });
  assert.deepEqual(presets.variantOf(p1, "standard").prompts, ["b"]);
  assert.deepEqual(presets.variantOf(p1, "chat").prompts, ["a"]);
  assert.equal(presets.variantOf(p1, "standard").own, true);
  assert.equal(presets.hasVariant(p1, "standard"), true);
  assert.equal(presets.hasVariant(p1, "chat"), false);
});

test("变体：通用写回顶层，不污染其它变体", () => {
  const p = presets.setVariant(presets.capturePreset({ name: "P", prompts: ["a"] }), "standard", {
    prompts: ["b"],
  });
  const q = presets.setVariant(p, null, { prompts: ["c"] });
  assert.deepEqual(q.prompts, ["c"]);
  assert.deepEqual(presets.variantOf(q, "standard").prompts, ["b"]);
});

test("变体：isEmpty 要算上所有变体（新建空预设不算空）", () => {
  const empty = presets.capturePreset({ name: "空" });
  assert.equal(presets.isPresetEmpty(empty), true);
  const onlyVariant = presets.setVariant(empty, "chat", { prompts: ["a"] });
  assert.equal(presets.isPresetEmpty(onlyVariant), false);
});

test("会话分配：session- 前缀/大小写不同也能匹配；坏分配不回落全局", () => {
  const table = { P: presets.capturePreset({ name: "P", prompts: ["a"] }) };
  const hit = presets.presetForSession({
    sessionId: "session-ABC",
    assignments: { abc: "P" },
    global: { enabled: true, presetId: "P" },
    presets: table,
  });
  assert.equal(hit.id, "P");
  assert.equal(hit.source, "session");
  const broken = presets.presetForSession({
    sessionId: "abc",
    assignments: { abc: "已删除" },
    global: { enabled: true, presetId: "P" },
    presets: table,
  });
  assert.equal(broken.source, "none", "显式指向坏预设不能悄悄改用全局");
  assert.equal(broken.id, null);
});

// ── 2. /presets 路由 ───────────────────────────────────────────────────────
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
  const api = {
    read: () => JSON.parse(JSON.stringify(state)),
    write(patch) {
      if (patch.presets) state.presets = JSON.parse(JSON.stringify(patch.presets));
      if (patch.global) state.global = { ...state.global, ...patch.global };
      if (patch.assignments) state.assignments = { ...patch.assignments };
      if (patch.sectionOverrides) state.sectionOverrides = JSON.parse(JSON.stringify(patch.sectionOverrides));
      if (patch.sectionOverridesByAgentPreset) {
        state.sectionOverridesByAgentPreset = JSON.parse(
          JSON.stringify(patch.sectionOverridesByAgentPreset),
        );
      }
    },
    state,
  };
  return api;
}
const jsonOf = (body, status) => ({ status: status ?? 200, body });
const roster = [
  { id: "standard", name: "Standard", isDefault: true },
  { id: "chat", name: "对话", isDefault: false },
];

function presetDeps(store) {
  return {
    ctx: {},
    PRESETS_PATH: "/api/prompt-easymanager/presets",
    readState: store.read,
    writeState: store.write,
    syncInjector: () => {},
    libraryOf: () => ({ has: (id) => id === "a" || id === "b" }),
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
    listAgentPresets: async () => roster,
    agentPresetName: (id) => (roster.find((r) => r.id === id) ?? {}).name ?? id,
    getNotices: () => [],
  };
}

await testAsync("预设路由：新建空预设能被列出来（不再当成原生过滤掉）", async () => {
  const store = makeStore({});
  const deps = presetDeps(store);
  const url = new URL("http://x/api/prompt-easymanager/presets");
  const saved = await handlePresets(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "save", name: "空预设", prompts: [], selection: {} }),
    }),
    url,
    deps,
  );
  assert.equal(saved.status, 200);
  const id = saved.body.id;
  const list = await handlePresets(new Request(url), url, deps);
  const row = list.body.presets.find((p) => p.id === id);
  assert.ok(row, "新建的预设必须在列表里");
  assert.equal(row.isNative, false, "用户新建的空预设不能标成原生");
  assert.equal(row.isEmpty, true);
});

await testAsync("预设路由：save/update 按 agentPreset 写变体，通用不受影响", async () => {
  const store = makeStore({});
  const deps = presetDeps(store);
  const url = new URL("http://x/api/prompt-easymanager/presets");
  const saved = await handlePresets(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "save",
        name: "P",
        agentPreset: "standard",
        prompts: ["a"],
        selection: { listed: [], excluded: [], sections: {}, known: [] },
      }),
    }),
    url,
    deps,
  );
  assert.equal(saved.status, 200);
  const id = saved.body.id;
  const p = store.state.presets[id];
  assert.deepEqual(p.prompts, [], "通用应为空");
  assert.deepEqual(p.byAgentPreset.standard.prompts, ["a"]);

  const updated = await handlePresets(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "update",
        id,
        agentPreset: "chat",
        prompts: ["b"],
      }),
    }),
    url,
    deps,
  );
  assert.equal(updated.status, 200);
  const q = store.state.presets[id];
  assert.deepEqual(q.byAgentPreset.chat.prompts, ["b"]);
  assert.deepEqual(q.byAgentPreset.standard.prompts, ["a"]);
  assert.deepEqual(q.prompts, []);
});

await testAsync("预设路由：delete-variant 回到通用兜底", async () => {
  const store = makeStore({});
  const deps = presetDeps(store);
  const url = new URL("http://x/api/prompt-easymanager/presets");
  const saved = await handlePresets(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "save",
        name: "P",
        agentPreset: "standard",
        prompts: ["a"],
      }),
    }),
    url,
    deps,
  );
  const id = saved.body.id;
  const del = await handlePresets(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete-variant", id, agentPreset: "standard" }),
    }),
    url,
    deps,
  );
  assert.equal(del.status, 200);
  assert.equal(store.state.presets[id].byAgentPreset.standard, undefined);
});

await testAsync("预设路由：GET 带 agentPresets 名单与每条预设的变体表", async () => {
  const store = makeStore({
    presets: {
      P: presets.setVariant(presets.capturePreset({ name: "P", prompts: ["a"] }), "chat", {
        prompts: ["b"],
      }),
    },
  });
  const deps = presetDeps(store);
  const url = new URL("http://x/api/prompt-easymanager/presets");
  const res = await handlePresets(new Request(url), url, deps);
  assert.equal(res.body.agentPresets.length, 2);
  const row = res.body.presets[0];
  assert.deepEqual(Object.keys(row.byAgentPreset), ["chat"]);
  assert.deepEqual(row.generic.prompts, ["a"]);
});

// ── 3. /sections 路由 ──────────────────────────────────────────────────────
const SECTIONS = {
  standard: [
    { name: "harness:identity", text: "ID" },
    { name: "tool:bash", text: "BASH" },
  ],
  chat: [{ name: "deployment:persona-prefix", text: "CHAT" }],
};

function sectionDeps(store, calls, sectionsByAgent = SECTIONS) {
  return {
    SECTIONS_PATH: "/api/prompt-easymanager/sections",
    injector: {
      async listSections() {
        return { outcome: "ok", sections: sectionsByAgent.standard.map((s, i) => ({ ...s, index: i })) };
      },
    },
    readState: store.read,
    presetForSession: presets.presetForSession,
    projectSelection: selectionLib.projectSelection,
    findEmptySlots: slots.findEmptySlots,
    SECTION_SLOTS: slots.SECTION_SLOTS,
    OVERRIDE_ACTIONS: ["replace"],
    presetSignature: presets.presetSignature,
    diag: {},
    jsonOf,
    writeState: store.write,
    editActivePresetSelection(args) {
      calls.push(args);
      return { ok: true, presetId: "P", via: "global", wroteTo: args.agentPreset || "generic" };
    },
    normalizeSelection: selectionLib.normalizeSelection,
    applySelectionEdit: selectionLib.applySelectionEdit,
    makeOverride: (x) => ({ action: "replace", ...x }),
    variantOf: presets.variantOf,
    async readSectionsForPreset(id) {
      const sections = sectionsByAgent[id];
      if (!sections) return null;
      return { outcome: "ok", source: "preset-scope", sections: sections.map((s, i) => ({ ...s, index: i })), agentPreset: id };
    },
    listAgentPresets: async () => roster,
    agentPresetOfSession: () => null,
    defaultAgentPreset: () => "standard",
    agentPresetName: (id) => (roster.find((r) => r.id === id) ?? {}).name ?? id,
    syncInjector: () => {},
  };
}

await testAsync("段落路由：按 agentPreset 读对应的段落集合", async () => {
  const store = makeStore({
    presets: {
      P: presets.capturePreset({ name: "P", prompts: [] }),
    },
    global: { enabled: true, presetId: "P" },
  });
  const deps = sectionDeps(store, []);
  const url = new URL("http://x/api/prompt-easymanager/sections?agentPreset=chat");
  const res = await handleSections(new Request(url), url, deps);
  assert.equal(res.body.outcome, "ok");
  assert.equal(res.body.agentPreset, "chat");
  assert.equal(res.body.agentPresetName, "对话");
  assert.deepEqual(res.body.availableNative, ["deployment:persona-prefix"]);
});

await testAsync("段落路由：未勾选的原生段进 excluded 组，不再当成「已改写」的 applied", async () => {
  const p = presets.setVariant(presets.capturePreset({ name: "P" }), "chat", {
    selection: { listed: [], excluded: ["deployment:persona-prefix"], sections: {}, known: [] },
  });
  const store = makeStore({ presets: { P: p }, global: { enabled: true, presetId: "P" } });
  const deps = sectionDeps(store, []);
  const url = new URL("http://x/api/prompt-easymanager/sections?agentPreset=chat");
  const res = await handleSections(new Request(url), url, deps);
  assert.equal(res.body.excludedSections.includes("deployment:persona-prefix"), true);
  assert.deepEqual(res.body.applied.map((r) => r.name), []);
  assert.deepEqual(res.body.excluded.map((r) => r.name), ["deployment:persona-prefix"]);
  const row = res.body.excluded[0];
  assert.equal(row.status, "excluded");
  assert.equal(row.action, null);
  assert.equal(row.text, "");
  assert.equal(res.body.counts.applied, 0);
  assert.equal(res.body.counts.excluded, 1);
  assert.equal(res.body.summary, "未勾选 1 段");
});

await testAsync("段落路由：已勾选的改写才是 applied（status apply / action replace）", async () => {
  const p = presets.setVariant(presets.capturePreset({ name: "P" }), "standard", {
    selection: { listed: ["tool:bash"], excluded: [], sections: {}, known: [] },
  });
  const store = makeStore({
    presets: { P: p },
    global: { enabled: true, presetId: "P" },
    sectionOverrides: {
      "tool:bash": { action: "replace", text: "BASH 改写", original: "BASH", originalHash: "h", savedAt: "" },
    },
  });
  const deps = sectionDeps(store, []);
  const url = new URL("http://x/api/prompt-easymanager/sections");
  const res = await handleSections(new Request(url), url, deps);
  assert.deepEqual(res.body.applied.map((r) => r.name), ["tool:bash"]);
  assert.equal(res.body.applied[0].status, "apply");
  assert.equal(res.body.applied[0].action, "replace");
  assert.deepEqual(res.body.excluded, []);
  assert.equal(res.body.summary, "改 1 段");
});

test("投影：原生段被取消勾选（excluded）→ dropped，哪怕改写库里也有它", () => {
  const projected = selectionLib.projectSelection({
    native: [{ name: "tool:bash", text: "BASH" }],
    selection: {
      listed: [],
      excluded: ["tool:bash"],
      sections: { "tool:bash": { text: "改写", original: "BASH" } },
      known: [],
    },
  });
  assert.equal(projected.plan[0].mode, "dropped");
  assert.equal(projected.plan[0].text, "");
  assert.equal(projected.counts.dropped, 1);
  assert.equal(projected.counts.pending, 0);
});

test("投影：勾了改写副本就优先于 excluded（两个勾选独立）", () => {
  const projected = selectionLib.projectSelection({
    native: [{ name: "tool:bash", text: "BASH" }],
    selection: {
      listed: ["tool:bash"],
      excluded: ["tool:bash"],
      sections: { "tool:bash": { text: "改写", original: "BASH" } },
      known: [],
    },
  });
  assert.equal(projected.plan[0].mode, "edited");
  assert.equal(projected.plan[0].text, "改写");
});

test("投影：有改写但没勾改写 tag（原生也没排除）→ pending，原生照旧", () => {
  const projected = selectionLib.projectSelection({
    native: [{ name: "tool:bash", text: "BASH" }],
    selection: {
      listed: [],
      excluded: [],
      sections: { "tool:bash": { text: "改写", original: "BASH" } },
      known: [],
    },
  });
  assert.equal(projected.plan[0].mode, "pending");
});

await testAsync("段落路由：disable 把 tag 写进该 Agent 预设的变体", async () => {
  const store = makeStore({ presets: { P: presets.capturePreset({ name: "P" }) }, global: { enabled: true, presetId: "P" } });
  const calls = [];
  const deps = sectionDeps(store, calls);
  const url = new URL("http://x/api/prompt-easymanager/sections");
  const res = await handleSections(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "tool:bash", action: "disable", agentPreset: "standard" }),
    }),
    url,
    deps,
  );
  assert.equal(res.body.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agentPreset, "standard");
});

const SECTIONS_BOTH = {
  standard: [
    { name: "harness:identity", text: "ID" },
    { name: "tool:bash", text: "BASH" },
  ],
  chat: [
    { name: "harness:identity", text: "ID" },
    { name: "tool:bash", text: "BASH" },
  ],
};

function sectionScopeStore() {
  const listed = { listed: ["tool:bash"], excluded: [], sections: {}, known: [] };
  let preset = presets.capturePreset({ name: "P", prompts: [], selection: listed });
  preset = presets.setVariant(preset, "standard", { selection: listed });
  preset = presets.setVariant(preset, "chat", { selection: listed });
  return makeStore({
    presets: { P: preset },
    global: { enabled: true, presetId: "P" },
    sectionOverrides: {
      "tool:bash": {
        action: "replace",
        text: "通用改写",
        original: "BASH",
        originalHash: "h",
        savedAt: "",
      },
    },
  });
}

await testAsync("段落路由：非通用面板的改写正文只写到该 Agent 预设", async () => {
  const store = sectionScopeStore();
  const deps = sectionDeps(store, [], SECTIONS_BOTH);
  const url = new URL("http://x/api/prompt-easymanager/sections");
  const res = await handleSections(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "tool:bash",
        action: "replace",
        text: "chat 专用改写",
        agentPreset: "chat",
        scopeAgentPreset: "chat",
      }),
    }),
    url,
    deps,
  );
  assert.equal(res.body.ok, true);
  assert.equal(res.body.scopeHasOwnOverrides, true);
  assert.equal(store.state.sectionOverrides["tool:bash"].text, "通用改写");
  assert.equal(
    store.state.sectionOverridesByAgentPreset.chat["tool:bash"].text,
    "chat 专用改写",
  );
  assert.equal(store.state.sectionOverridesByAgentPreset.standard, undefined);

  const chatUrl = new URL("http://x/api/prompt-easymanager/sections?agentPreset=chat&scopeAgentPreset=chat");
  const chat = await handleSections(new Request(chatUrl), chatUrl, deps);
  assert.deepEqual(chat.body.applied.map((r) => r.name), ["tool:bash"]);
  assert.equal(chat.body.applied[0].text, "chat 专用改写");
  assert.equal(chat.body.scopeHasOwnOverrides, true);

  const standardUrl = new URL(
    "http://x/api/prompt-easymanager/sections?agentPreset=standard&scopeAgentPreset=standard",
  );
  const standard = await handleSections(new Request(standardUrl), standardUrl, deps);
  assert.equal(standard.body.applied[0].text, "通用改写", "standard 不能被 chat 的改写影响");
  assert.equal(standard.body.scopeHasOwnOverrides, false);
});

await testAsync("段落路由：通用作用域写回通用表，不落进默认 Agent 预设", async () => {
  const store = sectionScopeStore();
  const deps = sectionDeps(store, [], SECTIONS_BOTH);
  const url = new URL("http://x/api/prompt-easymanager/sections");
  const res = await handleSections(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "tool:bash",
        action: "replace",
        text: "通用新改写",
        scopeAgentPreset: null,
      }),
    }),
    url,
    deps,
  );
  assert.equal(res.body.ok, true);
  assert.equal(store.state.sectionOverrides["tool:bash"].text, "通用新改写");
  assert.equal(store.state.sectionOverridesByAgentPreset.standard, undefined);
});

await testAsync("段落路由：在非通用预设还原只清掉自己的改写，通用仍保留", async () => {
  const store = sectionScopeStore();
  const deps = sectionDeps(store, [], SECTIONS_BOTH);
  const url = new URL("http://x/api/prompt-easymanager/sections");
  await handleSections(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "tool:bash",
        action: "replace",
        text: "chat 专用改写",
        agentPreset: "chat",
        scopeAgentPreset: "chat",
      }),
    }),
    url,
    deps,
  );
  const restore = await handleSections(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "tool:bash",
        action: "restore",
        agentPreset: "chat",
        scopeAgentPreset: "chat",
      }),
    }),
    url,
    deps,
  );
  assert.equal(restore.body.ok, true);
  assert.equal(restore.body.scopeHasOwnOverrides, false);
  assert.equal(store.state.sectionOverrides["tool:bash"].text, "通用改写");
  assert.equal(store.state.sectionOverridesByAgentPreset.chat["tool:bash"], undefined);
  const chatUrl = new URL("http://x/api/prompt-easymanager/sections?agentPreset=chat&scopeAgentPreset=chat");
  const chat = await handleSections(new Request(chatUrl), chatUrl, deps);
  assert.deepEqual(chat.body.applied.map((r) => r.name), [], "chat 已还原成原生");
});

test("段落作用域：没有独立表时沿用通用，独立空表不回退", () => {
  const globalTable = {
    "tool:bash": { action: "replace", text: "通用", original: "BASH", originalHash: "h", savedAt: "" },
  };
  const state = { sectionOverrides: globalTable, sectionOverridesByAgentPreset: {} };
  assert.equal(
    overrideLib.effectiveSectionOverrides(state, "chat")["tool:bash"].text,
    "通用",
    "没独立过的 Agent 预设先沿用通用",
  );
  state.sectionOverridesByAgentPreset.chat = {};
  assert.deepEqual(
    Object.keys(overrideLib.effectiveSectionOverrides(state, "chat")),
    [],
    "独立空表表示已经还原完，不能再回退到通用",
  );
});

test("段落作用域：写入前准备独立表时复制通用，且保留空表", () => {
  const state = {
    sectionOverrides: {
      "tool:bash": { action: "replace", text: "通用", original: "BASH", originalHash: "h", savedAt: "" },
    },
    sectionOverridesByAgentPreset: { chat: {} },
  };
  assert.equal(
    overrideLib.writableSectionOverrides(state, "chat")["tool:bash"],
    undefined,
    "已有独立空表时不能再把通用表复制回来",
  );
  const copied = overrideLib.writableSectionOverrides(
    { sectionOverrides: state.sectionOverrides, sectionOverridesByAgentPreset: {} },
    "chat",
  );
  assert.equal(copied["tool:bash"].text, "通用", "第一次独立时先复制通用表");
  const normalized = overrideLib.normalizeOverrideTables({
    chat: {},
    standard: { "tool:bash": { action: "replace", text: "x" } },
    bad: "not-a-table",
  });
  assert.deepEqual(normalized.chat, {});
  assert.equal(normalized.standard["tool:bash"].text, "x");
  assert.equal(normalized.bad, undefined);
});

// ── 4. /edit 路由：保存后必须带正文 ────────────────────────────────────────
await testAsync("提示词库：POST 保存后的响应带正文（不再是只有元数据）", async () => {
  const entries = [{ id: "a", name: "A", file: "a.md" }];
  const text = "正文 A";
  const library = {
    raw: () => entries,
    resolve: (id) => (id === "a" ? { id: "a", name: "A", text, mode: "append", category: "other", order: 100 } : undefined),
    reload: () => {},
    has: () => true,
  };
  const store = makeStore({});
  const deps = {
    EDIT_PATH: "/api/prompt-easymanager/edit",
    ctx: {},
    readState: store.read,
    libraryOf: () => library,
    storeOf: () => ({ save: () => ({ ok: true, id: "a", created: false }) }),
    libraryList: () => [{ id: "a", name: "A" }],
    libraryErrors: () => [],
    estimateTokens: (t) => t.length,
    CATEGORIES: [{ id: "other" }],
    CATALOG_PATH: "/tmp/catalog.json",
    PROMPTS_DIR: "/tmp",
    injectorOf: () => null,
    prunePresets: () => ({}),
    syncInjector: () => {},
    diag: {},
    jsonOf,
  };
  const url = new URL("http://x/api/prompt-easymanager/edit");
  const res = await handleLibrary(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "upsert", prompt: { id: "a", text } }),
    }),
    url,
    deps,
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.prompts[0].text, text, "保存后的响应必须带正文");
});

// ── 5. 个人提示词：顺序 = 数组顺序（拖动排序） ────────────────────────────
await testAsync("提示词库：顺序取 catalog 数组顺序，注入 order 排在原生段之后", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-order-"));
  const catalog = path.join(dir, "catalog.json");
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      version: 1,
      prompts: [
        { id: "a", name: "A", mode: "append", inline: "AAA" },
        { id: "b", name: "B", mode: "append", inline: "BBB" },
        { id: "c", name: "C", mode: "append", inline: "CCC" },
      ],
    }),
  );
  const libmod = await import(new URL("scripts/lib/prompt-library.mjs", PLUGIN));
  const lib = libmod.createPromptLibrary({ catalogPath: catalog, baseDir: dir });
  const listed = lib.list();
  assert.deepEqual(listed.map((p) => p.id), ["a", "b", "c"]);
  assert.deepEqual(listed.map((p) => p.position), [0, 1, 2]);
  assert.deepEqual(listed.map((p) => p.order), [20000, 20010, 20020]);
  assert.ok(lib.resolve("a").order < lib.resolve("b").order, "顺序要按位置递增");

  const store = libmod.createPromptStore({ catalogPath: catalog, baseDir: dir });
  const moved = store.reorder(["c", "a", "b"]);
  assert.equal(moved.ok, true);
  lib.reload();
  assert.deepEqual(lib.list().map((p) => p.id), ["c", "a", "b"]);
  assert.equal(lib.resolve("c").order, 20000);
  fs.rmSync(dir, { recursive: true, force: true });
});

await testAsync("提示词库路由：reorder 动作会被转发到 store", async () => {
  const calls = [];
  const deps = {
    EDIT_PATH: "/api/prompt-easymanager/edit",
    ctx: {},
    readState: () => ({ presets: {}, global: { enabled: false, presetId: null } }),
    libraryOf: () => ({ raw: () => [], resolve: () => undefined, reload: () => {}, has: () => true }),
    storeOf: () => ({
      reorder(ids) {
        calls.push(ids);
        return { ok: true, count: ids.length };
      },
    }),
    libraryList: () => [],
    libraryErrors: () => [],
    estimateTokens: () => 0,
    CATEGORIES: [],
    CATALOG_PATH: "/tmp/catalog.json",
    PROMPTS_DIR: "/tmp",
    injectorOf: () => null,
    prunePresets: () => ({}),
    syncInjector: () => {},
    diag: {},
    jsonOf,
  };
  const url = new URL("http://x/api/prompt-easymanager/edit");
  const res = await handleLibrary(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "reorder", ids: ["b", "a"] }),
    }),
    url,
    deps,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [["b", "a"]]);
});

await testAsync("新建提示词：默认插到目录最前且锚点为 __start__（编辑/导入不丢原位置）", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-newfront-"));
  const catalog = path.join(dir, "catalog.json");
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      version: 1,
      prompts: [
        { id: "a", name: "A", mode: "append", inline: "AAA", after: "tool:read" },
        { id: "b", name: "B", mode: "append", inline: "BBB", after: "__end__" },
      ],
    }),
  );
  const libmod = await import(new URL("scripts/lib/prompt-library.mjs", PLUGIN));
  const store = libmod.createPromptStore({ catalogPath: catalog, baseDir: dir });
  const created = store.save({ id: "new-one", name: "New", mode: "append", text: "NEW" });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  let raw = JSON.parse(fs.readFileSync(catalog, "utf8"));
  assert.deepEqual(raw.prompts.map((p) => p.id), ["new-one", "a", "b"]);
  assert.equal(raw.prompts[0].after, "__start__");

  // 编辑已有条目：顺序与锚点都不动
  assert.equal(store.save({ id: "a", name: "A", mode: "append", text: "AAA2" }).ok, true);
  raw = JSON.parse(fs.readFileSync(catalog, "utf8"));
  assert.deepEqual(raw.prompts.map((p) => p.id), ["new-one", "a", "b"]);
  assert.equal(raw.prompts.find((p) => p.id === "a").after, "tool:read");

  // 显式带 after 的新建（导入）：仍追加在末尾，保留给定锚点
  assert.equal(
    store.save({ id: "imported", name: "I", mode: "append", text: "I", after: "__end__" }).ok,
    true,
  );
  raw = JSON.parse(fs.readFileSync(catalog, "utf8"));
  assert.deepEqual(raw.prompts.map((p) => p.id), ["new-one", "a", "b", "imported"]);
  assert.equal(raw.prompts.find((p) => p.id === "imported").after, "__end__");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 6. 预览路由：按 Agent 预设转发；POST 带草稿 ────────────────────────────
await testAsync("预览路由：GET/POST 都把 agentPreset 与草稿交给预览逻辑", async () => {
  const { handleSessions } = await import(new URL("scripts/lib/routes/sessions.mjs", PLUGIN));
  const calls = [];
  const deps = {
    PREVIEW_PATH: "/api/prompt-easymanager/preview",
    RELOAD_PATH: "/api/prompt-easymanager/reload",
    ASSIGN_PATH: "/api/prompt-easymanager/assign",
    injector: {},
    libraryOf: () => ({}),
    libraryList: () => [],
    readState: () => ({}),
    writeState: () => {},
    syncInjector: () => {},
    prunePresets: () => ({}),
    classifySession: () => "unverifiable",
    previewForAgentPreset: async (ap, draft) => {
      calls.push({ ap, draft });
      return { ok: true, outcome: "ok", text: "X", agentPreset: ap };
    },
    diag: {},
    jsonOf,
  };
  const url = new URL("http://x/api/prompt-easymanager/preview?agentPreset=chat");
  const res1 = await handleSessions(new Request(url), url, deps);
  assert.equal(res1.body.ok, true);
  assert.equal(calls[0].ap, "chat");

  const res2 = await handleSessions(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentPreset: "standard",
        scopeAgentPreset: "standard",
        prompts: ["a"],
        selection: { listed: ["s"] },
      }),
    }),
    url,
    deps,
  );
  assert.equal(res2.body.ok, true);
  assert.equal(calls[1].ap, "standard");
  assert.deepEqual(calls[1].draft.prompts, ["a"]);
  assert.equal(calls[1].draft.scopeAgentPreset, "standard");
});

// ── 7. 锚点合并：个人提示词插到原生段之间 ─────────────────────────────────
await testAsync("合并：按 after 锚点插入，同一锚点保持目录顺序，缺锚点落到末尾", async () => {
  const libmod = await import(new URL("scripts/lib/prompt-library.mjs", PLUGIN));
  const native = [
    { name: "harness:identity", text: "I" },
    { name: "tool:bash", text: "B" },
    { name: "tool:read", text: "R" },
    { name: "deployment:persona-suffix", text: "S" },
  ];
  const prompts = [
    { id: "a", text: "A", after: "harness:identity" },
    { id: "b", text: "B2", after: "harness:identity" },
    { id: "c", text: "C", after: "__start__" },
    { id: "d", text: "D", after: "tool:bash" },
    { id: "e", text: "E", after: "__end__" },
    { id: "f", text: "F", after: "missing:section" },
  ];
  const merged = libmod.mergePromptsIntoSections(native, prompts);
  assert.deepEqual(
    merged.map((x) => x.text),
    ["C", "I", "A", "B2", "B", "D", "R", "S", "F", "E"],
  );
  // 不传提示词时原样返回
  assert.deepEqual(libmod.mergePromptsIntoSections(native, []).map((x) => x.text), ["I", "B", "R", "S"]);
});

await testAsync("提示词库：move 写入锚点并可按给定顺序重排", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-move-"));
  const catalog = path.join(dir, "catalog.json");
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      version: 1,
      prompts: [
        { id: "a", name: "A", mode: "append", inline: "AAA", after: "__end__" },
        { id: "b", name: "B", mode: "append", inline: "BBB", after: "__end__" },
      ],
    }),
  );
  const libmod = await import(new URL("scripts/lib/prompt-library.mjs", PLUGIN));
  const store = libmod.createPromptStore({ catalogPath: catalog, baseDir: dir });
  const moved = store.move({ id: "b", after: "tool:bash", ids: ["b", "a"] });
  assert.equal(moved.ok, true);
  const raw = JSON.parse(fs.readFileSync(catalog, "utf8"));
  assert.deepEqual(raw.prompts.map((p) => p.id), ["b", "a"]);
  assert.equal(raw.prompts[0].after, "tool:bash");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 8. 按 Agent 预设记插入位置 ────────────────────────────────────────────
test("变体：锚点按 Agent 预设各记一份，互不影响", () => {
  const p0 = presets.capturePreset({ name: "P", prompts: ["a"] });
  const p1 = presets.setVariant(p0, "chat", { anchors: { a: "tool:bash" } });
  assert.deepEqual(presets.variantOf(p1, "chat").anchors, { a: "tool:bash" });
  assert.deepEqual(presets.variantOf(p1, "standard").anchors, {});
  // 通用那份也有自己的锚点
  const p2 = presets.setVariant(p1, null, { anchors: { a: "__start__" } });
  assert.deepEqual(presets.variantOf(p2, null).anchors, { a: "__start__" });
  assert.deepEqual(presets.variantOf(p2, "chat").anchors, { a: "tool:bash" });
  // 只差锚点的两条预设不能算同一条
  assert.notEqual(presets.fullPresetSignature(p1), presets.fullPresetSignature(p2));
});

await testAsync("预设路由：anchor 动作写入该 Agent 预设的锚点，并补出独立变体", async () => {
  const store = makeStore({ presets: { P: presets.capturePreset({ name: "P", prompts: ["a"] }) } });
  const deps = presetDeps(store);
  const url = new URL("http://x/api/prompt-easymanager/presets");
  const res = await handlePresets(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "anchor", id: "P", agentPreset: "chat", promptId: "a", after: "tool:bash" }),
    }),
    url,
    deps,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(store.state.presets.P.byAgentPreset.chat.anchors, { a: "tool:bash" });
  // 没动过的 Agent 预设仍然沿用通用
  assert.deepEqual(store.state.presets.P.byAgentPreset.chat.prompts, ["a"]);
  assert.equal(store.state.presets.P.anchors.a, undefined);
});

await testAsync("提示词库：move 省略 after 时只调顺序、不动锚点", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-move2-"));
  const catalog = path.join(dir, "catalog.json");
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      version: 1,
      prompts: [
        { id: "a", name: "A", mode: "append", inline: "A", after: "tool:read" },
        { id: "b", name: "B", mode: "append", inline: "B", after: "__end__" },
      ],
    }),
  );
  const libmod = await import(new URL("scripts/lib/prompt-library.mjs", PLUGIN));
  const store = libmod.createPromptStore({ catalogPath: catalog, baseDir: dir });
  assert.equal(store.move({ id: "a", ids: ["b", "a"] }).ok, true);
  const raw = JSON.parse(fs.readFileSync(catalog, "utf8"));
  assert.deepEqual(raw.prompts.map((x) => x.id), ["b", "a"]);
  assert.equal(raw.prompts[1].after, "tool:read", "省略 after 时锚点必须保持不变");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 9. prompt_manager 工具开关（默认关）──────────────────────────────────
const { handleState } = await import(new URL("scripts/lib/routes/state.mjs", PLUGIN));

await testAsync("状态路由：POST /state {toolEnabled} 写状态并立刻 syncTool", async () => {
  const calls = [];
  let synced = 0;
  const deps = {
    STATE_PATH: "/api/system-prompt-manager/state",
    GLOBAL_PATH: "/api/system-prompt-manager/global",
    ctx: {},
    injectorOf: () => null,
    readState: () => ({ global: { enabled: true, presetId: null }, toolEnabled: false }),
    writeState: (p) => calls.push(p),
    libraryList: () => [],
    CATEGORIES: [],
    presetSignature: () => "",
    presetLabel: () => "",
    publicDiag: () => ({}),
    diag: {},
    jsonOf,
    syncInjector: () => {},
    CATALOG_PATH: "",
    variantOf: () => null,
    isPresetEmpty: () => false,
    getNotices: () => [],
    agentPresets: { list: async () => [] },
    syncTool: () => { synced += 1; },
  };
  const url = new URL("http://x/api/system-prompt-manager/state");
  const res = await handleState(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toolEnabled: true }),
    }),
    url,
    deps,
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.toolEnabled, true);
  assert.deepEqual(calls, [{ toolEnabled: true }]);
  assert.equal(synced, 1, "拨完开关要立刻对齐注册表");
});

await testAsync("状态路由：GET /state 带上当前 toolEnabled", async () => {
  const deps = {
    STATE_PATH: "/api/system-prompt-manager/state",
    GLOBAL_PATH: "/api/system-prompt-manager/global",
    ctx: {},
    injectorOf: () => null,
    readState: () => ({
      global: { enabled: true, presetId: null },
      assignments: {},
      presets: {},
      sectionOverrides: {},
      sectionOverridesByAgentPreset: {},
      toolEnabled: true,
    }),
    writeState: () => {},
    libraryList: () => [],
    CATEGORIES: [],
    presetSignature: () => "",
    presetLabel: () => "",
    publicDiag: () => ({}),
    diag: {},
    jsonOf,
    syncInjector: () => {},
    CATALOG_PATH: "",
    variantOf: () => null,
    isPresetEmpty: () => false,
    getNotices: () => [],
    agentPresets: { list: async () => [] },
  };
  const url = new URL("http://x/api/system-prompt-manager/state");
  const res = await handleState(new Request(url), url, deps);
  assert.equal(res.status, 200);
  assert.equal(res.body.toolEnabled, true);
});

await testAsync("状态路由：POST /state {enabled} 写回 global.enabled 并同步注入器", async () => {
  const calls = [];
  let synced = 0;
  const deps = {
    STATE_PATH: "/api/system-prompt-manager/state",
    GLOBAL_PATH: "/api/system-prompt-manager/global",
    ctx: {},
    injectorOf: () => null,
    readState: () => ({
      global: { enabled: true, presetId: "P" },
      toolEnabled: false,
    }),
    writeState: (p) => {
      calls.push(p);
      return true;
    },
    libraryList: () => [],
    CATEGORIES: [],
    presetSignature: () => "",
    presetLabel: () => "",
    publicDiag: () => ({}),
    diag: {},
    jsonOf,
    syncInjector: () => {
      synced += 1;
    },
    CATALOG_PATH: "",
    variantOf: () => null,
    isPresetEmpty: () => false,
    getNotices: () => [],
    agentPresets: { list: async () => [] },
  };
  const url = new URL("http://x/api/system-prompt-manager/state");
  const res = await handleState(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    }),
    url,
    deps,
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.enabled, false);
  assert.deepEqual(calls, [{ global: { enabled: false, presetId: "P" } }]);
  assert.equal(synced, 1);
});

test("提示词库：正文保持原文，注入时才转义未知模板变量", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-escape-"));
  const promptsDir = path.join(dir, "nested", "prompts");
  const catalog = path.join(promptsDir, "catalog.json");
  try {
    const libmod = await import(new URL("scripts/lib/prompt-library.mjs", PLUGIN));
    const store = libmod.createPromptStore({ catalogPath: catalog, baseDir: promptsDir });
    // 新目录（父目录都不存在）也能保存：存盘自动建目录
    assert.equal(
      store.save({ id: "braces", name: "B", mode: "append", text: "示例 {{foo}} / {{model}}" }).ok,
      true,
    );
    const library = libmod.createPromptLibrary({ catalogPath: catalog, baseDir: promptsDir });
    assert.equal(library.resolve("braces").text, "示例 {{foo}} / {{model}}", "读出来必须是原文");

    const merged = libmod.mergePromptsIntoSections(
      [{ name: "n", text: "N" }],
      [{ id: "braces", text: library.resolve("braces").text, after: "__end__" }],
    );
    assert.equal(merged[1].text, "示例 { {foo}} / {{model}}", "注入时只转义未注册的变量");
    assert.equal(libmod.escapeTemplateBraces("{{cwd}}"), "{ {cwd}}", "cwd 并未注册，不能原样留着炸装配");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("提示词库：catalog 损坏时先备份再写入，不静默覆盖", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-badcat-"));
  const catalog = path.join(dir, "catalog.json");
  try {
    fs.writeFileSync(catalog, "{坏掉的 json", "utf8");
    const libmod = await import(new URL("scripts/lib/prompt-library.mjs", PLUGIN));
    const store = libmod.createPromptStore({ catalogPath: catalog, baseDir: dir });
    const saved = store.save({ id: "ok", name: "OK", mode: "append", text: "正文" });
    assert.equal(saved.ok, true);
    const backups = fs.readdirSync(dir).filter((f) => f.includes(".bak-") && f.endsWith("-corrupt.json"));
    assert.equal(backups.length, 1, "坏 catalog 必须留一份备份");
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), "{坏掉的 json");
    const raw = JSON.parse(fs.readFileSync(catalog, "utf8"));
    assert.deepEqual(raw.prompts.map((p) => p.id), ["ok"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("会话预览：改写增量算得出来，complete 段落里的个人提示词也算自加", async () => {
  const { previewSession } = await import(new URL("scripts/lib/session-preview.mjs", PLUGIN));
  const calls = [];
  const prompt = { id: "p1", name: "P1", text: "提示词正文", mode: "append", order: 1 };
  const agent = {
    id: "s1",
    session: { id: "s1" },
    ctx: {
      systemPrompt: {
        async assemble(context = {}) {
          calls.push(context);
          const original = Object.getOwnPropertySymbols(context).some(
            (sym) => String(sym).includes("read-original") && context[sym] === true,
          );
          if (original) {
            return {
              sections: [
                { name: "deployment:persona-prefix", order: 0, text: "原生人设", complete: true },
              ],
            };
          }
          return {
            sections: [
              {
                name: "deployment:persona-prefix",
                order: 0,
                text: "改写\n\n提示词正文",
                complete: true,
              },
            ],
          };
        },
      },
    },
  };
  const result = await previewSession({
    sessionId: "s1",
    findAgent: () => agent,
    resolvePrompt: (id) => (id === "p1" ? prompt : undefined),
    resolvedIds: () => ["p1"],
    sourceOf: () => "default",
    getSectionOverrides: () => ({
      listed: ["deployment:persona-prefix"],
      excluded: [],
      sections: {
        "deployment:persona-prefix": { text: "改写", original: "原生人设", action: "replace" },
      },
      prompts: ["p1"],
      anchors: {},
    }),
  });
  assert.equal(result.outcome, "ok");
  assert.equal(result.overridesDeltaCount, 1);
  assert.equal(result.overridesDeltaTokens, 2 - 4, "改写 2 字 vs 原生人设 4 字");
  assert.equal(result.oursSectionCount, 1, "合并进 complete 的个人提示词要算自加");
  assert.equal(calls.every((c) => c.session === agent.session && c.agent === agent), true);
});

console.log(`\n${passed} 项通过${process.exitCode ? "（有失败）" : ""}`);

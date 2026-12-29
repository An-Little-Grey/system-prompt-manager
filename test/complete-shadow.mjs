// complete 段落遮蔽回归（不启动 DSH）
//
// DSH 的 SystemPrompt.assemble() 会在 system-prompt/assemble 瀑布前拍下
// complete 段落的副本，瀑布后强制恢复。本测试用最小假宿主模拟这条规则，
// 验证插件通过 agent scope 的同名 section 接管 complete 段落：
//   · 改写正文生效
//   · 个人提示词合并进 complete 正文
//   · 切回普通预设时旧遮蔽被清掉
//   · 读原文（READ_ORIGINAL）仍拿到真正原生正文

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const PLUGIN = process.env.PM_PLUGIN_DIR
  ? new URL(`file://${process.env.PM_PLUGIN_DIR.replace(/\/?$/, "/")}`)
  : new URL("../", import.meta.url);

const { createSessionInjector } = await import(
  new URL("scripts/lib/session-injection.mjs", PLUGIN)
);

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

const sleep = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label = "条件") {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`等待超时：${label}`);
}

function selectionFor(name, text, original, extra = {}) {
  return {
    listed: text === undefined ? [] : [name],
    excluded: [],
    sections:
      text === undefined ? {} : { [name]: { text, original, action: "replace" } },
    known: [],
    prompts: [],
    anchors: {},
    ...extra,
  };
}

/**
 * 最小假宿主：只实现插件用到的 agent.ctx.inject / systemPrompt.assemble /
 * section / on，并复刻 DSH 的「complete 段落在瀑布后强制恢复」规则。
 */
function makeHarness({ native, selection, prompts = {} }) {
  const state = {
    native: native.map((s) => ({ ...s })),
    selection,
    prompts,
    contexts: [],
  };
  const sections = new Map();
  const listeners = [];

  const systemPrompt = {
    async assemble(context = {}) {
      state.contexts.push(context);
      const defs = new Map();
      for (const s of state.native) defs.set(s.name, { ...s });
      for (const [name, def] of sections) defs.set(name, def);
      const defsArr = [...defs.values()].sort(
        (a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.name).localeCompare(String(b.name)),
      );
      const completeDefs = defsArr.filter((d) => d.complete === true);
      if (completeDefs.length > 1) {
        throw new Error(
          `multiple complete prompt sections are active: ${completeDefs.map((d) => d.name).join(", ")}`,
        );
      }
      const evaluate = (def) => {
        const text = typeof def.text === "function" ? def.text(context ?? {}) : def.text;
        const out = {
          name: def.name,
          order: def.order,
          text: typeof text === "string" ? text : "",
        };
        if (def.complete !== undefined) out.complete = def.complete === true;
        if (def.interpolate !== undefined) out.interpolate = def.interpolate;
        if (def.retire !== undefined) out.retire = def.retire === true;
        return out;
      };
      const assembly = { sections: defsArr.map(evaluate) };
      const completeSnapshot = assembly.sections.find((s) => s.complete === true);
      const snapshot = completeSnapshot ? { ...completeSnapshot } : null;

      const run = async (index, current) => {
        if (index >= listeners.length) return current;
        const listener = listeners[index];
        return await listener(current, context ?? {}, () => run(index + 1, current));
      };
      const transformed = await run(0, assembly);

      let finalSections;
      if (snapshot) {
        // DSH：complete 段落在瀑布后强制恢复（瀑布里对它的改动全部丢弃）。
        finalSections = [snapshot];
      } else {
        finalSections = [...(transformed.sections ?? [])].sort(
          (a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.name).localeCompare(String(b.name)),
        );
      }
      return { sections: finalSections };
    },

    section(def) {
      if (!Number.isFinite(def.order)) throw new TypeError("section order must be finite");
      sections.set(def.name, def);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (sections.get(def.name) === def) sections.delete(def.name);
      };
    },
  };

  const agent = {
    id: "session-test",
    session: { header: { delegationDepth: 0 } },
    ctx: {
      systemPrompt,
      inject(deps, callback) {
        assert.deepEqual(deps, ["systemPrompt"]);
        const cleanups = [];
        let disposed = false;
        const scope = {
          systemPrompt: {
            section(def) {
              const dispose = systemPrompt.section(def);
              cleanups.push(dispose);
              return dispose;
            },
          },
          on(event, listener) {
            assert.equal(event, "system-prompt/assemble");
            listeners.push(listener);
            const dispose = () => {
              const i = listeners.indexOf(listener);
              if (i >= 0) listeners.splice(i, 1);
            };
            cleanups.push(dispose);
            return dispose;
          },
        };
        // 复刻真实 Cordis 4 的 `ctx.inject()`：回调不是同步执行的，要等
        // microtask（返回的 fiber 可 await 到回调跑完）。v0.9.4 的回归正是
        // 在同步时刻检查回调产物导致的，假宿主必须保持这个时序。
        const task = Promise.resolve().then(() => {
          if (disposed) return;
          const returned = callback(scope);
          if (typeof returned === "function") cleanups.push(returned);
        });
        const fiber = {
          then(onFulfilled, onRejected) {
            return task.then(onFulfilled, onRejected);
          },
          dispose() {
            if (disposed) return;
            disposed = true;
            for (const cleanup of cleanups.reverse()) cleanup();
          },
        };
        return fiber;
      },
    },
  };

  return { agent, state };
}

function makeInjector(harness) {
  const injector = createSessionInjector({
    resolvePrompt: (id) => harness.state.prompts[id],
    getSectionOverrides: () => harness.state.selection,
  });
  injector.restore({ assignments: {}, defaults: [] });
  return injector;
}

await testAsync("complete 段落：同名 scoped 段落接管改写，并合并个人提示词", async () => {
  const harness = makeHarness({
    native: [
      {
        name: "deployment:persona-prefix",
        order: 0,
        text: "原始人格",
        complete: true,
      },
    ],
    selection: selectionFor("deployment:persona-prefix", "改写人格", "原始人格", {
      prompts: ["p1"],
      anchors: { p1: "__end__" },
    }),
    prompts: {
      p1: { id: "p1", name: "个人提示", text: "个人提示正文", mode: "append", order: 1 },
    },
  });
  const injector = makeInjector(harness);
  injector.handleAgentCreated(harness.agent);
  await waitFor(
    () => injector._internals.completeShadows.has("session-test"),
    "complete 遮蔽安装",
  );

  const assembled = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(assembled.sections.length, 1, "complete 段落应独占系统提示词");
  assert.equal(assembled.sections[0].name, "deployment:persona-prefix");
  assert.equal(assembled.sections[0].complete, true);
  assert.equal(assembled.sections[0].text, "改写人格\n\n个人提示正文");

  const raw = await injector.listSections("session-test");
  assert.equal(raw.outcome, "ok");
  assert.equal(raw.sections[0].text, "原始人格", "读原文接口必须拿到原生正文");
});

await testAsync("complete 段落：配置变化后下一步装配直接生效", async () => {
  const harness = makeHarness({
    native: [
      { name: "deployment:persona-prefix", order: 0, text: "原始人格", complete: true },
    ],
    selection: selectionFor("deployment:persona-prefix", "第一次改写", "原始人格"),
  });
  const injector = makeInjector(harness);
  injector.handleAgentCreated(harness.agent);
  await waitFor(() => injector._internals.completeShadows.has("session-test"));

  let out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections[0].text, "第一次改写");

  harness.state.selection = selectionFor(
    "deployment:persona-prefix",
    "第二次改写",
    "原始人格",
  );
  out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections[0].text, "第二次改写", "text 是函数，应每次装配现取配置");
});

await testAsync("complete 段落：pending 改写不生效，排除时正文清空", async () => {
  const harness = makeHarness({
    native: [
      { name: "deployment:persona-prefix", order: 0, text: "原始人格", complete: true },
    ],
    selection: {
      listed: [],
      excluded: [],
      sections: {
        "deployment:persona-prefix": {
          text: "未勾选改写",
          original: "原始人格",
          action: "replace",
        },
      },
      known: [],
      prompts: [],
      anchors: {},
    },
  });
  const injector = makeInjector(harness);
  injector.handleAgentCreated(harness.agent);
  await waitFor(() => injector._internals.completeShadows.has("session-test"));
  let out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections[0].text, "原始人格", "没勾选的改写仍是 pending");

  harness.state.selection = {
    listed: [],
    excluded: ["deployment:persona-prefix"],
    sections: {},
    known: [],
    prompts: [],
    anchors: {},
  };
  out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections[0].text, "", "排除的 complete 段落正文为空");
});

await testAsync("切换 Agent 预设：旧 complete 遮蔽被清掉，新预设重新探测", async () => {
  const harness = makeHarness({
    native: [
      { name: "deployment:persona-prefix", order: 0, text: "原始人格", complete: true },
    ],
    selection: selectionFor("deployment:persona-prefix", "改写人格", "原始人格"),
  });
  const injector = makeInjector(harness);
  injector.handleAgentCreated(harness.agent);
  await waitFor(() => injector._internals.completeShadows.has("session-test"));

  // 切到普通预设：不再有 complete 段落，靠瀑布改写 tool:bash。
  harness.state.native = [{ name: "tool:bash", order: 1000, text: "BASH" }];
  harness.state.selection = selectionFor("tool:bash", "BASH 改写", "BASH");
  injector.reattach("session-test");
  assert.equal(
    injector._internals.completeShadows.has("session-test"),
    false,
    "preset 切换时旧遮蔽必须同步撤掉",
  );
  await sleep(20);
  let out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.deepEqual(
    out.sections.map((s) => s.name),
    ["tool:bash"],
    "旧 complete 遮蔽不能残留",
  );
  assert.equal(out.sections[0].text, "BASH 改写");

  // 再切回 complete 预设，且原生正文已变化。
  harness.state.native = [
    { name: "deployment:persona-prefix", order: 0, text: "新原生人格", complete: true },
  ];
  harness.state.selection = selectionFor(
    "deployment:persona-prefix",
    "新改写人格",
    "新原生人格",
  );
  injector.reattach("session-test");
  await waitFor(() => injector._internals.completeShadows.has("session-test"));
  out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections.length, 1);
  assert.equal(out.sections[0].text, "新改写人格");
  const raw = await injector.listSections("session-test");
  assert.equal(raw.sections[0].text, "新原生人格");
});

await testAsync("普通段落：不注册 complete 遮蔽，瀑布改写照旧生效", async () => {
  const harness = makeHarness({
    native: [{ name: "tool:bash", order: 1000, text: "BASH" }],
    selection: selectionFor("tool:bash", "BASH 改写", "BASH"),
  });
  const injector = makeInjector(harness);
  injector.handleAgentCreated(harness.agent);
  await sleep(20);
  assert.equal(
    injector._internals.completeShadows.has("session-test"),
    false,
    "没有 complete 段落就不该额外注册同名 section",
  );
  const out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections.length, 1);
  assert.equal(out.sections[0].text, "BASH 改写");
});

await testAsync("新会话：agent/created 等 complete 遮蔽装好，第一次装配就用上改写", async () => {
  const harness = makeHarness({
    native: [
      { name: "deployment:persona-prefix", order: 0, text: "原始人格", complete: true },
    ],
    selection: selectionFor("deployment:persona-prefix", "新会话改写人格", "原始人格"),
  });
  const injector = makeInjector(harness);
  const ready = injector.handleAgentCreated(harness.agent);
  assert.equal(typeof ready?.then, "function", "agent/created 要返回 Promise 让宿主等它");
  await ready;
  const out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections[0].text, "新会话改写人格", "不能等下一次装配才生效");
});

await testAsync("新会话按 Agent 预设取变体：chat / standard 各用各的，通用为空也算挂上", async () => {
  const harness = makeHarness({
    native: [{ name: "tool:bash", order: 1000, text: "BASH" }],
    selection: null,
    prompts: {
      "chat-only": {
        id: "chat-only",
        name: "聊天专用",
        text: "聊天专用提示词正文",
        mode: "append",
        position: 0,
        after: "__end__",
      },
    },
  });
  harness.agent.session.header.agentPreset = "chat";
  const variants = {
    chat: selectionFor("tool:bash", "chat 改写", "BASH", {
      prompts: ["chat-only"],
      anchors: { "chat-only": "__end__" },
    }),
    standard: selectionFor("tool:bash", "standard 改写", "BASH"),
  };
  const injector = createSessionInjector({
    resolvePrompt: (id) => harness.state.prompts[id],
    getPromptIds: (_sessionId, agent) =>
      variants[agent?.session?.header?.agentPreset]?.prompts ?? [],
    getSectionOverrides: (_sessionId, agent) =>
      variants[agent?.session?.header?.agentPreset] ?? null,
  });
  injector.restore({ assignments: {}, defaults: [] });
  await injector.handleAgentCreated(harness.agent);

  assert.deepEqual(injector.stateOf("session-test").promptIds, ["chat-only"]);
  assert.equal(
    injector.stateOf("session-test").attached,
    true,
    "通用层为空、Agent 预设变体有提示词时也要算挂上",
  );
  let out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections.find((s) => s.name === "tool:bash").text, "chat 改写");
  assert.ok(out.sections.some((s) => s.text === "聊天专用提示词正文"));

  harness.agent.session.header.agentPreset = "standard";
  injector.reattach("session-test");
  out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections.find((s) => s.name === "tool:bash").text, "standard 改写");
  assert.ok(!out.sections.some((s) => s.text === "聊天专用提示词正文"));
});

await testAsync("装配上下文：探测与读原文都带上 session 和 agent", async () => {
  const harness = makeHarness({
    native: [
      { name: "deployment:persona-prefix", order: 0, text: "原始人格", complete: true },
    ],
    selection: selectionFor("deployment:persona-prefix", "改写人格", "原始人格"),
  });
  const injector = makeInjector(harness);
  await injector.handleAgentCreated(harness.agent);
  await waitFor(() => injector._internals.completeShadows.has("session-test"));
  const listed = await injector.listSections("session-test");
  assert.equal(listed.outcome, "ok");
  assert.ok(harness.state.contexts.length >= 2);
  for (const context of harness.state.contexts) {
    assert.equal(context.agent, harness.agent, "每次自读装配都要带 agent");
    assert.equal(context.session, harness.agent.session, "每次自读装配都要带 session");
  }
});

await testAsync("其它插件的段落：interpolate=false 不转义、retire 通知不被改写复活", async () => {
  const harness = makeHarness({
    native: [
      { name: "tool:bash", order: 10, text: "BASH" },
      { name: "tool:read", order: 20, text: "READ", interpolate: false },
      { name: "old:note", order: 30, text: "旧指令已失效", retire: true },
    ],
    selection: {
      listed: ["tool:bash", "tool:read", "old:note"],
      excluded: [],
      sections: {
        "tool:bash": { text: "改写 {{foo}} {{model}}", original: "BASH", action: "replace" },
        "tool:read": { text: "改写 {{foo}}", original: "READ", action: "replace" },
        "old:note": { text: "不该出现的复活正文", original: "旧指令已失效", action: "replace" },
      },
      known: [],
      prompts: [],
      anchors: {},
    },
  });
  const injector = makeInjector(harness);
  await injector.handleAgentCreated(harness.agent);
  const out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  const byName = new Map(out.sections.map((s) => [s.name, s]));
  assert.equal(byName.get("tool:bash").text, "改写 { {foo}} {{model}}");
  assert.equal(byName.get("tool:read").text, "改写 {{foo}}", "interpolate=false 的段落不改写模板");
  assert.equal(byName.get("old:note").text, "旧指令已失效", "retire 通知必须原样保留");
});

await testAsync("其它插件改了原始人设：refreshShadows 会重新探测并更新遮蔽", async () => {
  const harness = makeHarness({
    native: [
      { name: "deployment:persona-prefix", order: 0, text: "原人设 A", complete: true },
    ],
    selection: { listed: [], excluded: [], sections: {}, known: [], prompts: [], anchors: {} },
  });
  const injector = makeInjector(harness);
  await injector.handleAgentCreated(harness.agent);
  await waitFor(() => injector._internals.completeShadows.has("session-test"));
  let out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections[0].text, "原人设 A");

  harness.state.native[0].text = "原人设 B";
  assert.equal(injector.refreshShadows(), true);
  await waitFor(() => injector._internals.completeShadows.has("session-test"));
  out = await harness.agent.ctx.systemPrompt.assemble({
    agent: harness.agent,
    scope: harness.agent,
  });
  assert.equal(out.sections[0].text, "原人设 B", "不能继续用缓存的旧原文");
});

console.log(`\n${passed} 项通过${process.exitCode ? "（有失败）" : ""}`);

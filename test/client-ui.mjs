// system-prompt-manager 客户端界面回归（不启动 DSH，不加载真实 React）
//
// 用极简 React 替身把 chunk 里的组件跑一遍，只检查返回的元素树：
//   · 新建草稿的根 key 必须稳定 —— 否则输入 id 时整张卡片被重建，输入框失焦
//   · 设置页正文输入框的回车必须拦在填写区内 —— 否则会触发页面级快捷键
//   · 新建提示词的编辑框必须排在列表最顶

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = process.env.PM_PLUGIN_DIR || fileURLToPath(new URL("../", import.meta.url));

const react = {
  createElement(type, props) {
    const children = Array.prototype.slice.call(arguments, 2);
    const next = Object.assign({}, props);
    if (children.length === 1) next.children = children[0];
    else if (children.length > 1) next.children = children;
    return { type, props: next };
  },
  useState(initial) {
    return [typeof initial === "function" ? initial() : initial, function () {}];
  },
};

/** 每个 `api.style.*` 都当空对象用；这里只关心元素树结构，不关心样式。 */
function fakeApi() {
  return {
    ui: new Proxy({}, { get(_, key) { return String(key); } }),
    tokens: function (n) { return (n || 0) + " tokens"; },
    style: new Proxy({}, { get() { return {}; } }),
    mode: {},
    label: function (name) { return name; },
  };
}

function loadChunk(file) {
  let registered = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) { registered = def; },
      },
    },
    console: console,
  };
  vm.runInNewContext(readFileSync(join(ROOT, file), "utf8"), sandbox, { filename: file });
  assert.ok(registered && registered.factory, file + " 没有注册 module loader");
  return registered;
}

function find(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  const children = node.props && node.props.children;
  return find(children, predicate);
}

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

const library = loadChunk("client.editor.library.js")
  .factory(function () { return react; })
  .create(fakeApi());
const sections = loadChunk("client.editor.sections.js")
  .factory(function () { return react; })
  .create(fakeApi());

function promptProps(id) {
  const prompt = {
    id: id || "my-prompt-1",
    name: "新提示词",
    description: "",
    mode: "append",
    text: "",
    tokens: 0,
    chars: 0,
    source: "none",
    isNew: true,
    position: 1e9,
  };
  return {
    prompt: prompt,
    prompts: [prompt],
    edit: prompt,
    openId: null,
    setOpenId: function () {},
    busy: false,
    send: function () {},
    setEdit: function () {},
    requestDelete: function () {},
  };
}

function sectionProps(extra) {
  return Object.assign(
    {
      sections: {
        outcome: "ok",
        counts: { summary: "改 1 段" },
        availableNative: ["n1"],
        applied: [
          { name: "n1", status: "apply", action: "replace", text: "改后", original: "原文" },
        ],
        pending: [],
        excluded: [],
        stale: [],
        untouched: [],
        emptySlots: [],
      },
      sectionsBusy: false,
      previewBusy: false,
      openSection: null,
      setOpenSection: function () {},
      sectionDrafts: {},
      setSectionDrafts: function () {},
      applySection: function () { return Promise.resolve(false); },
      loadSections: function () {},
      helpIcon: function () { return null; },
      message: null,
      agentPreset: null,
      agentPresets: [],
      onPreview: null,
      prompts: [{ id: "p1", name: "P", mode: "append", tokens: 0, chars: 0, position: 0 }],
      promptCount: 1,
      promptIds: ["p1"],
      promptAnchors: {},
      promptEdit: null,
      promptBusy: false,
      renderPrompt: function (prompt, options) {
        return react.createElement("poke", {
          key: options && options.key,
          "data-id": prompt.id,
          "data-new": prompt.isNew === true,
        });
      },
      onNewPrompt: function () {},
      movePrompt: function () {},
    },
    extra || {},
  );
}

test("新建提示词：改 id 时卡片根 key 不变（输入框不会失焦）", () => {
  const first = library.PromptRow(promptProps("my-prompt-1"));
  const second = library.PromptRow(promptProps("my-prompt-12"));
  assert.ok(first.props.key, "卡片根节点必须有 key");
  assert.equal(second.props.key, first.props.key, "输入 id 不能触发整张卡片重建");
  assert.notEqual(first.props.key, "my-prompt-1", "新建草稿不能拿会变的 id 当 key");
});

test("个人提示词正文：回车只留在填写区，不再冒泡到页面级快捷键", () => {
  const tree = library.PromptRow(promptProps());
  const form = find(tree, (node) => typeof node.props.onKeyDown === "function");
  assert.ok(form, "新建表单要有键盘处理");
  assert.ok(find(form, (node) => node.type === "textarea"), "表单里要有正文输入框");

  let stopped = 0;
  let prevented = 0;
  form.props.onKeyDown({
    key: "Enter",
    stopPropagation: function () { stopped += 1; },
    preventDefault: function () { prevented += 1; },
  });
  assert.equal(stopped, 1, "回车必须被拦住");
  assert.equal(prevented, 0, "不能阻止 textarea 原生换行");

  form.props.onKeyDown({ key: "a", stopPropagation: function () { stopped += 1; } });
  assert.equal(stopped, 1, "普通字母不能拦");
});

test("系统提示词改写正文：回车同样不冒泡", () => {
  const tree = sections.SectionsBlock(
    sectionProps({ openSection: "n1", sectionDrafts: { n1: "草稿" } }),
  );
  const textarea = find(
    tree,
    (node) => node.type === "textarea" && typeof node.props.onKeyDown === "function",
  );
  assert.ok(textarea, "改写正文的 textarea 要有键盘处理");

  let stopped = 0;
  textarea.props.onKeyDown({ key: "Enter", stopPropagation: function () { stopped += 1; } });
  assert.equal(stopped, 1, "回车必须被拦住");
});

test("新建提示词：整个编辑框排在列表最顶", () => {
  const tree = sections.SectionsBlock(
    sectionProps({
      promptEdit: {
        isNew: true,
        id: "my-prompt-1",
        name: "新提示词",
        description: "",
        mode: "append",
        text: "",
      },
    }),
  );
  const top = tree.props.children;
  assert.ok(Array.isArray(top), "列表根节点的子节点应是数组");

  const newIndex = top.findIndex((node) =>
    find(node, (child) => child.type === "poke" && child.props["data-new"] === true),
  );
  const firstItemIndex = top.findIndex(
    (node) => node && node.props && node.props["data-pm-item"] === 0,
  );
  assert.ok(newIndex >= 0, "新建编辑框必须出现在列表里");
  assert.ok(firstItemIndex >= 0, "列表里必须有原生段或已有提示词");
  assert.ok(newIndex < firstItemIndex, "新建编辑框必须排在所有条目之前");
});

console.log(`\n${passed} 项通过${process.exitCode ? "（有失败）" : ""}`);

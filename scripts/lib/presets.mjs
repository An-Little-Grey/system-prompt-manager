// 预设：要注入什么的**唯一载体**。
//
// ═══════════════════════════════════════════════════════════════════════════
// 一个预设 = 个人提示词 + tag 清单
// ═══════════════════════════════════════════════════════════════════════════
//
//     {
//       name:     "写代码",
//       prompts:  ["格式契约", "编码规范"],        ← 个人提示词：挂哪几条
//       selection: { listed, excluded, known },            ← 系统提示词 tag
//     }
//
// **改写正文单独保存在 state.sectionOverrides**，预设只保存对应 tag：
//   · `listed` 里的改写 tag = 使用共享改写正文
//   · 不在 `listed` 里的改写 tag = 保留正文，但本预设使用原生段落
//   · `excluded` 表示该预设不注入的原生段落
//   · `prompts` 为空 = 不挂任何个人提示词
//   · 个人提示词和 tag 清单都空 = 使用原生系统提示词
//
// ⚠️ 「原生」**不是一个选项，是一个状态** —— 某段没被改过它就是原生。
//    所以界面不该有「原生提示词 / 改动过的提示词」这种二选一的下拉，
//    而是「哪些段改过」直接体现在 `sections` 的键上。
//
// ═══════════════════════════════════════════════════════════════════════════
// 作用范围：预设**不带** scope，挂在哪层是「位置」决定的
// ═══════════════════════════════════════════════════════════════════════════
//
// 老模型里 `preset.scope` 表示「这份快照从哪层存的」，应用时写回那层 ——
// 于是同一个预设没法既当全局又挂给某个会话，用户得存两份。
//
// 现在改成**同一个预设两层都能用**：
//
//     全局:  global.presetId     ← 全局用哪个预设
//     会话:  assignments[sid]    ← 这个会话用哪个预设（或 null = 什么都不挂）
//
// `scope` 字段保留只为**兼容老数据**，读取时忽略、写入时不再产生。
//
// ═══════════════════════════════════════════════════════════════════════════
// 应用预设是「覆盖」不是「合并」
// ═══════════════════════════════════════════════════════════════════════════
//
// ⚠️ 这一条要**在界面上说清楚**，否则用户会以为应用预设只加不减。
//
//    理由：预设的语义是「我要切换到这个状态」。如果合并，就永远去不掉
//    之前加的提示词 —— 那这个功能就没法「切换」了。
//
//    代价：手写的临时改动会被冲掉。所以「另存为预设」必须好用，
//    用户才能先存后切。

// ═══════════════════════════════════════════════════════════════════════════
// v0.4.0：一个预设可以按 **Agent 预设** 分别存内容
// ═══════════════════════════════════════════════════════════════════════════
//
// DSH 的 Agent 预设（standard / 对话 / cordis / minimal …）挂的插件不同，
// 系统提示词的原生段落集合与正文都不同。所以「一条组合预设」现在存两层：
//
//     {
//       name: "MySystemPrompt",
//       prompts: [...],        ← 通用（兜底）：没单独配置的 Agent 预设用它
//       selection: {...},      ← 同上
//       byAgentPreset: {       ← 每个 Agent 预设可以单独一套
//         "standard": { prompts: [...], selection: {...} },
//         "chat":     { prompts: [...], selection: {...} },
//       },
//     }
//
// **取值规则**（`variantOf`）：
//     byAgentPreset[<会话的 Agent 预设>] 有 → 用它的
//     没有                                → 用通用的
//     连通用都没有                        → 就是空（什么都没配）
//
// 为什么通用保留在**顶层字段**而不是放进 `byAgentPreset`：
//   · 老数据（v0.3.x）本来就是顶层一份，读出来天然就是「通用」，不用迁移；
//   · 老代码/老接口读 `preset.prompts` 也不会拿到 undefined。
//
// 改写正文按 Agent 预设分别存（`state.sectionOverrides` 是通用表，
// `state.sectionOverridesByAgentPreset` 是各预设的独立表），按段名匹配；
// 变体里只存「哪些改写 tag 勾着」和「哪些原生段不要」。

import { normalizeSelection } from "./prompt-selection.mjs";
import { isSafeKey, setOwnKey, safeEntries } from "./safe-keys.mjs";

/** 预设 id 的最大长度（存进 JSON 的键，别太长）。 */
const MAX_ID = 60;

/** Agent 预设 id 作为键时的上限（DSH 的 id 很短，这里只是防御）。 */
const MAX_AGENT_PRESET_ID = 80;

/** 归一化锚点表：提示词 id → 「插在哪一段之后」。 */
function normalizeAnchors(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, after] of safeEntries(raw)) {
    if (typeof after !== "string" || !after) continue;
    setOwnKey(out, id, after);
  }
  return out;
}

/** 把一个变体（prompts + selection + anchors）归一化。 */
function normalizeVariant(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    prompts: Array.isArray(src.prompts)
      ? [...new Set(src.prompts.filter((x) => typeof x === "string" && x))]
      : [],
    selection: normalizeSelection(src.selection ?? selectionFromLegacySections(src.sections)),
    // 插入位置也可以**按 Agent 预设各记一份**：没记的用提示词自己目录里的 after。
    anchors: normalizeAnchors(src.anchors),
  };
}

/** 归一化整张「按 Agent 预设」变体表。坏键丢掉，不拖垮整个预设。 */
export function normalizeByAgentPreset(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, value] of safeEntries(raw)) {
    if (id.length > MAX_AGENT_PRESET_ID) continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    setOwnKey(out, id, normalizeVariant(value));
  }
  return out;
}

/**
 * 取「这条预设在这个 Agent 预设下实际用的内容」。
 *
 * @param {object} preset
 * @param {string|null|undefined} agentPresetId  null / 空 = 通用
 * @returns {{agentPreset: string|null, prompts: string[], selection: object, own: boolean}}
 *          `own` = 这份内容是不是该 Agent 预设自己的（false 表示用的是通用兜底）
 */
export function variantOf(preset, agentPresetId) {
  const p = preset && typeof preset === "object" ? preset : {};
  const ap = typeof agentPresetId === "string" && agentPresetId ? agentPresetId : null;
  const table = p.byAgentPreset && typeof p.byAgentPreset === "object" ? p.byAgentPreset : {};
  if (ap && isSafeKey(ap) && table[ap] && typeof table[ap] === "object") {
    const normalized = normalizeVariant(table[ap]);
    return {
      agentPreset: ap,
      prompts: normalized.prompts,
      selection: normalized.selection,
      anchors: normalized.anchors,
      own: true,
    };
  }
  return {
    agentPreset: ap,
    prompts: Array.isArray(p.prompts)
      ? [...new Set(p.prompts.filter((x) => typeof x === "string" && x))]
      : [],
    selection: normalizeSelection(p.selection ?? selectionFromLegacySections(p.sections)),
    anchors: normalizeAnchors(p.anchors),
    own: ap === null,
  };
}

/** 这条预设有没有为该 Agent 预设单独存过内容。 */
export function hasVariant(preset, agentPresetId) {
  const ap = typeof agentPresetId === "string" && agentPresetId ? agentPresetId : "";
  if (!ap) return false;
  const table = preset?.byAgentPreset;
  return !!(table && typeof table === "object" && table[ap]);
}

/**
 * 写入某一份变体，返回**新的预设对象**（不改原对象）。
 *
 * `agentPresetId` 为 null / 空 → 写通用（顶层字段）。
 *
 * @param {object} preset
 * @param {string|null} agentPresetId
 * @param {{prompts?: string[], selection?: object}} content
 */
export function setVariant(preset, agentPresetId, content) {
  const base = preset && typeof preset === "object" ? preset : {};
  const next = normalizePreset(base) ?? {
    name: "",
    prompts: [],
    selection: normalizeSelection(null),
    byAgentPreset: {},
    createdAt: "",
    note: "",
  };
  const ap = typeof agentPresetId === "string" && agentPresetId ? agentPresetId : null;
  if (ap && (!isSafeKey(ap) || ap.length > MAX_AGENT_PRESET_ID)) {
    throw new Error(`Agent 预设 id 不合法：${JSON.stringify(agentPresetId)}`);
  }
  const prior = ap ? variantOf(base, ap) : { prompts: next.prompts, selection: next.selection, anchors: next.anchors };
  const merged = normalizeVariant({
    prompts: content && "prompts" in content ? content.prompts : prior.prompts,
    selection: content && "selection" in content ? content.selection : prior.selection,
    anchors: content && "anchors" in content ? content.anchors : prior.anchors,
  });
  if (ap === null) {
    next.prompts = merged.prompts;
    next.selection = merged.selection;
    next.anchors = merged.anchors;
  } else {
    next.byAgentPreset = { ...next.byAgentPreset, [ap]: merged };
  }
  return next;
}

/** 删掉某一份变体（回到通用兜底）。 */
export function removeVariant(preset, agentPresetId) {
  const next = normalizePreset(preset);
  if (!next) return null;
  const ap = typeof agentPresetId === "string" && agentPresetId ? agentPresetId : "";
  if (!ap || !next.byAgentPreset[ap]) return next;
  delete next.byAgentPreset[ap];
  return next;
}

/**
 * 把某个 Agent 预设变体里的提示词引用从 fromId 换成 toId。
 *
 * 用途：在某个 Agent 预设下编辑一条通用提示词时，服务端会复制出一条
 * 「该预设专用」的条目；当前预设的清单必须跟着换过去，否则它仍然引用
 * 原来那条共享条目。锚点也要一起搬。
 */
export function replacePromptInVariant(preset, agentPresetId, fromId, toId) {
  if (!fromId || !toId || fromId === toId) return preset;
  if (
    typeof agentPresetId === "string" &&
    agentPresetId &&
    (!isSafeKey(agentPresetId) || agentPresetId.length > MAX_AGENT_PRESET_ID)
  ) {
    return preset;
  }
  const variant = variantOf(preset, agentPresetId);
  if (!variant.prompts.includes(fromId)) return preset;
  const prompts = [...new Set(variant.prompts.map((id) => (id === fromId ? toId : id)))];
  const anchors = { ...variant.anchors };
  if (Object.prototype.hasOwnProperty.call(anchors, fromId)) {
    anchors[toId] = anchors[fromId];
    delete anchors[fromId];
  }
  return setVariant(preset, agentPresetId, { prompts, anchors });
}

/** 通用这份内容是不是空的。 */
function isEmptyContent(content) {
  const sel = normalizeSelection(content?.selection);
  return (
    (!Array.isArray(content?.prompts) || content.prompts.length === 0) &&
    sel.listed.length === 0 &&
    sel.excluded.length === 0 &&
    Object.keys(sel.sections ?? {}).length === 0
  );
}

/** 这条预设（含所有变体）是不是完全没有内容 —— 用来判断「等同原生」。 */
export function isPresetEmpty(preset) {
  if (!preset || typeof preset !== "object") return true;
  if (!isEmptyContent(preset)) return false;
  const table = preset.byAgentPreset && typeof preset.byAgentPreset === "object" ? preset.byAgentPreset : {};
  for (const value of Object.values(table)) {
    if (!isEmptyContent(value)) return false;
  }
  return true;
}

/** 这条预设配了几个 Agent 预设的独立变体。 */
export function variantCount(preset) {
  const table = preset?.byAgentPreset;
  return table && typeof table === "object" ? Object.keys(table).length : 0;
}

/**
 * 内容签名（只算一份内容，不算预设名）。
 *
 * ⚠️ 跟 `presetSignature` 分开：那个算的是「通用」这一份，
 *    加了变体之后判断「两条预设是否等价」必须把所有变体算进去，
 *    否则「只差一个 Agent 预设变体」的两条会被误判成同一个。
 */
export function contentSignature(content) {
  const src = content && typeof content === "object" ? content : {};
  const sel = normalizeSelection(src.selection ?? selectionFromLegacySections(src.sections));
  return JSON.stringify({
    p: [...new Set((Array.isArray(src.prompts) ? src.prompts : []).filter(Boolean))].sort(),
    a: Object.entries(normalizeAnchors(src.anchors)).sort(),
    listed: [...sel.listed].sort(),
    excluded: [...sel.excluded].sort(),
    sections: Object.entries(sel.sections)
      .map(([k, v]) => `${k}:${String(v?.text ?? "")}`)
      .sort(),
  });
}

/** 整条预设（通用 + 所有变体）的签名。 */
export function fullPresetSignature(preset) {
  const p = preset && typeof preset === "object" ? preset : {};
  const table = p.byAgentPreset && typeof p.byAgentPreset === "object" ? p.byAgentPreset : {};
  const variants = Object.entries(table)
    .map(([id, value]) => `${id}=${contentSignature(value)}`)
    .sort();
  return JSON.stringify({ generic: contentSignature(p), variants });
}

/**
 * 从名字生成一个稳定的 id。
 *
 * 保留中文 —— 用户的预设名多半是中文，转成拼音或哈希反而不好认。
 * 只把明显不适合做键的字符换掉。
 */
export function presetId(name, taken = []) {
  const base =
    String(name ?? "")
      .trim()
      .replace(/[\s/\\:*?"<>|]+/g, "-") // 空格和文件系统敏感字符
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_ID) || "preset";
  const used = new Set(Array.isArray(taken) ? taken : []);
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/** 校验单条预设。不合法返回 null（调用方当作"没这条"）。 */
export function normalizePreset(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  const out = {
    name,
    // ⚠️ 这里原来还有 `scope: "global"|"session"`，现在**删掉了** ——
    //    预设不再自带作用范围，挂在哪层由 `assignments` / `global.presetId`
    //    决定。老数据里那个字段读的时候直接忽略（normalize 不往外带）。
    /** 要注入的自设提示词 id（有序，去重） */
    prompts: Array.isArray(raw.prompts)
      ? [...new Set(raw.prompts.filter((x) => typeof x === "string" && x))]
      : [],
    /** 系统提示词 tag 清单；改写正文由 state.sectionOverrides 唯一保存。 */
    selection: normalizeSelection(raw.selection ?? selectionFromLegacySections(raw.sections)),
    /** 按 Agent 预设分开的内容；没有 = 全部沿用上面的「通用」。 */
    byAgentPreset: normalizeByAgentPreset(raw.byAgentPreset),
    /** 通用那一份的锚点（提示词插入位置）。 */
    anchors: normalizeAnchors(raw.anchors),
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    /** 用户自己写的说明，可选 */
    note: typeof raw.note === "string" ? raw.note : "",
  };
  // 旧插件代码可能直接读取 preset.sections。保留一个不可枚举的只读视图，
  // 这样旧状态/API 调用可以平滑升级，但 JSON 持久化不会再写第二份正文。
  Object.defineProperty(out, "sections", {
    enumerable: false,
    configurable: true,
    get() {
      return legacySectionsView(out.selection);
    },
  });
  return out;
}

/** 校验整张预设表。坏记录丢掉，不拖垮其他预设。 */
export function normalizePresets(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, value] of safeEntries(raw)) {
    const norm = normalizePreset(value);
    if (norm !== null) setOwnKey(out, id, norm);
  }
  return out;
}

/**
 * 把**老模型**的 `sections` 表转成新模型的勾选清单。
 *
 * ⚠️ 两个动作的译法：
 *
 *     `replace`  →  进 `listed`（用户勾了它）+ 正文进 `sections`
 *     `disable`  →  进 `excluded`（新模型里「关闭」就是不勾，没有单独的动作）
 *
 *     `known` 留空 —— 老数据里没记过「当时有哪些段」，所以第一次比对会把
 *     当前的段全报成「新段」。这是可接受的：用户会看到一次提示，
 *     之后 `known` 就被写上了。
 *
 * @param {object} sections  老模型的段落表
 * @returns {object} 新模型的清单
 */
function selectionFromLegacySections(sections) {
  const out = { listed: [], excluded: [], sections: {}, known: [] };
  if (!sections || typeof sections !== "object" || Array.isArray(sections)) return out;
  for (const [name, ov] of Object.entries(sections)) {
    if (typeof name !== "string" || !name || !ov || typeof ov !== "object") continue;
    if (ov.action === "disable") {
      out.excluded.push(name);
      continue;
    }
    out.listed.push(name);
    out.sections[name] = { ...ov, text: typeof ov.text === "string" ? ov.text : "" };
  }
  return out;
}

/** 仅供旧调用方读取的兼容视图；不会参与持久化或签名。 */
function legacySectionsView(selection) {
  const sel = normalizeSelection(selection);
  const out = {};
  for (const name of sel.excluded) out[name] = { action: "disable", text: "" };
  for (const [name, ov] of Object.entries(sel.sections)) {
    out[name] = { action: "replace", ...ov };
  }
  return out;
}

/**
 * 从当前状态采一份快照。
 *
 * @param {object} args
 * @param {string} args.name
 * @param {string[]} args.prompts   要挂的自设提示词 id
 * @param {object} args.sections    改了哪几段（没有的段 = 原生）
 * @param {string} [args.note]
 * @param {string} [args.now]       注入时间戳（测试用，默认取当前时间）
 */
export function capturePreset({ name, prompts, sections, selection, byAgentPreset, anchors, note = "", now }) {
  return normalizePreset({
    name: String(name ?? "").trim(),
    prompts: [...new Set((Array.isArray(prompts) ? prompts : []).filter((x) => typeof x === "string" && x))],
    selection: normalizeSelection(selection ?? selectionFromLegacySections(sections)),
    byAgentPreset: normalizeByAgentPreset(byAgentPreset),
    anchors: normalizeAnchors(anchors),
    createdAt: now ?? new Date().toISOString(),
    note: String(note ?? ""),
  });
}

/**
 * 算出「应用这条预设」要写什么。
 *
 * ⚠️ **返回的是完整值，不是增量** —— 应用 = 覆盖。
 *    见文件头「应用预设是覆盖不是合并」。
 *
 * ⚠️ 不再返回 `scope` —— 预设不带作用范围了，写去哪层由调用方决定。
 *
 * @param {object} preset  已 normalize 的预设
 * @returns {{ prompts: string[], selection: object }}
 */
export function planApply(preset) {
  if (!preset || typeof preset !== "object") {
    return { prompts: [], sections: {} };
  }
  const out = {
    prompts: [...(preset.prompts ?? [])],
    selection: normalizeSelection(preset.selection),
  };
  out.sections = legacySectionsView(out.selection);
  return out;
}

/**
 * 预设的「签名」：用来判断两个预设内容是否相同。
 *
 * 用途：界面上标出「当前状态 = 某个预设」 —— 应用完预设之后要能看出来
 * 现在正处在哪个预设上（不然用户不知道自己在哪）。
 */
export function presetSignature(input) {
  // ⚠️ **不能直接解构参数** —— `presetSignature(null)` 会抛
  //    `Cannot destructure property 'prompts' of 'object null'`（测试逮到的）。
  return contentSignature(input);
}

/**
 * 找出当前状态**正好等于**哪条预设。
 *
 * 应用完预设之后界面上要能显示「当前：写代码」—— 否则用户不知道自己在哪。
 * 找不到（手改过）就返回 null，界面显示「已改动」。
 */
export function matchPreset(current, presets) {
  const table = presets && typeof presets === "object" ? presets : {};
  const target = presetSignature(current);
  for (const [id, preset] of Object.entries(table)) {
    if (presetSignature(preset) === target) return { id, name: preset.name };
  }
  return null;
}

/**
 * 给界面用的一句话摘要。
 * @param {object} preset
 */
export function summarizePreset(preset) {
  const parts = [];
  const contents = [preset, ...Object.values(preset?.byAgentPreset ?? {})];
  const promptIds = new Set();
  const sectionNames = new Set();
  for (const one of contents) {
    const sel = normalizeSelection(one?.selection ?? selectionFromLegacySections(one?.sections));
    for (const name of sel.listed) sectionNames.add(name);
    for (const name of sel.excluded) sectionNames.add(name);
    for (const id of Array.isArray(one?.prompts) ? one.prompts : []) promptIds.add(id);
  }
  if (sectionNames.size > 0) parts.push(`改 ${sectionNames.size} 段`);
  if (promptIds.size > 0) parts.push(`自设 ${promptIds.size} 条`);
  const n = variantCount(preset);
  if (n > 0) parts.push(`${n} 个 Agent 预设`);
  return parts.join(" · ");
}

// ═══════════════════════════════════════════════════════════════════════════
// 会话该用哪个预设
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 算出一个会话**实际**该用哪条预设。
 *
 * 三种情形：
 *
 *   ① `assignments[sessionId]` 有值  → 用那条（显式指定，最高优先）
 *   ② 没有，且全局注入开着          → 用 `global.presetId`（跟随全局）
 *   ③ 其余                          → null（系统提示词原样，什么都不挂）
 *
 * ⚠️ **全局注入关掉时，情形 ② 不成立** —— 那是「全局这一层整体停用」，
 *    不是「新会话不自动吃」。所以关掉之后**谁都跟随不了全局**，
 *    会话只能选一条具体预设，或者什么都不挂。
 *    （用户明确选了 A：关掉 = 全局注入这件事整体停用。）
 *
 * @param {object} args
 * @param {string} args.sessionId
 * @param {object} args.assignments  { sessionId: presetId | null }
 * @param {object} args.global       { enabled: boolean, presetId: string | null }
 * @param {object} args.presets      { id: preset }
 * @returns {{ id: string|null, preset: object|null, source: "session"|"global"|"none" }}
 */
export function presetForSession({ sessionId, assignments, global, presets }) {
  const table = presets && typeof presets === "object" ? presets : {};
  const map = assignments && typeof assignments === "object" ? assignments : {};
  const g = global && typeof global === "object" ? global : {};

  const lookupKey = (value) => String(value ?? "").replace(/^session-/i, "").toLowerCase();
  const sameSession = (a, b) => {
    if (a === b) return true;
    const ka = lookupKey(a);
    return ka !== "" && ka === lookupKey(b);
  };
  let hasOwn = false;
  let own;
  if (Object.prototype.hasOwnProperty.call(map, sessionId)) {
    hasOwn = true;
    own = map[sessionId];
  } else {
    for (const [key, value] of Object.entries(map)) {
      if (!sameSession(key, sessionId)) continue;
      hasOwn = true;
      own = value;
      break;
    }
  }
  if (hasOwn) {
    if (typeof own === "string" && own && Object.prototype.hasOwnProperty.call(table, own)) {
      return { id: own, preset: table[own], source: "session" };
    }
    // ⚠️ `own === null`（显式「什么都不挂」）或指向已不存在的预设 ——
    //    都不该再退回去跟随全局。只有「这个会话压根没记录」才允许跟随。
    return { id: null, preset: null, source: "none" };
  }

  if (g.enabled === true && typeof g.presetId === "string" && table[g.presetId]) {
    return { id: g.presetId, preset: table[g.presetId], source: "global" };
  }
  return { id: null, preset: null, source: "none" };
}

/**
 * 一个预设该显示成什么（会话页标签）。
 *
 * 用户的四个场景：
 *
 *   · 有个人提示词        → **预设名**（场景 ③④）
 *   · 没个人提示词、改了段 → 「系统提示词 · 改」（场景 ②）
 *   · 两样都没有          → 「系统提示词」（场景 ①）
 *
 * ⚠️ 判据是「个人提示词**非空**」而不是「改没改段落」——
 *    场景 ③ 说得很清楚：只用个人提示词组合时显示预设名。
 *
 * @param {object} preset
 * @returns {string}
 */
export function presetLabel(preset) {
  const p = preset && typeof preset === "object" ? preset : null;
  if (!p) return "系统提示词";
  const prompts = Array.isArray(p.prompts) ? p.prompts : [];
  if (prompts.length > 0) return String(p.name ?? "") || "（无名预设）";
  const n = new Set([
    ...(Array.isArray(p.selection?.listed) ? p.selection.listed : []),
    ...(Array.isArray(p.selection?.excluded) ? p.selection.excluded : []),
    ...Object.keys(p.selection?.sections ?? {}),
  ]).size;
  return n > 0 ? "系统提示词 · 改" : "系统提示词";
}

/**
 * 归一化全局那份配置。
 *
 * ⚠️ **老数据的默认值是「开」** —— 老版本的状态文件里写的是 `enabled`，而
 *    `readState` 的判据是 `parsed?.enabled !== false`，也就是**不写这个字段 = 开着**。
 *    升级时如果在这里默认成 `false`，用户的全局注入会**凭空被关掉**。
 *    所以调用方要按「!== false」的语义传 `legacy.switchEnabled`（见 index.js）。
 *
 * @param {object} raw
 * @param {object} legacy  { switchEnabled, defaults, sectionOverrides, presets }
 */
export function normalizeGlobal(raw, legacy = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {
    enabled: src.enabled === true,
    presetId: typeof src.presetId === "string" && src.presetId ? src.presetId : null,
  };
  // 老数据：没有 `global` 这个键（那时候是「开关 + defaults[]」两个独立的东西）
  if (!raw || typeof raw !== "object") {
    out.enabled = legacy.switchEnabled === true;
    // ⚠️ **不管开着还是关着都要迁** —— 这里原来是 `if (out.enabled && ...)`，
    //    那样「开关关着但 defaults 里有东西」的用户升级后**配置凭空没了**
    //    （演练真实状态文件时发现的）。
    //
    //    取舍：迁移是**保住配置**，不是替用户决定要不要开。
    //    `enabled` 照原位保留（关着就还是关着），预设建出来挂在那儿 ——
    //    用户打开开关就能用，不打开也不影响。
    if (legacy.presets && typeof legacy.presets === "object") {
      const found = matchPreset(
        { prompts: legacy.defaults, sections: legacy.sectionOverrides },
        legacy.presets,
      );
      out.presetId = found ? found.id : null;
    }
  }
  return out;
}

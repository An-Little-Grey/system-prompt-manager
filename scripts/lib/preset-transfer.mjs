// 预设的 Markdown 交换格式（导出 / 导入）。
//
// 为什么用 Markdown + 一个 JSON 代码块：人可以直接打开看、可以进版本库、
// 复制给别人也不丢信息。JSON 块是**纯数据** —— 导入时只做 JSON.parse 与
// 字段校验，不执行 Markdown、不跑任何命令、不碰文件系统。
//
// ═══ 三个版本 ═══
//
//   version 1  上游 dsh-prompt-easymanager 0.4.0 的格式：
//              preset = { name, note, selection, prompts[], sectionOverrides{} }
//              （只有「通用」层，没有锚点、没有按 Agent 预设的变体）
//
//   version 2  本插件扩展：在 v1 之上多两个字段
//              · preset.anchors        —— 个人提示词插在哪个原生段之后
//              · preset.byAgentPreset  —— 按 Agent 预设的变体表
//
//   version 3  本插件 0.9.2 扩展：在 v2 之上多一个字段
//              · preset.sectionOverridesByAgentPreset —— 按 Agent 预设独立的改写正文
//              （v2 只带「通用」那份 sectionOverrides，在某个 Agent 预设下
//               单独改过的正文会丢；独立空表也代表「这个预设不用通用改写」）
//
// 读：**1、2、3 都收**（老包能直接导进本插件）。
// 写：一律写 3 —— 数据模型里有按 Agent 预设独立的改写正文，写成 v2 会把它
//     整块**静默丢掉**（导入方只拿到通用那份），那是数据丢失，不能默认干。
//     只认 v1/v2 的旧版本读到 v3 会明确报「不支持的预设格式」，而不是装错。
import { normalizeSelection } from "./prompt-selection.mjs";

const MAX_BYTES = 1024 * 1024;
const BEGIN = "```json dsh-prompt-preset";
const END = "```";
const FORMAT = "dsh-prompt-preset";
const EXPORT_VERSION = 3;

function clean(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function isRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function anchorsOf(raw) {
  if (!isRecord(raw)) return {};
  const out = {};
  for (const [promptId, after] of Object.entries(raw)) {
    if (typeof promptId === "string" && promptId && typeof after === "string" && after) {
      out[promptId] = after;
    }
  }
  return out;
}

/**
 * 一条提示词 → 交换格式里的条目。
 * `after` 是这条提示词在库里的默认插入位置（预设自己的锚点在 preset.anchors 里）。
 */
function promptPayload(p) {
  return {
    id: clean(p.id),
    name: clean(p.name, clean(p.id)),
    description: clean(p.description),
    mode: p.mode === "none" ? "none" : "append",
    text: clean(p.text),
    ...(typeof p.agentPreset === "string" && p.agentPreset ? { agentPreset: p.agentPreset } : {}),
    ...(typeof p.after === "string" && p.after ? { after: p.after } : {}),
  };
}

/** 改写正文表 → 交换格式（统一补上 action: "replace"）。 */
function overridesPayload(raw) {
  return Object.fromEntries(
    Object.entries(raw || {})
      .filter(([, v]) => isRecord(v))
      .map(([name, v]) => [
        name,
        {
          action: "replace",
          text: clean(v.text),
          original: clean(v.original),
          originalHash: clean(v.originalHash),
          savedAt: clean(v.savedAt),
          acceptedDrift: v.acceptedDrift === true,
        },
      ]),
  );
}

/** 校验并归一化一张改写正文表（保留 action，否则写盘时会被当作坏记录丢掉）。 */
function parseOverrides(raw, where) {
  const out = {};
  for (const [name, override] of Object.entries(raw || {})) {
    if (!name || !isRecord(override) || typeof override.text !== "string") {
      throw new Error(`${where}「${name || "未命名"}」格式不正确`);
    }
    out[name] = {
      action: "replace",
      text: override.text,
      original: clean(override.original),
      originalHash: clean(override.originalHash),
      savedAt: clean(override.savedAt),
      acceptedDrift: override.acceptedDrift === true,
    };
  }
  return out;
}

/**
 * @param {object} args
 * @param {object} args.preset            已 normalize 的预设（prompts/selection/anchors/byAgentPreset）
 * @param {Array}  args.prompts           上面所有 id 在库里的条目（含 text）
 * @param {object} args.sectionOverrides  { 段名: { text, original, originalHash, savedAt } }
 * @param {object} [args.sectionOverridesByAgentPreset] { Agent 预设 id: 改写正文表 }
 * @param {string} [args.dshVersion]
 */
export function serializePresetBundle({
  preset,
  prompts = [],
  sectionOverrides = {},
  sectionOverridesByAgentPreset = {},
  dshVersion = null,
}) {
  if (!preset || typeof preset !== "object") throw new Error("缺少预设");
  const selection = normalizeSelection(preset.selection);
  const variants = {};
  for (const [agentPreset, variant] of Object.entries(isRecord(preset.byAgentPreset) ? preset.byAgentPreset : {})) {
    if (!isRecord(variant)) continue;
    variants[agentPreset] = {
      prompts: Array.isArray(variant.prompts) ? variant.prompts.filter((x) => typeof x === "string") : [],
      selection: normalizeSelection(variant.selection),
      anchors: anchorsOf(variant.anchors),
    };
  }
  const scopedOverrides = {};
  for (const [agentPreset, table] of Object.entries(
    isRecord(sectionOverridesByAgentPreset) ? sectionOverridesByAgentPreset : {},
  )) {
    if (!agentPreset || !isRecord(table)) continue;
    scopedOverrides[agentPreset] = overridesPayload(table);
  }
  const payload = {
    format: FORMAT,
    version: EXPORT_VERSION,
    dshVersion: dshVersion || null,
    preset: {
      name: clean(preset.name, "未命名预设"),
      note: clean(preset.note),
      selection,
      anchors: anchorsOf(preset.anchors),
      // 「通用」层挂哪几条 —— v1 没有这个字段（v1 里 preset.prompts 就是预设挂的全部），
      // 我们的变体各自有自己的清单，所以必须单独写一份，否则导入方只能猜。
      genericPromptIds: (Array.isArray(preset.prompts) ? preset.prompts : []).filter((x) => typeof x === "string"),
      prompts: (Array.isArray(prompts) ? prompts : []).filter(Boolean).map(promptPayload),
      byAgentPreset: variants,
      sectionOverrides: overridesPayload(sectionOverrides),
      sectionOverridesByAgentPreset: scopedOverrides,
    },
  };
  const variantNames = Object.keys(variants);
  const scopedNames = Object.keys(scopedOverrides);
  return [
    "---",
    `format: ${FORMAT}`,
    `version: ${EXPORT_VERSION}`,
    `name: ${payload.preset.name}`,
    "---",
    "",
    `# ${payload.preset.name}`,
    "",
    "这是 DSH 提示词管理器导出的预设包。导入后不会自动启用。",
    "",
    "## 包含内容",
    "",
    "- 个人提示词正文与元数据",
    "- 系统提示词改写正文",
    "- 预设中的注入 tag 选择",
    ...(variantNames.length > 0
      ? [`- 按 Agent 预设单独配置的变体：${variantNames.join("、")}`, "- 个人提示词的插入位置（锚点）"]
      : []),
    ...(scopedNames.length > 0
      ? [`- 按 Agent 预设独立的改写正文：${scopedNames.join("、")}`]
      : []),
    "",
    BEGIN,
    JSON.stringify(payload, null, 2),
    END,
    "",
  ].join("\n");
}

/** 校验 v1 / v2 / v3 的 preset 载荷，返回归一化后的对象（不做合并，只做形状检查）。 */
function normalizeIncoming(p) {
  if (!isRecord(p)) throw new Error("预设内容缺失");
  if (!Array.isArray(p.prompts)) throw new Error("预设内容缺失");
  if (!isRecord(p.selection)) throw new Error("预设缺少 tag 选择");
  if (p.sectionOverrides !== undefined && !isRecord(p.sectionOverrides)) {
    throw new Error("系统提示词改写格式不正确");
  }
  if (p.anchors !== undefined && !isRecord(p.anchors)) throw new Error("插入位置格式不正确");
  if (p.byAgentPreset !== undefined && !isRecord(p.byAgentPreset)) {
    throw new Error("按 Agent 预设的变体格式不正确");
  }
  if (
    p.sectionOverridesByAgentPreset !== undefined &&
    !isRecord(p.sectionOverridesByAgentPreset)
  ) {
    throw new Error("按 Agent 预设的改写正文格式不正确");
  }

  const ids = new Set();
  const prompts = p.prompts.map((prompt) => {
    if (!isRecord(prompt) || typeof prompt.id !== "string" || !prompt.id.trim()) {
      throw new Error("预设中的个人提示词缺少 id");
    }
    if (ids.has(prompt.id)) throw new Error(`预设中的个人提示词 id 重复：${prompt.id}`);
    ids.add(prompt.id);
    if (typeof prompt.text !== "string") throw new Error(`个人提示词「${prompt.id}」缺少正文`);
    if (prompt.mode !== undefined && prompt.mode !== "none" && prompt.mode !== "append") {
      throw new Error(`个人提示词「${prompt.id}」的 mode 不认识：${JSON.stringify(prompt.mode)}`);
    }
    if (prompt.agentPreset !== undefined && typeof prompt.agentPreset !== "string") {
      throw new Error(`个人提示词「${prompt.id}」的 agentPreset 格式不正确`);
    }
    return {
      id: prompt.id,
      name: clean(prompt.name, prompt.id),
      description: clean(prompt.description),
      mode: prompt.mode === "none" ? "none" : "append",
      text: prompt.text,
      agentPreset:
        typeof prompt.agentPreset === "string" && prompt.agentPreset.trim()
          ? prompt.agentPreset.trim()
          : null,
      after: clean(prompt.after) || "__end__",
    };
  });

  const sectionOverrides = parseOverrides(p.sectionOverrides, "系统提示词改写");

  const sectionOverridesByAgentPreset = {};
  for (const [agentPreset, table] of Object.entries(p.sectionOverridesByAgentPreset || {})) {
    if (!agentPreset || !isRecord(table)) {
      throw new Error(`Agent 预设「${agentPreset || "未命名"}」的改写正文格式不正确`);
    }
    sectionOverridesByAgentPreset[agentPreset] = parseOverrides(
      table,
      `Agent 预设「${agentPreset}」的系统提示词改写`,
    );
  }

  const byAgentPreset = {};
  for (const [agentPreset, variant] of Object.entries(p.byAgentPreset || {})) {
    if (!isRecord(variant)) throw new Error(`Agent 预设「${agentPreset}」的变体格式不正确`);
    const variantPrompts = Array.isArray(variant.prompts) ? variant.prompts : [];
    for (const id of variantPrompts) {
      if (typeof id !== "string" || !ids.has(id)) {
        throw new Error(`Agent 预设「${agentPreset}」引用了包里没有的提示词：${JSON.stringify(id)}`);
      }
    }
    if (variant.selection !== undefined && !isRecord(variant.selection)) {
      throw new Error(`Agent 预设「${agentPreset}」的 tag 选择格式不正确`);
    }
    byAgentPreset[agentPreset] = {
      prompts: variantPrompts,
      selection: variant.selection ?? { listed: [], excluded: [], sections: {}, known: [] },
      anchors: anchorsOf(variant.anchors),
    };
  }

  // 通用层挂哪些：
  //   v2 → preset.genericPromptIds
  //   v1 → 上游语义：preset.prompts 就是预设挂的全部
  let genericPrompts;
  if (Array.isArray(p.genericPromptIds)) {
    genericPrompts = p.genericPromptIds.filter((id) => {
      if (typeof id !== "string" || !ids.has(id)) {
        throw new Error(`通用层引用了包里没有的提示词：${JSON.stringify(id)}`);
      }
      return true;
    });
  } else {
    genericPrompts = prompts.map((prompt) => prompt.id);
  }

  return {
    name: clean(p.name, "未命名预设") || "未命名预设",
    note: clean(p.note),
    selection: p.selection,
    anchors: anchorsOf(p.anchors),
    genericPrompts,
    prompts,
    byAgentPreset,
    sectionOverrides,
    sectionOverridesByAgentPreset,
  };
}

/**
 * 解析 Markdown 预设包。
 * @returns {{format: string, version: number, dshVersion: string|null, preset: object}}
 */
export function parsePresetBundle(markdown) {
  const text = typeof markdown === "string" ? markdown : "";
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error("文件太大（最大 1 MB）");
  const start = text.indexOf(BEGIN);
  if (start < 0) throw new Error("不是 dsh 提示词预设文件");
  const bodyStart = start + BEGIN.length;
  const end = text.indexOf("\n" + END, bodyStart);
  if (end < 0) throw new Error("预设文件内容不完整");
  let data;
  try {
    data = JSON.parse(text.slice(bodyStart, end).trim());
  } catch {
    throw new Error("预设数据不是合法格式");
  }
  if (data?.format !== FORMAT) throw new Error("不支持的预设格式");
  if (data.version !== 1 && data.version !== 2 && data.version !== 3) {
    throw new Error(`不支持的预设格式版本：${JSON.stringify(data.version)}`);
  }
  return {
    format: FORMAT,
    version: data.version,
    dshVersion: typeof data.dshVersion === "string" && data.dshVersion ? data.dshVersion : null,
    preset: normalizeIncoming(data.preset),
  };
}

export { MAX_BYTES, EXPORT_VERSION };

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
import { PROMPT_ID_RE } from "./prompt-library.mjs";
import { isSafeKey, setOwnKey } from "./safe-keys.mjs";

const MAX_BYTES = 1024 * 1024;
const BEGIN = "```json dsh-prompt-preset";
const END = "```";
const FORMAT = "dsh-prompt-preset";
const EXPORT_VERSION = 3;
const MAX_AGENT_PRESET_ID = 80;
const MAX_PROMPT_ID = 120;

function clean(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function isRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function anchorsOf(raw, allowedIds = null) {
  if (!isRecord(raw)) return {};
  const out = {};
  for (const [promptId, after] of Object.entries(raw)) {
    if (!isSafeKey(promptId) || typeof after !== "string" || !after) continue;
    if (allowedIds && !allowedIds.has(promptId)) continue;
    setOwnKey(out, promptId, after);
  }
  return out;
}

function agentPresetKey(raw, where = "Agent 预设") {
  if (typeof raw !== "string") throw new Error(`${where}的 id 必须是字符串`);
  const id = raw.trim();
  if (!id) throw new Error(`${where}的 id 不能为空`);
  if (!isSafeKey(id)) throw new Error(`${where}的 id 不合法：${JSON.stringify(id)}`);
  if (id.length > MAX_AGENT_PRESET_ID) {
    throw new Error(`${where}的 id 太长（最多 ${MAX_AGENT_PRESET_ID} 个字符）`);
  }
  return id;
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
          action: v.action === "disable" ? "disable" : "replace",
          text: clean(v.text),
          original: clean(v.original),
          originalHash: clean(v.originalHash),
          savedAt: clean(v.savedAt),
          acceptedDrift: v.acceptedDrift === true,
        },
      ]),
  );
}

/**
 * 校验并归一化一张改写正文表（保留 action，否则写盘时会被当作坏记录丢掉）。
 * 旧包里 `action: "disable"` 的条目由调用方转成「排除该段」，不留在正文表里。
 */
function parseOverrides(raw, where) {
  const table = {};
  const disabled = [];
  if (raw === undefined || raw === null) return { table, disabled };
  if (!isRecord(raw)) throw new Error(`${where}格式不正确`);
  for (const [name, override] of Object.entries(raw)) {
    if (!isSafeKey(name)) throw new Error(`${where}里有不合法的段落名：${JSON.stringify(name)}`);
    if (!isRecord(override)) throw new Error(`${where}「${name}」格式不正确`);
    const action = override.action;
    if (action === "disable") {
      disabled.push(name);
      continue;
    }
    if (action !== undefined && action !== "replace") {
      throw new Error(`${where}「${name}」的 action 不认识：${JSON.stringify(action)}`);
    }
    if (typeof override.text !== "string") {
      throw new Error(`${where}「${name}」格式不正确`);
    }
    setOwnKey(table, name, {
      action: "replace",
      text: override.text,
      original: clean(override.original),
      originalHash: clean(override.originalHash),
      savedAt: clean(override.savedAt),
      acceptedDrift: override.acceptedDrift === true,
    });
  }
  return { table, disabled };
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

function withoutSections(raw) {
  const copy = { ...raw };
  delete copy.sections;
  return copy;
}

/**
 * 老包 / 手写包里可能把改写正文放在 selection.sections（旧数据模型）。
 * 新版只认共享改写表，这里把它抬进表里并转成 listed / excluded，避免写盘时被清掉。
 */
function absorbSelectionSections(rawSelection, table, listed, excluded, where) {
  if (!isRecord(rawSelection) || rawSelection.sections === undefined) return;
  if (!isRecord(rawSelection.sections)) {
    throw new Error(`${where}的段落正文格式不正确`);
  }
  for (const [name, ov] of Object.entries(rawSelection.sections)) {
    if (!isSafeKey(name)) throw new Error(`${where}里有不合法的段落名：${JSON.stringify(name)}`);
    if (!isRecord(ov)) continue;
    if (ov.action === "disable") {
      excluded.add(name);
      listed.delete(name);
      continue;
    }
    if (typeof ov.text !== "string") continue;
    listed.add(name);
    if (!Object.prototype.hasOwnProperty.call(table, name)) {
      setOwnKey(table, name, {
        action: "replace",
        text: ov.text,
        original: clean(ov.original),
        originalHash: clean(ov.originalHash),
        savedAt: clean(ov.savedAt),
        acceptedDrift: ov.acceptedDrift === true,
      });
    }
  }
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
    const id = prompt.id.trim();
    if (id.length > MAX_PROMPT_ID) {
      throw new Error(`预设中的个人提示词 id 太长（最多 ${MAX_PROMPT_ID} 个字符）：${id.slice(0, 30)}…`);
    }
    if (!PROMPT_ID_RE.test(id)) {
      throw new Error(`预设中的个人提示词 id 不合法（只允许字母数字 . _ -）：${id}`);
    }
    if (ids.has(id)) throw new Error(`预设中的个人提示词 id 重复：${id}`);
    ids.add(id);
    if (typeof prompt.text !== "string") throw new Error(`个人提示词「${id}」缺少正文`);
    if (prompt.mode !== undefined && prompt.mode !== "none" && prompt.mode !== "append") {
      throw new Error(`个人提示词「${id}」的 mode 不认识：${JSON.stringify(prompt.mode)}`);
    }
    if (prompt.agentPreset !== undefined && typeof prompt.agentPreset !== "string") {
      throw new Error(`个人提示词「${id}」的 agentPreset 格式不正确`);
    }
    if (prompt.after !== undefined && typeof prompt.after !== "string") {
      throw new Error(`个人提示词「${id}」的 after 格式不正确`);
    }
    const rawOwner = typeof prompt.agentPreset === "string" ? prompt.agentPreset.trim() : "";
    return {
      id,
      name: clean(prompt.name, id),
      description: clean(prompt.description),
      mode: prompt.mode === "none" ? "none" : "append",
      text: prompt.text,
      agentPreset: rawOwner
        ? agentPresetKey(rawOwner, `个人提示词「${id}」的 Agent 预设`)
        : null,
      after: clean(prompt.after) || "__end__",
    };
  });

  const parsedShared = parseOverrides(p.sectionOverrides, "系统提示词改写");
  const sectionOverrides = parsedShared.table;
  const selectionBase = normalizeSelection(withoutSections(p.selection));
  const listed = new Set(selectionBase.listed);
  const excluded = new Set(selectionBase.excluded);
  absorbSelectionSections(p.selection, sectionOverrides, listed, excluded, "通用层");
  for (const name of parsedShared.disabled) {
    excluded.add(name);
    listed.delete(name);
    delete sectionOverrides[name];
  }

  // 通用层挂哪些：
  //   v2 → preset.genericPromptIds
  //   v1 → 上游语义：preset.prompts 就是预设挂的全部
  if (p.genericPromptIds !== undefined && !Array.isArray(p.genericPromptIds)) {
    throw new Error("通用层的提示词清单格式不正确");
  }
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

  /** agentPreset -> { prompts, listed, excluded, known, anchors } */
  const pendingVariants = {};
  for (const [rawAgentPreset, variant] of Object.entries(p.byAgentPreset || {})) {
    const agentPreset = agentPresetKey(rawAgentPreset);
    if (!isRecord(variant)) throw new Error(`Agent 预设「${agentPreset}」的变体格式不正确`);
    if (variant.prompts !== undefined && !Array.isArray(variant.prompts)) {
      throw new Error(`Agent 预设「${agentPreset}」的提示词清单格式不正确`);
    }
    const variantPrompts = Array.isArray(variant.prompts) ? variant.prompts : [];
    for (const id of variantPrompts) {
      if (typeof id !== "string" || !ids.has(id)) {
        throw new Error(`Agent 预设「${agentPreset}」引用了包里没有的提示词：${JSON.stringify(id)}`);
      }
    }
    if (variant.selection !== undefined && !isRecord(variant.selection)) {
      throw new Error(`Agent 预设「${agentPreset}」的 tag 选择格式不正确`);
    }
    if (variant.anchors !== undefined && !isRecord(variant.anchors)) {
      throw new Error(`Agent 预设「${agentPreset}」的插入位置格式不正确`);
    }
    const rawSelection = variant.selection ?? {};
    const baseSel = normalizeSelection(withoutSections(rawSelection));
    const vListed = new Set(baseSel.listed);
    const vExcluded = new Set(baseSel.excluded);
    absorbSelectionSections(
      rawSelection,
      sectionOverrides,
      vListed,
      vExcluded,
      `Agent 预设「${agentPreset}」`,
    );
    setOwnKey(pendingVariants, agentPreset, {
      prompts: variantPrompts,
      listed: vListed,
      excluded: vExcluded,
      known: baseSel.known,
      anchors: anchorsOf(variant.anchors, ids),
    });
  }

  const sectionOverridesByAgentPreset = {};
  const scopedDisabled = new Map();
  for (const [rawAgentPreset, rawTable] of Object.entries(p.sectionOverridesByAgentPreset || {})) {
    const agentPreset = agentPresetKey(rawAgentPreset);
    if (!isRecord(rawTable)) {
      throw new Error(`Agent 预设「${agentPreset}」的改写正文格式不正确`);
    }
    const parsed = parseOverrides(
      rawTable,
      `Agent 预设「${agentPreset}」的系统提示词改写`,
    );
    setOwnKey(sectionOverridesByAgentPreset, agentPreset, parsed.table);
    if (parsed.disabled.length > 0) scopedDisabled.set(agentPreset, parsed.disabled);
  }

  // 旧的 disable 改写：转成对应层的 excluded。
  // 某 Agent 预设没有独立变体时，先按通用内容复制一份再排除（跟界面第一次编辑一样）。
  for (const [agentPreset, names] of scopedDisabled) {
    let variant = pendingVariants[agentPreset];
    if (!variant) {
      variant = {
        prompts: [...genericPrompts],
        listed: new Set(selectionBase.listed),
        excluded: new Set(selectionBase.excluded),
        known: [...selectionBase.known],
        anchors: anchorsOf(p.anchors, ids),
      };
      setOwnKey(pendingVariants, agentPreset, variant);
    }
    for (const name of names) {
      variant.excluded.add(name);
      variant.listed.delete(name);
    }
  }

  const byAgentPreset = {};
  for (const [agentPreset, variant] of Object.entries(pendingVariants)) {
    setOwnKey(byAgentPreset, agentPreset, {
      prompts: variant.prompts,
      selection: normalizeSelection({
        listed: [...variant.listed],
        excluded: [...variant.excluded],
        known: variant.known,
      }),
      anchors: variant.anchors,
    });
  }

  return {
    name: clean(p.name, "未命名预设") || "未命名预设",
    note: clean(p.note),
    selection: normalizeSelection({
      listed: [...listed],
      excluded: [...excluded],
      known: selectionBase.known,
    }),
    anchors: anchorsOf(p.anchors, ids),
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
  const text = (typeof markdown === "string" ? markdown : "").replace(/^\uFEFF/, "");
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error("文件太大（最大 1 MB）");
  // 容忍 BOM / CRLF / 围栏后多余空格 / 末尾没有换行；文件里若还有别的代码块，
  // 逐个候选尝试，取第一个格式对得上的。
  const candidates = [];
  let sawMarker = false;
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(BEGIN, cursor);
    if (start < 0) break;
    sawMarker = true;
    const after = text.slice(start + BEGIN.length);
    const newline = /^[ \t]*\r?\n/.exec(after);
    if (!newline) {
      cursor = start + BEGIN.length;
      continue;
    }
    const bodyStart = start + BEGIN.length + newline[0].length;
    const closeRe = /\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/g;
    closeRe.lastIndex = bodyStart;
    const close = closeRe.exec(text);
    if (!close) {
      cursor = bodyStart;
      continue;
    }
    candidates.push(text.slice(bodyStart, close.index).trim());
    cursor = close.index + close[0].length;
  }
  if (!sawMarker) throw new Error("不是 dsh 提示词预设文件");
  if (candidates.length === 0) throw new Error("预设文件内容不完整");

  let firstError = null;
  for (const jsonText of candidates) {
    let data;
    try {
      data = JSON.parse(jsonText);
    } catch {
      if (!firstError) firstError = new Error("预设数据不是合法格式");
      continue;
    }
    if (data?.format !== FORMAT) {
      if (!firstError) firstError = new Error("不支持的预设格式");
      continue;
    }
    if (data.version !== 1 && data.version !== 2 && data.version !== 3) {
      if (!firstError) {
        firstError = new Error(`不支持的预设格式版本：${JSON.stringify(data.version)}`);
      }
      continue;
    }
    try {
      return {
        format: FORMAT,
        version: data.version,
        dshVersion: typeof data.dshVersion === "string" && data.dshVersion ? data.dshVersion : null,
        preset: normalizeIncoming(data.preset),
      };
    } catch (err) {
      if (!firstError) firstError = err;
    }
  }
  throw firstError ?? new Error("预设文件内容不完整");
}

export { MAX_BYTES, EXPORT_VERSION };

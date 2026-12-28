// DSH host half: prompt library, preset state, session injection, and HTTP routes.
// Presets are the single source of truth for both personal prompts and section edits.

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  copyFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createSessionInjector } from "./scripts/lib/session-injection.mjs";
import {
  createPromptLibrary,
  createPromptStore,
  estimateTokens,
  mergePromptsIntoSections,
  escapeTemplateBraces,
  CATEGORIES,
} from "./scripts/lib/prompt-library.mjs";
import {
  normalizeOverrides,
  resolveOverrides,
  normalizeOverride,
  makeOverride,
  planOverrides,
  summarizePlan,
  OVERRIDE_ACTIONS,
  normalizeOverrideTables,
  effectiveSectionOverrides,
} from "./scripts/lib/section-overrides.mjs";
import {
  presetId,
  normalizePresets,
  capturePreset,
  normalizePreset,
  matchPreset,
  summarizePreset,
  normalizeGlobal,
  presetForSession,
  presetLabel,
  presetSignature,
  variantOf,
  hasVariant,
  setVariant,
  removeVariant,
  replacePromptInVariant,
  isPresetEmpty,
  fullPresetSignature,
  normalizeByAgentPreset,
} from "./scripts/lib/presets.mjs";
import { createAgentPresetReader } from "./scripts/lib/agent-presets.mjs";
import { findEmptySlots, SECTION_SLOTS } from "./scripts/lib/section-slots.mjs";
import { toInjectorState, normalizeSectionsInput, selectionFromSectionsInput } from "./scripts/lib/state-helpers.mjs";
import { createDiagnostics } from "./scripts/lib/diagnostics.mjs";
import { setOwnKey, safeEntries } from "./scripts/lib/safe-keys.mjs";
import { migrateLibraryOutOfPackage } from "./scripts/lib/library-migration.mjs";
import { inheritStateFile } from "./scripts/lib/state-inherit.mjs";
import {
  isEmptySelection,
  normalizeSelection,
  applySelectionEdit,
  projectSelection,
} from "./scripts/lib/prompt-selection.mjs";
import {
  writeHeartbeat,
  makeHeartbeat,
  cleanupStaleTmp,
} from "./scripts/lib/heartbeat.mjs";
import { handlePresets } from "./scripts/lib/routes/presets.mjs";
import { serializePresetBundle, parsePresetBundle } from "./scripts/lib/preset-transfer.mjs";
import { handleSections } from "./scripts/lib/routes/sections.mjs";
import { handleState } from "./scripts/lib/routes/state.mjs";
import { handleSessions } from "./scripts/lib/routes/sessions.mjs";
import { handleLibrary } from "./scripts/lib/routes/library.mjs";

const PLUGIN_ID = "system-prompt-manager";
const PLUGIN_NAME = "系统提示词管理";
const PLUGIN_VERSION = "0.9.4";

export const STATE_PATH = "/api/system-prompt-manager/state";
export const ASSIGN_PATH = "/api/system-prompt-manager/assign";
export const PREVIEW_PATH = "/api/system-prompt-manager/preview";
export const RELOAD_PATH = "/api/system-prompt-manager/reload";
export const EDIT_PATH = "/api/system-prompt-manager/edit";
export const SECTIONS_PATH = "/api/system-prompt-manager/sections";
export const PRESETS_PATH = "/api/system-prompt-manager/presets";
export const GLOBAL_PATH = "/api/system-prompt-manager/global";

const ROUTE_COUNT = 8;

const STATE_DIR = process.env.DSH_HOME || join(homedir(), ".dsh");
const STATE_FILE = join(STATE_DIR, "system-prompt-manager-state.json");

// ── 数据安全：遇到坏数据先备份，再从配置里移除，并记一条提示 ────────────────
//
// 用户定的规则（2026-12-08）：
//   插件读到**不正常的数据**时，先把当前状态文件备份一份，再把坏的那部分
//   从活动配置里摘掉，并在界面上说清楚 —— 不要静默吞掉，也不要让整页打不开。
//
// 备份只做一次（每个原因一个文件），否则每次读盘都复制一遍会堆成垃圾。
const backupDone = new Set();
const dataNotices = [];

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** 把状态文件复制成 `<state>.bak-<时间>-<原因>.json`。返回备份路径或 null。 */
function backupStateFile(reason) {
  try {
    if (backupDone.has(reason)) return null;
    backupDone.add(reason);
    if (!existsSync(STATE_FILE)) return null;
    const target = `${STATE_FILE}.bak-${stamp()}-${reason}.json`;
    copyFileSync(STATE_FILE, target);
    return target;
  } catch {
    return null;
  }
}

/** 记一条数据提示（界面/诊断可见）。 */
function noteDataIssue(reason, message, extra) {
  const row = {
    at: new Date().toISOString(),
    reason,
    message,
    ...(extra && typeof extra === "object" ? extra : {}),
  };
  dataNotices.push(row);
  if (dataNotices.length > 20) dataNotices.splice(0, dataNotices.length - 20);
  try {
    console.warn(`[${PLUGIN_ID}] 数据提示（${reason}）：${message}`);
  } catch {
  }
  return row;
}

/** 旧格式（没有 schemaVersion）第一次升级前，留一份原样备份。 */
function backupBeforeUpgrade(raw) {
  try {
    if (!raw || typeof raw !== "object") return;
    if (raw.schemaVersion === 4) return;
    const marker = `${STATE_FILE}.pre-v4.bak`;
    if (existsSync(marker)) return;
    if (!existsSync(STATE_FILE)) return;
    copyFileSync(STATE_FILE, marker);
    noteDataIssue(
      "upgrade-backup",
      `升级到按 Agent 预设存内容之前，原状态已备份到 ${marker}`,
      { file: marker },
    );
  } catch {
  }
}

// ── 从旧插件继承数据（2026-12-10 独立改名）────────────────────────────────────
//
// 本插件是 `dsh-prompt-easymanager` 的独立分支：包名、路由、数据文件名全换了。
// 用户已有的预设/提示词不能丢，所以第一次启动时**复制**一份到新名字下。
//
// ⚠️ 三条铁律：
//   ① **复制，不是移动** —— 旧文件原样留着，随时能退回旧插件。
//   ② **只在新位置还没有货的时候搬** —— 一旦新位置有文件，就再也不看旧位置。
//      否则用户在新插件里删掉的预设会被旧文件「复活」。
//   ③ 失败**不能挡启动** —— 大不了读到空配置，界面会照常起来。

const PREVIOUS_STATE_FILE = join(STATE_DIR, "dsh-prompt-easymanager-state.json");
const OLDEST_STATE_FILE = join(STATE_DIR, "dsh-prompt-manager-state.json");

/** 旧状态文件名，按「新 → 旧」排。只读，写入永远只落 STATE_FILE。 */
const LEGACY_STATE_FILES = [PREVIOUS_STATE_FILE, OLDEST_STATE_FILE];

// 逻辑在 `scripts/lib/state-inherit.mjs` 里（那边能单元测试），这里只喂路径。
const INHERITED_STATE_FROM = inheritStateFile({
  targetFile: STATE_FILE,
  legacyFiles: LEGACY_STATE_FILES,
}).from;

// 复制没成功（或压根没有旧文件）时的兜底：直接读旧文件，写还是写新文件。
function stateFilePath() {
  try {
    if (existsSync(STATE_FILE)) return STATE_FILE;
    for (const legacy of LEGACY_STATE_FILES) {
      if (!existsSync(legacy)) continue;
      if (!legacyNoticeDone) {
        legacyNoticeDone = true;
        try {
          console.info(
            "[system-prompt-manager] 从旧状态文件读取配置（" +
              legacy +
              "），下次写入会落到新文件。旧文件保留不动。",
          );
        } catch {
        }
      }
      return legacy;
    }
  } catch {
  }
  return STATE_FILE;
}
let legacyNoticeDone = false;

function stateWritePath() {
  return STATE_FILE;
}

const HERE = dirname(fileURLToPath(import.meta.url));

// ⚠️ 环境变量也换名了。旧名仍然认（只作为兜底），免得沿用旧配置的人
//    「提示词突然读不到」却不知道为什么。
//
// ⚠️ 用 `||` 而不是 `??`：空字符串也算「没设」。否则 `DSH_…_CATALOG=""` 会让
//    `dirname("")` 得到 `"."`，库就跑到进程的工作目录里去了。
const CATALOG_ENV =
  process.env.DSH_SYSTEM_PROMPT_MANAGER_CATALOG ||
  process.env.DSH_PROMPT_EASYMANAGER_CATALOG ||
  undefined;

const PROMPTS_DIR = CATALOG_ENV
  ? dirname(CATALOG_ENV)
  : join(STATE_DIR, "system-prompt-manager", "prompts");
const CATALOG_PATH = CATALOG_ENV || join(PROMPTS_DIR, "catalog.json");

// 提示词库的两个旧位置，按「近 → 远」试：
//   ① `$DSH_HOME/prompts/`          —— 独立改名之前的库
//   ② `<包>/prompts/`               —— 更早（库还在包内时）的位置
// 迁移函数自带「新位置已有库就不动」的闸门，所以链式调用是安全的。
const LEGACY_LIBRARY_DIRS = [join(STATE_DIR, "prompts"), join(HERE, "prompts")];

function migrateLibrary() {
  let first = null;
  for (const legacyDir of LEGACY_LIBRARY_DIRS) {
    const result = migrateLibraryOutOfPackage({
      legacyDir,
      targetDir: PROMPTS_DIR,
      targetCatalog: CATALOG_PATH,
      label: PLUGIN_ID,
    });
    if (result?.moved && !first) first = { ...result, from: legacyDir };
    if (result?.moved) break; // 搬过一次就停：新位置已经有库了
  }
  return first ?? { moved: false, reason: "没有可搬的旧库" };
}
const LIBRARY_MIGRATION = migrateLibrary();

const HEARTBEAT_FILE = join(STATE_DIR, "system-prompt-manager-heartbeat.json");

function dshVersion() {
  try {
    let dir = HERE;
    for (let up = 0; up < 8; up++) {
      const p = join(dir, "node_modules", "@deepseek-ai", "dsh", "package.json");
      if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8")).version ?? null;
      const parent = dirname(dir);
      if (parent === dir) break; // 到根了
      dir = parent;
    }
  } catch {
  }
  return null;
}

function heartbeatBase(phase, extra) {
  return makeHeartbeat({
    phase,
    pluginId: PLUGIN_ID,
    version: PLUGIN_VERSION,
    dshVersion: dshVersion(),
    nodeVersion: process.version,
    stateFile: stateFilePath(),
    stateWriteFile: stateWritePath(),
    stateDir: STATE_DIR,
    // 非 null 表示这次启动从旧插件（dsh-prompt-easymanager）继承了一份配置。
    inheritedStateFrom: INHERITED_STATE_FROM,
    promptsDir: PROMPTS_DIR,
    catalogPath: CATALOG_PATH,
    routeCount: ROUTE_COUNT,
    sectionCount: SECTION_SLOTS.length,
    libraryMigration: LIBRARY_MIGRATION,
    ...extra,
  });
}

function beat(phase, extra) {
  writeHeartbeat(HEARTBEAT_FILE, heartbeatBase(phase, extra));
}

const NONE_SENTINEL = "none";

cleanupStaleTmp(HEARTBEAT_FILE);

beat("starting");

function injectorOf(ctx) {
  const perCtx = ctx && ctx.__pmInjector;
  if (perCtx) return perCtx;
  return activeInjector;
}

let activeInjector = null;
let activeLibrary = null;
let activeStore = null;
let hostCtxRef = null;

function libraryOf(ctx) {
  const perCtx = ctx && ctx.__pmLibrary;
  if (perCtx) return perCtx;
  return activeLibrary;
}

function storeOf(ctx) {
  const perCtx = ctx && ctx.__pmStore;
  if (perCtx) return perCtx;
  return activeStore;
}

const diag = {
  routeRegistered: false,
  routeError: null,
  lastPost: null,
    lastSections: null,
    lastPresets: null,
    lastToggle: null,
    // prompt_manager 工具开关的最后一次拨动，以及它现在到底挂没挂上。
    lastTool: null,
  lastSessionCheck: null,
  lastPreview: null,
  assignCount: 0,
  reloadCount: 0,
  editCount: 0,
  toolRegistered: false,
};

const diagnostics = createDiagnostics({
  diag,
  pluginVersion: PLUGIN_VERSION,
  catalogPath: CATALOG_PATH,
  stateFile: STATE_FILE,
  libraryOf,
  getActiveInjector: () => activeInjector,
  getActiveLibrary: () => activeLibrary,
  getHostContext: () => hostCtxRef,
});
const {
  sessionStates,
  libraryList,
  libraryErrors,
  listAgentsDiag,
  publicDiag,
  classifySession,
  findAgentFor,
} = diagnostics;

// Remove prompt ids that disappeared from the user library from every preset.
// 变体（按 Agent 预设分开的那几份）也要一起清 —— 只清顶层会让库里删掉的条目
// 永远卡在某些 Agent 预设的配置里，界面显示「库里不存在」却删不掉。
function prunePresets(alive) {
  const s = readState();
  const dropped = {};
  let touched = false;
  const next = {};
  const pruneList = (list) => {
    const value = Array.isArray(list) ? list : [];
    const kept = value.filter((x) => alive(x));
    return { kept, ghost: value.filter((x) => !alive(x)) };
  };
  const pruneAnchors = (anchors) => {
    const raw = anchors && typeof anchors === "object" && !Array.isArray(anchors) ? anchors : {};
    const kept = {};
    const ghost = [];
    for (const [promptId, after] of Object.entries(raw)) {
      if (alive(promptId)) kept[promptId] = after;
      else ghost.push(promptId);
    }
    return { kept, ghost, changed: ghost.length > 0 };
  };
  for (const [id, p] of Object.entries(s.presets)) {
    const flat = pruneList(p.prompts);
    const ghost = [...flat.ghost];
    const genericAnchors = pruneAnchors(p.anchors);
    ghost.push(...genericAnchors.ghost.map((name) => `锚点:${name}`));
    let variantsChanged = false;
    const byAgentPreset = {};
    for (const [ap, content] of Object.entries(p.byAgentPreset ?? {})) {
      const one = pruneList(content?.prompts);
      ghost.push(...one.ghost);
      const anchors = pruneAnchors(content?.anchors);
      ghost.push(...anchors.ghost.map((name) => `锚点:${ap}/${name}`));
      if (one.ghost.length > 0 || anchors.changed) variantsChanged = true;
      byAgentPreset[ap] = {
        ...content,
        prompts: one.kept,
        ...(anchors.changed ? { anchors: anchors.kept } : {}),
      };
    }
    if (ghost.length === 0) {
      next[id] = p;
      continue;
    }
    dropped[id] = ghost;
    touched = true;
    next[id] = normalizePreset({
      ...p,
      prompts: flat.kept,
      ...(genericAnchors.changed ? { anchors: genericAnchors.kept } : {}),
      byAgentPreset: variantsChanged ? byAgentPreset : p.byAgentPreset,
    });
  }
  if (touched) writeState({ presets: next });
  return { presets: dropped };
}

function readState() {
  try {
    const rawText = readFileSync(stateFilePath(), "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(rawText);
    backupBeforeUpgrade(parsed);
    const out = {
      global: { enabled: false, presetId: null },
      assignments: {},
      sectionOverrides: {},
      sectionOverridesByAgentPreset: {},
      sessionSectionOverrides: {},
      presets: {},
      rewriteStorage: parsed?.rewriteStorage === "shared-v1" ? "shared-v1" : "legacy",
      // prompt_manager 工具默认**关闭**：设置页打开过才注册给模型。
      toolEnabled: parsed?.toolEnabled === true,
      hasLoaded: parsed?.hasLoaded === true,
    };
    out.presets = normalizePresets(parsed?.presets);
    auditDroppedPresets(parsed?.presets, out.presets);
    migrateLegacyState(out, parsed);
    const globalRaw = parsed?.global ?? (out.global.presetId ? out.global : undefined);
    out.global = normalizeGlobal(globalRaw, {
      switchEnabled: parsed?.enabled !== false,
      defaults: parsed?.defaults,
      sectionOverrides: parsed?.sectionOverrides,
      presets: out.presets,
    });
    if (parsed?.sectionOverrides && typeof parsed.sectionOverrides === "object") {
      out.sectionOverrides = normalizeOverrides(parsed.sectionOverrides);
    }
    if (
      parsed?.sectionOverridesByAgentPreset &&
      typeof parsed.sectionOverridesByAgentPreset === "object"
    ) {
      out.sectionOverridesByAgentPreset = normalizeOverrideTables(
        parsed.sectionOverridesByAgentPreset,
      );
    }
    // Rewrite bodies are shared data; presets retain only the selected tag names.
    // Prefer the active global preset when old preset-specific bodies conflict.
    const legacyPresetIds = Object.keys(out.presets);
    const globalPresetId = out.global?.presetId;
    if (globalPresetId && out.presets[globalPresetId]) {
      legacyPresetIds.splice(legacyPresetIds.indexOf(globalPresetId), 1);
      legacyPresetIds.unshift(globalPresetId);
    }
    for (const id of legacyPresetIds) {
      hoistPresetSections(out, out.presets[id], id);
    }
    const perSession = parsed?.sessionSectionOverrides;
    if (perSession && typeof perSession === "object" && !Array.isArray(perSession)) {
      for (const [sid, table] of safeEntries(perSession)) {
        const norm = normalizeOverrides(table);
        if (Object.keys(norm).length > 0) setOwnKey(out.sessionSectionOverrides, sid, norm);
      }
    }
    ensureDefaultPreset(out);
    return out;
  } catch (err) {
    // 状态文件读不动 / 不是 JSON：先备份再按空配置启动，别让整页设置打不开。
    if (err && (err.name === "SyntaxError" || err.code === "EACCES" || err.code === "EISDIR")) {
      try {
        if (existsSync(stateFilePath())) {
          const file = backupStateFile("unreadable");
          noteDataIssue(
            "unreadable",
            `状态文件无法读取（${err.message}），已备份到 ${file ?? "（备份失败）"}，本次按空配置启动。`,
            file ? { file } : null,
          );
        }
      } catch {
      }
    }
  }
  const fresh = {
    global: { enabled: false, presetId: null },
    assignments: {},
    sectionOverrides: {},
    sectionOverridesByAgentPreset: {},
    sessionSectionOverrides: {},
    presets: {},
    toolEnabled: false,
    hasLoaded: false,
  };
  ensureDefaultPreset(fresh);
  return fresh;
}

const DEFAULT_PRESET_NAME = "系统提示词（原生）";

/**
 * 审一下「写进磁盘的预设表」和「归一化后能用的预设表」差在哪。
 *
 * 差异 = 坏数据（不是对象 / 没名字 / 变体表坏了）。按用户定的规则：
 *   **先备份原文件 → 从活动配置移除 → 记一条提示**。
 * 只记一次（backupStateFile 自带去重），不会每次读盘都复制。
 */
function auditDroppedPresets(rawPresets, presets) {
  if (rawPresets === undefined) return;
  if (!rawPresets || typeof rawPresets !== "object" || Array.isArray(rawPresets)) {
    backupStateFile("bad-presets-shape");
    noteDataIssue(
      "bad-presets-shape",
      "state.presets 不是对象，这部分配置已忽略（原文件已备份）。",
    );
    return;
  }
  const dropped = Object.keys(rawPresets).filter((id) => !presets[id]);
  const droppedVariants = [];
  for (const [id, raw] of Object.entries(rawPresets)) {
    const norm = presets[id];
    if (!norm || !raw || typeof raw !== "object") continue;
    const rawVariants = raw.byAgentPreset;
    if (rawVariants === undefined) continue;
    if (!rawVariants || typeof rawVariants !== "object" || Array.isArray(rawVariants)) {
      droppedVariants.push(`${id}（变体表不是对象）`);
      continue;
    }
    for (const key of Object.keys(rawVariants)) {
      if (!norm.byAgentPreset || !Object.prototype.hasOwnProperty.call(norm.byAgentPreset, key)) {
        droppedVariants.push(`${id}/${key}`);
      }
    }
  }
  if (dropped.length === 0 && droppedVariants.length === 0) return;
  const file = backupStateFile("bad-presets");
  noteDataIssue(
    "bad-presets",
    `有 ${dropped.length + droppedVariants.length} 处预设置数据不合法，已从活动配置移除` +
      `${file ? `；原文件备份到 ${file}` : "；备份失败，请手工检查状态文件"}：` +
      `${[...dropped, ...droppedVariants].join("、")}`,
    file ? { file } : null,
  );
}

/**
 * 老数据把「改写正文」塞在预设的 selection.sections 里（v0.3.5 之前）。
 * 现在正文只存 state.sectionOverrides 一份，这里把它抬上去并清掉副本。
 * 变体里的副本同样处理 —— 按 Agent 预设分开之后，老数据也可能落在变体里。
 */
function hoistPresetSections(out, preset, id) {
  const move = (content) => {
    for (const [name, override] of Object.entries(content?.selection?.sections ?? {})) {
      if (out.sectionOverrides[name] || !override || override.action === "disable") continue;
      if (typeof override.text !== "string") continue;
      out.sectionOverrides[name] = {
        action: "replace",
        text: override.text,
        original: override.original ?? "",
        originalHash: override.originalHash ?? "",
        savedAt: override.savedAt ?? "",
        acceptedDrift: false,
      };
    }
  };
  move(preset);
  for (const value of Object.values(preset.byAgentPreset ?? {})) move(value);
  const cleaned = {
    ...preset,
    selection: { ...preset.selection, sections: {} },
    byAgentPreset: Object.fromEntries(
      Object.entries(preset.byAgentPreset ?? {}).map(([key, value]) => [
        key,
        { ...value, selection: { ...value.selection, sections: {} } },
      ]),
    ),
  };
  out.presets[id] = normalizePreset(cleaned) ?? preset;
}

function ensureDefaultPreset(out) {
  if (out.hasLoaded === true) return;
  out.hasLoaded = true;
  if (Object.keys(out.presets).length > 0) return; // 已经有别的预设了（老用户）
  const id = presetId(DEFAULT_PRESET_NAME, Object.keys(out.presets));
  out.presets[id] = capturePreset({
    name: DEFAULT_PRESET_NAME,
    prompts: [],
    sections: {},
    note: "刚装上时的默认：三段都用 dsh 原生的。改哪一段，它就会挪进「改动提示词」。",
  });
}

function migrateLegacyState(out, parsed) {
  const map = parsed?.assignments;
  if (!map || typeof map !== "object" || Array.isArray(map)) return;
  const MIGRATED = "（旧配置）";
  for (const [sid, value] of safeEntries(map)) {
    if (Array.isArray(value)) {
      const prompts = value.filter((x) => typeof x === "string" && x && x !== NONE_SENTINEL);
      if (prompts.length === 0) {
        setOwnKey(out.assignments, sid, null);
        continue;
      }
      const same = matchPreset({ prompts, sections: {} }, out.presets);
      if (same) {
        setOwnKey(out.assignments, sid, same.id);
        continue;
      }
      const name = `${MIGRATED} ${prompts.slice(0, 3).join("、")}`;
      const byName = Object.entries(out.presets).find(([, p]) => p.name === name);
      if (byName) {
        setOwnKey(out.assignments, sid, byName[0]);
        continue;
      }
      const id = presetId(name, Object.keys(out.presets));
      out.presets[id] = capturePreset({ name, prompts, sections: {} });
      setOwnKey(out.assignments, sid, id);
      continue;
    }
    if (value === null) {
      setOwnKey(out.assignments, sid, null);
    } else if (typeof value === "string" && value && value !== NONE_SENTINEL) {
      setOwnKey(out.assignments, sid, value);
    }
  }

  const defs = (Array.isArray(parsed?.defaults) ? parsed.defaults : []).filter(
    (x) => typeof x === "string" && x && x !== NONE_SENTINEL,
  );
  if (defs.length > 0) {
    const secs =
      parsed?.sectionOverrides && typeof parsed.sectionOverrides === "object"
        ? normalizeOverrides(parsed.sectionOverrides)
        : {};
    const same = matchPreset({ prompts: defs, sections: secs }, out.presets);
    if (!same) {
      const name = `${MIGRATED} 全局 ${defs.slice(0, 3).join("、")}`;
      const byName = Object.entries(out.presets).find(([, p]) => p.name === name);
      if (!byName) {
        const id = presetId(name, Object.keys(out.presets));
        out.presets[id] = capturePreset({ name, prompts: defs, sections: secs });
      }
    }
  }

  const globalLegacy =
    parsed?.sectionOverrides && typeof parsed.sectionOverrides === "object"
      ? selectionFromSectionsInput(parsed.sectionOverrides)
      : null;
  if (
    parsed?.rewriteStorage !== "shared-v1" &&
    globalLegacy &&
    (globalLegacy.listed.length > 0 || globalLegacy.excluded.length > 0)
  ) {
    const gid = typeof parsed?.global?.presetId === "string" ? parsed.global.presetId : null;
    const target = gid && out.presets[gid] ? out.presets[gid] : null;
    if (target) {
      const current = normalizeSelection(target.selection);
      out.presets[gid] = normalizePreset({
        ...target,
        selection: normalizeSelection({
          listed: [...new Set([...current.listed, ...globalLegacy.listed])],
          excluded: [...new Set([...current.excluded, ...globalLegacy.excluded])],
          sections: { ...current.sections, ...globalLegacy.sections },
          known: [...new Set([...current.known, ...globalLegacy.known])],
        }),
      });
    } else {
      const name = "（旧配置）全局系统提示词";
      const existing = Object.entries(out.presets).find(([, p]) => p.name === name);
      const id = existing?.[0] ?? presetId(name, Object.keys(out.presets));
      if (!existing) {
        out.presets[id] = capturePreset({ name, prompts: [], selection: globalLegacy });
      }
      out.global = { enabled: parsed?.enabled !== false, presetId: id };
    }
  }

  const sessionLegacy = parsed?.sessionSectionOverrides;
  if (sessionLegacy && typeof sessionLegacy === "object" && !Array.isArray(sessionLegacy)) {
    for (const [sid, table] of safeEntries(sessionLegacy)) {
      const sel = selectionFromSectionsInput(table);
      if (sel.listed.length === 0 && sel.excluded.length === 0) continue;
      const baseId = typeof out.assignments[sid] === "string" ? out.assignments[sid] : null;
      const base = baseId && out.presets[baseId] ? out.presets[baseId] : null;
      const name = `（旧配置）会话 ${sid}`;
      const existing = Object.entries(out.presets).find(([, p]) => p.name === name);
      const id = existing?.[0] ?? presetId(name, Object.keys(out.presets));
      if (!existing) {
        out.presets[id] = capturePreset({
          name,
          prompts: base?.prompts ?? [],
          selection: {
            listed: [...(base?.selection?.listed ?? []), ...sel.listed],
            excluded: [...(base?.selection?.excluded ?? []), ...sel.excluded],
            sections: { ...(base?.selection?.sections ?? {}), ...sel.sections },
            known: [...(base?.selection?.known ?? []), ...sel.known],
          },
        });
      }
      setOwnKey(out.assignments, sid, id);
    }
  }
}

// Tag changes still belong to a preset; rewrite bodies are stored separately.
/**
 * 改「当前生效那条预设」里某个 Agent 预设的段落 tag。
 *
 * ⚠️ v0.4.0 起 tag 清单是**按 Agent 预设分开**的：同一个组合预设，
 *    standard 下的「关掉某段」不该把 chat 下的也关掉。所以这里必须
 *    先解析出这份内容属于哪个 Agent 预设（调用方从会话的 agent 拿）。
 *
 * @param {object} args
 * @param {string} [args.sessionId]
 * @param {boolean} [args.fallbackToGlobal]
 * @param {string|null} [args.agentPreset]  null/省略 = 通用那一份
 * @param {(selection: object) => object} args.edit
 */
function editActivePresetSelection({ sessionId, fallbackToGlobal = false, agentPreset, edit }) {
  const s = readState();
  let found = presetForSession({ sessionId, assignments: s.assignments, global: s.global, presets: s.presets });
  if (fallbackToGlobal && (!found || !found.preset)) {
    const id = s.global?.presetId;
    if (id && s.presets[id]) found = { id, preset: s.presets[id], source: "global" };
  }
  if (!found?.preset) {
    return { ok: false, outcome: "no-active-preset", error: "没有生效的预设，无法更改段落 tag。" };
  }
  const ap = typeof agentPreset === "string" && agentPreset ? agentPreset : null;
  // ⚠️ 界面正在编辑哪个 Agent 预设，改动就只写那个预设 —— **包括它还没有
  //    独立变体的时候**：以「通用」为底稿复制一份再改，而不是去改通用本身。
  //    否则用户在「对话」页面上关掉一段，standard 下也跟着消失了。
  const wroteTo = ap || "generic";
  const selection = edit(variantOf(found.preset, ap).selection);
  const next = setVariant(found.preset, ap, { selection: { ...selection, sections: {} } });
  writeState({ presets: { ...s.presets, [found.id]: next } });
  return {
    ok: true,
    presetId: found.id,
    via: found.source ?? "unknown",
    fellBack: found.source === "global",
    wroteTo,
    agentPreset: ap,
    createdVariant: !!ap && !hasVariant(found.preset, ap),
  };
}

// Merge partial writes with on-disk state so independent routes cannot erase each other.
function writeState(state) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    const onDisk = readState();
    const rawPresets = state && "presets" in state && state.presets
      ? normalizePresets(state.presets)
      : onDisk.presets;
    const presets = Object.fromEntries(Object.entries(rawPresets).map(([id, preset]) => [
      id,
      normalizePreset({
        ...preset,
        // 改写正文存 state.sectionOverrides / sectionOverridesByAgentPreset；
        // 预设（含每个变体）只留 tag。
        selection: { ...(preset.selection ?? {}), sections: {} },
        byAgentPreset: Object.fromEntries(
          Object.entries(preset.byAgentPreset ?? {}).map(([key, value]) => [
            key,
            { ...value, selection: { ...(value.selection ?? {}), sections: {} } },
          ]),
        ),
      }),
    ]).filter(([, preset]) => preset));
    const merged = {
      global: {
        enabled:
          state && state.global && "enabled" in state.global
            ? state.global.enabled === true
            : onDisk.global.enabled,
        presetId:
          state && state.global && "presetId" in state.global
            ? typeof state.global.presetId === "string" && state.global.presetId
              ? state.global.presetId
              : null
            : onDisk.global.presetId,
      },
      assignments: pickPresetAssignments(state, onDisk),
      sectionOverrides:
        state && "sectionOverrides" in state
          ? normalizeOverrides(state.sectionOverrides)
          : onDisk.sectionOverrides,
      sectionOverridesByAgentPreset:
        state && "sectionOverridesByAgentPreset" in state
          ? normalizeOverrideTables(state.sectionOverridesByAgentPreset)
          : onDisk.sectionOverridesByAgentPreset,
      sessionSectionOverrides: {},
      presets,
      rewriteStorage: "shared-v1",
      // prompt_manager 工具开关（默认关）。只在显式传了才改，否则跟着盘上那份。
      toolEnabled:
        state && "toolEnabled" in state
          ? state.toolEnabled === true
          : onDisk.toolEnabled === true,
      // v4：预设允许按 Agent 预设分别存内容（byAgentPreset）。
      schemaVersion: 4,
      hasLoaded: onDisk.hasLoaded === true,
      updatedAt: new Date().toISOString(),
    };
    const file = stateWritePath();
    const tmp = `${file}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
      renameSync(tmp, file);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* 忽略 */
      }
      throw err;
    }
    return true;
  } catch (err) {
    // 以前这里静默吞掉：磁盘只读/满的时候接口照样回 ok，用户以为保存了。
    try {
      console.error(`[${PLUGIN_ID}] 写入状态文件失败：${err?.message ?? String(err)}`);
    } catch {
      /* 忽略 */
    }
    return false;
  }
}

function pickPresetAssignments(state, onDisk) {
  if (!state || !("assignments" in state) || !state.assignments) return onDisk.assignments;
  const out = {};
  for (const [sid, v] of safeEntries(state.assignments)) {
    if (Array.isArray(v)) return onDisk.assignments;
    if (v === null) setOwnKey(out, sid, null);
    else if (typeof v === "string" && v) setOwnKey(out, sid, v);
  }
  return out;
}

function syncInjector(ctx) {
  const inj = injectorOf(ctx);
  if (!inj) return;
  try {
    inj.restore(toInjectorState(readState()));
    inj.reattachAll();
  } catch (err) {
    console.error(`[${PLUGIN_ID}] 同步注入器失败：${err?.message ?? String(err)}`);
  }
}

/** 把某条预设的某个 Agent 变体里的提示词引用从 fromId 换成 toId。 */
function replacePresetPrompt({ presetId, agentPreset, fromId, toId }) {
  if (typeof presetId !== "string" || !presetId || !fromId || !toId) return false;
  const s = readState();
  const preset = s.presets[presetId];
  if (!preset) return false;
  const next = replacePromptInVariant(preset, agentPreset, fromId, toId);
  if (next === preset) return false;
  writeState({ presets: { ...s.presets, [presetId]: next } });
  return true;
}

const objectOutput = {
  schema: { type: "object", additionalProperties: true },
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
};

const promptTool = {
  name: "prompt_manager",
  description:
    "查看「个人提示词」插件的运行状态：可用提示词清单、每个会话当前的分配与挂载情况、" +
    "以及诊断信息。用于排查「选了提示词但没生效」。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  output: objectOutput,
  execute() {
    const snap = activeInjector ? activeInjector.snapshot() : { defaults: [], assignments: {} };
    return {
      plugin: PLUGIN_ID,
      name: PLUGIN_NAME,
      pluginVersion: PLUGIN_VERSION,
      catalogPath: CATALOG_PATH,
      stateFile: STATE_FILE,
      stateVersion: snap.version ?? 2,
      defaults: snap.defaults ?? [],
      prompts: libraryList(hostCtxRef),
      libraryErrors: libraryErrors(),
      sessions: sessionStates(),
      liveAgents: listAgentsDiag(),
      seenAgentIds: activeInjector ? activeInjector.seenAgentIds() : [],
      diag: publicDiag(),
      notes: [
        "一个会话可以挂多条提示词，各自按 order 排序插入；改分配后**下一步即生效**。",
        "未显式指定的会话用「全局默认」（defaults）；显式设成空数组 = 该会话不注入。",
        "生效前提：那个会话的 agent 还活着。未加载的会话会在被打开时自动补挂。",
        "提示词有分类（category）：identity / domain / tool / output / other，也可以自定义。" +
          "分类只影响界面分组；真正决定插入位置的是 order。",
        "v0.1.9 起已删除 replace（替换）模式 —— 它会顶掉 dsh 原生的身份声明和全部工具用法说明。",
        "状态文件每条记录约 60 字节；不做自动清理（没有安全的「会话是否存在」接口），" +
          "需要时用 prune() 手动清。",
      ],
    };
  },
};

export const name = PLUGIN_ID;
export const inject = ["tools", "systemPrompt", "connection", "agents"];

function heartbeatCounts(library) {
  try {
    const list = library.list();
    return { prompts: list.length, errors: list.errors?.length ?? 0 };
  } catch (err) {
    return { prompts: null, errors: null, listError: String(err) };
  }
}

function applyInner(ctx) {
  const library = createPromptLibrary({ catalogPath: CATALOG_PATH, baseDir: PROMPTS_DIR });
  activeLibrary = library;
  const store = createPromptStore({ catalogPath: CATALOG_PATH, baseDir: PROMPTS_DIR });
  activeStore = store;
  try {
    ctx.__pmLibrary = library;
    ctx.__pmStore = store;
  } catch {
  }

  // 读 Agent 预设（roster / 会话绑定 / 冷启动段落）。服务是可选的，取不到就退化成「只有通用」。
  const agentPresets = createAgentPresetReader({ ctx });

  /** 某会话当前生效的组合预设 —— 找不到就是没配。 */
  function activePresetOf(sessionId) {
    const s = readState();
    const found = presetForSession({
      sessionId,
      assignments: s.assignments,
      global: s.global,
      presets: s.presets,
    });
    return { state: s, found };
  }

  /** 某会话 + 该会话的 Agent 预设 → 实际该用哪一份内容（变体 / 通用兜底）。 */
  function variantOfSession(sessionId, agent) {
    const { state, found } = activePresetOf(sessionId);
    if (!found || !found.preset) return { state, found, variant: null, agentPreset: null };
    const agentPreset = agentPresets.presetOfAgent(agent);
    return { state, found, variant: variantOf(found.preset, agentPreset), agentPreset };
  }

  /**
   * 只保留「对当前 Agent 预设可见」的提示词 id：
   *   无 agentPreset = 通用共享，所有预设都能用；
   *   有 agentPreset = 专用，只在同名 Agent 预设下出现。
   */
  function promptsForAgentPreset(ids, agentPreset) {
    return (Array.isArray(ids) ? ids : []).filter((id) => {
      const p = library.resolve(id);
      if (!p) return false;
      if (!p.agentPreset) return true;
      return typeof agentPreset === "string" && agentPreset && p.agentPreset === agentPreset;
    });
  }

  const injector = createSessionInjector({
    resolvePrompt: (id) => library.resolve(id),
    saveState: writeState,
    topLevelOnly: true,
    isEnabled: () => true,
    // 个人提示词：按「这个会话的 Agent 预设」取组合预设的对应变体。
    getPromptIds: (sessionId, agent) => {
      const { variant, agentPreset } = variantOfSession(sessionId, agent);
      return variant ? promptsForAgentPreset(variant.prompts, agentPreset) : [];
    },
    // 段落改写：同上取变体的 tag 清单；改写正文按 Agent 预设取（通用表兜底）。
    getSectionOverrides: (sessionId, agent) => {
      const { state, variant, agentPreset } = variantOfSession(sessionId, agent);
      if (!variant) return null;
      // prompts 一起带上 —— 个人提示词现在由装配瀑布按锚点插入，
      // 不再注册成带 order 的段落。
      return {
        ...variant.selection,
        sections: effectiveSectionOverrides(state, agentPreset),
        prompts: promptsForAgentPreset(variant.prompts, agentPreset),
        anchors: variant.anchors ?? {},
      };
    },
  });
  injector.restore(toInjectorState(readState()));
  activeInjector = injector;
  try {
    ctx.__pmInjector = injector;
  } catch {
  }
  hostCtxRef = ctx;

  try {
    // 0.4 起 AgentRegistry 没有 roots() 了（只剩 get() / list()）—— 两个都认。
    const registry = ctx.agents;
    const live =
      typeof registry?.roots === "function"
        ? registry.roots()
        : typeof registry?.list === "function"
          ? registry.list()
          : null;
    if (live) injector.seedAgents(live);
  } catch {
  }

  ctx.effect(() => {
    const onCreated = ({ agent }) => injector.handleAgentCreated(agent);
    const onDisposed = ({ agent }) => injector.handleAgentDisposed(agent);
    ctx.on("agent/created", onCreated);
    ctx.on("agent/disposed", onDisposed);
    // 空白会话可以在第一轮之前换 Agent 预设；换了就得按新变体重挂个人提示词。
    // （段落改写是每次装配现取的，不用重挂。）
    const onAgentPreset = (sessionId) => {
      try {
        injector.reattach(sessionId);
      } catch (err) {
        console.warn(`[${PLUGIN_ID}] 换 Agent 预设后重挂失败：`, err?.message ?? String(err));
      }
    };
    ctx.on("agent-preset/selected", onAgentPreset);
    // 其它插件可能在运行中注册/改动系统提示词段落（尤其 complete 段落）。
    // 收到变更通知后重探一次 complete 遮蔽，避免我们缓存的原文过期。
    let shadowRefreshTimer = null;
    const onSystemPromptChange = () => {
      if (injector.isRefreshingShadows()) return;
      if (shadowRefreshTimer) clearTimeout(shadowRefreshTimer);
      shadowRefreshTimer = setTimeout(() => {
        shadowRefreshTimer = null;
        injector.refreshShadows();
      }, 120);
    };
    ctx.on("system-prompt/change", onSystemPromptChange);
    return () => {
      if (shadowRefreshTimer) clearTimeout(shadowRefreshTimer);
      injector.disposeAll();
    };
  });

  /**
   * 预览「当前组合预设 × 某个 Agent 预设」的**最终**系统提示词。
   *
   * 组成 = 该 Agent 预设的原生段落（活着的会话优先，其次预设 scope 冷读）
   *      → 按变体的 tag 做替换/关闭
   *      → 末尾追加个人提示词（顺序 = 库里的拖动顺序）。
   *
   * ⚠️ 个人提示词的注入位置固定在所有原生段落之后（order 20000 起），
   *    所以这里直接拼接与真实装配一致，不需要猜原生段的 order。
   */
  async function previewForAgentPreset(agentPresetId, draft) {
    try {
      await agentPresets.list();
    } catch {
      /* 名单取不到就按下面兜底 */
    }
    const state = readState();
    const ap =
      typeof agentPresetId === "string" && agentPresetId ? agentPresetId : agentPresets.defaultId();
    // 通用面板预览的是通用那份配置；原生段落仍按默认 Agent 预设取来展示。
    const scopeAp =
      draft && Object.prototype.hasOwnProperty.call(draft, "scopeAgentPreset")
        ? typeof draft.scopeAgentPreset === "string" && draft.scopeAgentPreset
          ? draft.scopeAgentPreset
          : null
        : ap;
    const found = presetForSession({
      sessionId: undefined,
      assignments: state.assignments,
      global: state.global,
      presets: state.presets,
    });
    const saved = found && found.preset ? variantOf(found.preset, scopeAp) : null;
    // 界面上的草稿优先（没保存的勾选也要能预览）。
    const variant = saved
      ? {
          ...saved,
          prompts: Array.isArray(draft?.prompts) ? draft.prompts : saved.prompts,
          selection: draft?.selection ? normalizeSelection(draft.selection) : saved.selection,
        }
      : draft
        ? {
            agentPreset: scopeAp ?? null,
            prompts: Array.isArray(draft.prompts) ? draft.prompts : [],
            selection: normalizeSelection(draft.selection ?? null),
            own: false,
          }
        : null;

    let native = null;
    let source = null;
    const live = await injector.sectionsForAgentPreset(ap, (a) => agentPresets.presetOfAgent(a));
    if (live && live.outcome === "ok") {
      native = live.sections;
      source = "live-agent";
    } else {
      const cold = await agentPresets.sectionsOf(ap);
      if (cold) {
        native = cold;
        source = "preset-scope";
      }
    }
    if (!native) {
      return {
        ok: false,
        outcome: "no-sections",
        agentPreset: ap ?? null,
        agentPresetName: ap ? agentPresets.displayName(ap) : "",
        error: ap
          ? `读不到 Agent 预设「${agentPresets.displayName(ap)}」的原生段落 —— 打开一个使用它的会话后再试。`
          : "没有可用的 Agent 预设。",
      };
    }

    const selection = variant
      ? { ...variant.selection, sections: effectiveSectionOverrides(state, scopeAp) }
      : null;
    const nativeByName = new Map(
      native
        .filter((section) => section && typeof section.name === "string")
        .map((section) => [section.name, section]),
    );
    const projected = projectSelection({
      native: native.map((s) => ({ name: s.name, text: typeof s.text === "string" ? s.text : "" })),
      selection,
    });
    const rows = projected.plan
      .filter((row) => row.mode !== "stale" && row.mode !== "pending")
      .map((row) => {
        let text = typeof row.text === "string" ? row.text : "";
        if (row.mode === "edited" && nativeByName.get(row.name)?.interpolate !== false) {
          text = escapeTemplateBraces(text);
        }
        return { name: row.name, text, mode: row.mode };
      });

    const anchors = variant && variant.anchors && typeof variant.anchors === "object" ? variant.anchors : {};
    const prompts = promptsForAgentPreset(variant ? variant.prompts : [], scopeAp)
      .map((id) => {
        const p = library.resolve(id);
        const override = typeof anchors[id] === "string" && anchors[id] ? anchors[id] : null;
        return p
          ? {
              id,
              name: p.name ?? id,
              order: Number.isFinite(p.order) ? p.order : 0,
              after: override ?? p.after ?? "__end__",
              text: p.text ?? "",
            }
          : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.order - b.order);

    // 个人提示词按锚点插进原生段落之间（与真实装配同一个函数）。
    const merged = mergePromptsIntoSections(rows, prompts);
    const text = merged
      .map((row) => (typeof row.text === "string" ? row.text : ""))
      .filter(Boolean)
      .join("\n\n");
    return {
      ok: true,
      outcome: "ok",
      agentPreset: ap ?? null,
      scopeAgentPreset: scopeAp ?? null,
      agentPresetName: ap ? agentPresets.displayName(ap) : "",
      source,
      presetId: found?.id ?? null,
      presetName: found?.preset?.name ?? "",
      sectionSource: source,
      sections: rows,
      prompts,
      text,
      chars: text.length,
      tokens: estimateTokens(text),
      counts: { sections: rows.length, prompts: prompts.length },
    };
  }

  const jsonHeaders = { "cache-control": "no-store" };

  const jsonOf = (body, status) =>
    Response.json(body, status === undefined ? { headers: jsonHeaders } : { status, headers: jsonHeaders });

  ctx.effect(() => {
    const connection =
      ctx.connection ?? (typeof ctx.get === "function" ? ctx.get("connection") : undefined);
    if (!connection?.fetch?.register) {
      diag.routeRegistered = false;
      diag.routeError = "connection.fetch.register 不可用";
      console.error(
        `[${PLUGIN_ID}] 无法注册路由：connection.fetch.register 不可用。会话头部的提示词选择器将无法工作。`,
      );
      return () => {};
    }
    diag.routeRegistered = true;
    diag.routeError = null;

    const handleRequest = async (request) => {
      const url = new URL(request.url, "http://localhost");
      const path = url.pathname;

        const stateResponse = await handleState(request, url, {
          STATE_PATH,
          GLOBAL_PATH,
          ctx,
          injectorOf,
          readState,
          writeState,
          libraryList,
          CATEGORIES,
          presetSignature,
          presetLabel,
          publicDiag,
          diag,
          jsonOf,
          syncInjector,
          CATALOG_PATH,
          variantOf,
          isPresetEmpty,
          getNotices: () => dataNotices.slice(),
          agentPresets,
          // 设置页拨了 prompt_manager 工具开关之后，立刻对齐注册表（不用重启）。
          syncTool: () => syncTool(),
        });
        if (stateResponse) return stateResponse;

        const sectionResponse = await handleSections(request, url, {
          SECTIONS_PATH,
          injector,
          readState,
          presetForSession,
          projectSelection,
          findEmptySlots,
          SECTION_SLOTS,
          OVERRIDE_ACTIONS,
          presetSignature,
          diag,
          jsonOf,
          writeState,
          editActivePresetSelection,
          normalizeSelection,
          applySelectionEdit,
          makeOverride,
          variantOf,
          // 按 Agent 预设读段落：先找活着的会话，找不到就走预设 scope 冷读。
          readSectionsForPreset: async (agentPresetId) => {
            const live = await injector.sectionsForAgentPreset(agentPresetId, (a) =>
              agentPresets.presetOfAgent(a),
            );
            if (live && live.outcome === "ok") return live;
            const cold = await agentPresets.sectionsOf(agentPresetId);
            if (cold) {
              return {
                outcome: "ok",
                source: "preset-scope",
                agentPreset: agentPresetId,
                sections: cold.map((s, index) => ({
                  name: s.name,
                  index,
                  text: typeof s.text === "string" ? s.text : "",
                  ...(typeof s.interpolate === "boolean" ? { interpolate: s.interpolate } : {}),
                })),
              };
            }
            return live ?? null;
          },
          agentPresetOfSession: (sessionId) => {
            try {
              const agent = ctx.agents && typeof ctx.agents.get === "function" ? ctx.agents.get(sessionId) : null;
              return agent ? agentPresets.presetOfAgent(agent) : null;
            } catch {
              return null;
            }
          },
          defaultAgentPreset: () => agentPresets.defaultId(),
          listAgentPresets: () => agentPresets.list(),
          agentPresetName: (id) => agentPresets.displayName(id),
          syncInjector: () => syncInjector(ctx),
        });
        if (sectionResponse) return sectionResponse;

        const presetResponse = await handlePresets(request, url, {
          ctx,
          PRESETS_PATH,
          readState,
          writeState,
          syncInjector,
          libraryOf,
          diag,
          jsonOf,
          presetId,
          presetSignature,
          presetLabel,
          summarizePreset,
          presetForSession,
          capturePreset,
          selectionFromSectionsInput,
          normalizeSelection,
          isEmptySelection,
          variantOf,
          hasVariant,
          setVariant,
          removeVariant,
          isPresetEmpty,
          fullPresetSignature,
          listAgentPresets: () => agentPresets.list(),
          agentPresetName: (id) => agentPresets.displayName(id),
          getNotices: () => dataNotices.slice(),
          storeOf,
          serializePresetBundle,
          parsePresetBundle,
          dshVersion: () => dshVersion(),
        });
        if (presetResponse) return presetResponse;

        const sessionResponse = await handleSessions(request, url, {
          ctx,
          PREVIEW_PATH,
          RELOAD_PATH,
          ASSIGN_PATH,
          injector,
          libraryOf,
          libraryList,
          readState,
          writeState,
          syncInjector,
          prunePresets,
          classifySession,
          previewForAgentPreset,
          diag,
          jsonOf,
        });
        if (sessionResponse) return sessionResponse;

        // The global layer stores only its switch and selected preset id.
        if (path === GLOBAL_PATH) {
          if (request.method === "GET") {
            return jsonOf({ global: readState().global });
          }
          let body;
          try {
            body = await request.json();
          } catch {
            diag.lastPost = "bad-json";
            return jsonOf({ ok: false, error: "请求体不是合法 JSON" }, 400);
          }
          const s = readState();
          const next = { ...s.global };
          if ("enabled" in (body ?? {})) next.enabled = body.enabled === true;
          if ("presetId" in (body ?? {})) {
            next.presetId =
              typeof body.presetId === "string" && body.presetId ? body.presetId : null;
          }
          if (next.enabled === true && !next.presetId) {
            diag.lastPost = "global-needs-preset";
            return jsonOf(
              {
                ok: false,
                outcome: "preset-required",
                error: "要开启全局注入，得先选一个预设",
                known: Object.keys(s.presets),
              },
              400,
            );
          }
          if (next.presetId && !s.presets[next.presetId]) {
            diag.lastPost = "unknown-preset";
            return jsonOf(
              { ok: false, outcome: "unknown-preset", error: `没有这条预设：${next.presetId}` },
              400,
            );
          }
          writeState({ global: next });
          syncInjector(ctx);
          diag.lastToggle = next.enabled ? "enabled" : "disabled";
          return jsonOf({ ok: true, global: readState().global });
        }

        const libraryResponse = await handleLibrary(request, url, {
          EDIT_PATH,
          ctx,
          readState,
          libraryOf,
          storeOf,
          libraryList,
          libraryErrors,
          estimateTokens,
          CATEGORIES,
          CATALOG_PATH,
          PROMPTS_DIR,
          injectorOf,
          prunePresets,
          replacePresetPrompt,
          syncInjector,
          diag,
          jsonOf,
        });
        if (libraryResponse) return libraryResponse;

        return new Response("Not Found", { status: 404 });
      };

    // Register each route separately; the host router matches one exact pathname.
    const disposers = [
      STATE_PATH,
      ASSIGN_PATH,
      PREVIEW_PATH,
      RELOAD_PATH,
      GLOBAL_PATH,
      EDIT_PATH,
      SECTIONS_PATH,
      PRESETS_PATH,
    ].map((p) =>
      connection.fetch.register({
        path: p,
        methods: ["GET", "POST"],
        requestBody: "buffered",
        fetch: handleRequest,
      }),
    );

    return () => {
      diag.routeRegistered = false;
      for (const d of disposers) {
        try {
          d();
        } catch {
        }
      }
    };
  });

  // ── prompt_manager 工具：默认关，设置页打开才注册给模型 ───────────────────
  //
  // ⚠️ 为什么不「一直注册、执行时再返回一句已禁用」：工具只要注册了，模型每轮
  //    都能看见它、也可能调用它 —— 那等于没关。开关必须落在**注册 / 注销**上。
  //
  // ⚠️ 注销用 `register()` 返回的 disposer。同一个 scope 里重复注册同名工具会抛
  //    错，所以必须保证同一时刻只有一个 disposer（靠 `toolDispose` 这个闸）。
  let toolDispose = null;

  /** 按盘上的 `toolEnabled` 对齐「工具挂没挂上」。返回这次有没有真的变过。 */
  function syncTool() {
    const want = readState().toolEnabled === true;
    if (want) {
      if (toolDispose) return false;
      try {
        toolDispose = ctx.tools.register(promptTool);
        diag.toolRegistered = true;
      } catch (err) {
        toolDispose = null;
        diag.toolRegistered = false;
        console.error(`[${PLUGIN_ID}] 注册 prompt_manager 失败：${err?.message ?? String(err)}`);
      }
      return true;
    }
    if (!toolDispose) {
      diag.toolRegistered = false;
      return false;
    }
    try {
      toolDispose();
    } catch {
    }
    toolDispose = null;
    diag.toolRegistered = false;
    return true;
  }

  ctx.effect(() => {
    syncTool();
    return () => {
      if (!toolDispose) return;
      try {
        toolDispose();
      } catch {
      }
      toolDispose = null;
      diag.toolRegistered = false;
    };
  });

  beat("ready", { counts: heartbeatCounts(library) });
}

// apply() is intentionally thin so host failures are recorded in the heartbeat.
export function apply(ctx) {
  try {
    applyInner(ctx);
  } catch (err) {
    beat("failed", { error: err });
    throw err;
  }
}

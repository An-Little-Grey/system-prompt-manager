// Global switch and state projections used by the settings UI.
import { effectiveSectionOverrides } from "../section-overrides.mjs";

export async function handleState(request, url, deps) {
  const {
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
    getNotices,
    agentPresets,
    syncTool,
  } = deps;
  const path = url.pathname;
if (path === STATE_PATH && request.method === "POST") {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonOf({ error: "请求体不是合法 JSON" }, 400);
  }
  // prompt_manager 工具开关（默认关）。跟「提示词总开关」是两件事：
  // 那个管注不注入，这个管要不要把诊断工具交给模型。
  if ("toolEnabled" in (body ?? {})) {
    const on = body.toolEnabled === true;
    writeState({ toolEnabled: on });
    if (typeof syncTool === "function") syncTool();
    diag.lastTool = on ? "enabled" : "disabled";
    return jsonOf({
      ok: true,
      toolEnabled: on,
      toolRegistered: diag.toolRegistered === true,
      note: on ? "已把 prompt_manager 工具交给模型" : "已把 prompt_manager 工具收回来",
    });
  }
  if (!("enabled" in (body ?? {}))) {
    return jsonOf({ error: "缺少 enabled 字段" }, 400);
  }
  const next = body.enabled !== false;
  const before = readState();
  const wrote = writeState({
    global: { ...(before?.global ?? { enabled: false, presetId: null }), enabled: next },
  });
  if (wrote === false) {
    return jsonOf({ ok: false, error: "写入状态文件失败" }, 500);
  }
  if (typeof syncInjector === "function") syncInjector(ctx);
  diag.lastToggle = next ? "enabled" : "disabled";
  return jsonOf({ ok: true, enabled: next, note: next ? "已启用你的提示词配置" : "已切回 dsh 原始提示词" });
}

if (path === STATE_PATH && request.method === "GET") {
  const snap = injectorOf(ctx)?.snapshot() ?? { version: 2 };
  const st = readState();
  const askedAgentPreset = url.searchParams.get("agentPreset") ?? null;
  let roster = [];
  try {
    roster = agentPresets && typeof agentPresets.list === "function" ? await agentPresets.list() : [];
  } catch {
    roster = [];
  }
  const items = libraryList(ctx);
  const custom = [...new Set(
    items
      .map((p) => p && p.category)
      .filter((c) => c && !CATEGORIES.some((k) => k.id === c)),
  )].sort();
  return jsonOf({
      assignments: st.assignments,
      global: st.global,
      enabled: st.global.enabled === true,
      toolEnabled: st.toolEnabled === true,
      presets: Object.fromEntries(
        Object.entries(st.presets).map(([id, p]) => {
          const variant = typeof variantOf === "function" ? variantOf(p, askedAgentPreset) : null;
          return [id, {
            ...p,
            // 该 Agent 预设下实际用的那份（变体或通用）；没有 Agent 预设时就是通用。
            prompts: variant ? variant.prompts : p.prompts,
            selection: variant ? variant.selection : p.selection,
            anchors: variant ? (variant.anchors ?? {}) : (p.anchors ?? {}),
            variantOwn: variant ? variant.own : false,
            sections: (variant ? variant.selection : p.selection)?.sections ?? {},
            signature: presetSignature(p),
            label: presetLabel(p),
            // 「原生」只指出厂那条空的默认预设 —— 用户新建的空预设必须能显示出来。
            isNative: (typeof isPresetEmpty === "function" ? isPresetEmpty(p) : false) &&
              p.name === "系统提示词（原生）",
          }];
        }),
      ),
      agentPresets: roster,
      notices: typeof getNotices === "function" ? getNotices() : [],
      sectionOverrides: effectiveSectionOverrides(st, askedAgentPreset),
      schemaVersion: 3,
      version: snap.version,
      prompts: items,
      categories: CATEGORIES,
      customCategories: custom,
      catalogPath: CATALOG_PATH,
      diag: publicDiag(),
    });
}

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

  return null;
}

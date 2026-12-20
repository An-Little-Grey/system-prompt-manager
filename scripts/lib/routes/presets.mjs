// Preset CRUD and application to the global or session scope.
//
// v0.4.0：预设按 **Agent 预设** 分别存内容（`byAgentPreset`），顶层
// `prompts` / `selection` 是「通用」（没单独配的 Agent 预设用它）。
// 这个文件负责：
//   · 告诉界面有哪些 Agent 预设可选（roster）；
//   · 读写某条预设下**某一个 Agent 预设**的那份内容；
//   · 应用预设（全局 / 会话）—— 应用的是「预设」，具体用哪份内容在注入时
//     按会话的 Agent 预设决定。
export async function handlePresets(request, url, deps) {
  const {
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
    listAgentPresets,
    agentPresetName,
    getNotices,
    agentPresetOfSession,
  } = deps;
  if (url.pathname !== PRESETS_PATH) return null;
  const ctx = deps.ctx;

  const sessionId = url.searchParams.get("session") ?? undefined;
  const hasSession = typeof sessionId === "string" && sessionId.length > 0;
  const queryAgentPreset = url.searchParams.get("agentPreset");
  const askedAgentPreset = typeof queryAgentPreset === "string" && queryAgentPreset ? queryAgentPreset : null;

  /** Agent 预设名单（可能为空：老版本 DSH 没有这个服务）。 */
  let roster = [];
  try {
    roster = typeof listAgentPresets === "function" ? await listAgentPresets() : [];
  } catch {
    roster = [];
  }

  /** 这个会话实际跑在哪个 Agent 预设上（用于 effective）。 */
  function sessionAgentPreset() {
    if (!hasSession) return askedAgentPreset;
    try {
      const own = typeof agentPresetOfSession === "function" ? agentPresetOfSession(sessionId) : null;
      return own || askedAgentPreset;
    } catch {
      return askedAgentPreset;
    }
  }

  /**
   * 一条预设 → 界面要的数据。
   *
   * ⚠️ `prompts` / `selection` 给的是**当前这个 Agent 预设下实际用的那份**
   *    （有变体用变体，没有用通用）—— 界面直接渲染即可，不用自己再兜一层。
   *    `generic` / `byAgentPreset` 原样带上，切换 Agent 预设时不用重新请求。
   */
  function rowOf(id, p, agentPreset) {
    const variant = variantOf(p, agentPreset);
    return {
      id,
      name: p.name,
      agentPreset: agentPreset ?? null,
      prompts: variant.prompts,
      selection: variant.selection,
      variantOwn: variant.own,
      hasVariant: hasVariant(p, agentPreset),
      generic: {
        prompts: p.prompts ?? [],
        selection: p.selection ?? normalizeSelection(null),
        anchors: p.anchors ?? {},
      },
      byAgentPreset: p.byAgentPreset ?? {},
      signature: presetSignature(p),
      fullSignature: fullPresetSignature(p),
      createdAt: p.createdAt,
      note: p.note,
      summary: summarizePreset(p),
      label: presetLabel(p),
      // 「原生」= 这条预设就是出厂那条空的默认预设。
      // ⚠️ 不能拿「内容为空」当判据 —— 用户刚新建、还没勾提示词的预设也是空的，
      //    那样会被列表过滤掉，表现就是「新建了看不见」（v0.3.9 的 bug）。
      isNative: isPresetEmpty(p) && p.name === "系统提示词（原生）",
      isEmpty: isPresetEmpty(p),
      variantCount: Object.keys(p.byAgentPreset ?? {}).length,
    };
  }

  if (request.method === "GET") {
    const s = readState();
    const agentPreset = sessionAgentPreset();
    return jsonOf({
      presets: Object.entries(s.presets)
        .map(([id, p]) => rowOf(id, p, agentPreset))
        .sort((a, b) => a.name.localeCompare(b.name)),
      global: s.global,
      session: hasSession
        ? {
            sessionId,
            presetId: Object.prototype.hasOwnProperty.call(s.assignments, sessionId)
              ? s.assignments[sessionId]
              : undefined,
            agentPreset: agentPreset ?? null,
          }
        : null,
      effective: hasSession
        ? (() => {
            const found = presetForSession({
              sessionId,
              assignments: s.assignments,
              global: s.global,
              presets: s.presets,
            });
            if (!found || !found.preset) return found;
            const variant = variantOf(found.preset, agentPreset);
            return {
              ...found,
              agentPreset: agentPreset ?? null,
              signature: presetSignature(found.preset),
              variant,
              preset: {
                ...found.preset,
                prompts: variant.prompts,
                selection: variant.selection,
                signature: presetSignature(found.preset),
                label: presetLabel(found.preset),
              },
            };
          })()
        : null,
      agentPresets: roster,
      notices: typeof getNotices === "function" ? getNotices() : [],
    });
  }

  if (request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      diag.lastPresets = "bad-json";
      return jsonOf({ error: "请求体不是合法 JSON" }, 400);
    }
    const action = typeof body?.action === "string" ? body.action : "";
    /** 这次写的是哪个 Agent 预设的变体（null = 通用）。 */
    const targetAgentPreset =
      typeof body?.agentPreset === "string" && body.agentPreset ? body.agentPreset : null;

    const readContent = () => {
      const out = {};
      const tagSelection = (raw) => {
        const selection = normalizeSelection(raw);
        // 改写正文永远放 state.sectionOverrides，预设只留 tag。
        return { ...selection, sections: {} };
      };
      if ("prompts" in (body ?? {})) {
        const prompts = Array.isArray(body.prompts) ? body.prompts : [];
        const unknown = prompts.filter((x) => typeof x !== "string" || !libraryOf(ctx).has(x));
        if (unknown.length > 0) return { error: `提示词库里没有：${unknown.join("、")}` };
        out.prompts = prompts;
      }
      if ("sections" in (body ?? {})) {
        out.selection = tagSelection(
          body.sections && typeof body.sections === "object" && !Array.isArray(body.sections)
            ? selectionFromSectionsInput(body.sections)
            : normalizeSelection(null),
        );
      }
      if ("selection" in (body ?? {})) {
        out.selection = tagSelection(body.selection);
      }
      return out;
    };

    const emptySelectionProblem = (content) => {
      const available = Array.isArray(body?.availableNative) ? body.availableNative : [];
      if (available.length === 0) return null; // 不知道 → 不拦
      const raw = body?.selection && typeof body.selection === "object" ? body.selection : {};
      const sel = {
        listed: Array.isArray(raw.listed) ? raw.listed : [],
        excluded: Array.isArray(raw.excluded) ? raw.excluded : [],
        sections: { ...(raw.sections && typeof raw.sections === "object" ? raw.sections : {}) },
      };
      if (content.selection) {
        sel.listed = content.selection.listed;
        sel.excluded = content.selection.excluded;
        sel.sections = content.selection.sections;
      }
      return isEmptySelection({ selection: sel, availableNative: available })
        ? "这张清单里一段都不会进系统提示词 —— 至少勾一段原生段落，或者挂一条自己的提示词。"
        : null;
    };

    if (action === "save") {
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!name) {
        diag.lastPresets = "missing-name";
        return jsonOf({ error: "缺少预设名字" }, 400);
      }
      const content = readContent();
      if (content.error) {
        diag.lastPresets = "unknown-prompt";
        return jsonOf({ error: content.error }, 400);
      }
      {
        const empty = emptySelectionProblem(content);
        if (empty) {
          diag.lastPresets = "empty-selection";
          return jsonOf({ ok: false, outcome: "empty-selection", error: empty }, 400);
        }
      }
      const s = readState();
      const id = presetId(name, Object.keys(s.presets));
      // 先把预设建出来（名字/时间），再把这次的内容写进目标变体。
      let preset = capturePreset({
        name,
        note: typeof body?.note === "string" ? body.note : "",
      });
      if (targetAgentPreset || "prompts" in (body ?? {}) || "selection" in (body ?? {}) || "sections" in (body ?? {})) {
        preset = setVariant(preset, targetAgentPreset, {
          prompts: content.prompts ?? [],
          selection: content.selection ?? normalizeSelection(null),
        });
      }
      writeState({ presets: { ...s.presets, [id]: preset } });
      diag.lastPresets = `save:${id}${targetAgentPreset ? `@${targetAgentPreset}` : ""}`;
      return jsonOf({
        ok: true,
        id,
        agentPreset: targetAgentPreset,
        preset: rowOf(id, preset, targetAgentPreset),
      });
    }

    if (action === "update") {
      const id = typeof body?.id === "string" ? body.id : "";
      const s = readState();
      const preset = s.presets[id];
      if (!preset) {
        diag.lastPresets = "unknown-preset";
        return jsonOf({ error: `没有这条预设：${id}`, known: Object.keys(s.presets) }, 404);
      }
      const content = readContent();
      if (content.error) {
        diag.lastPresets = "unknown-prompt";
        return jsonOf({ error: content.error }, 400);
      }
      if ("sections" in (body ?? {}) || "selection" in (body ?? {})) {
        const empty = emptySelectionProblem(content);
        if (empty) {
          diag.lastPresets = "empty-selection";
          return jsonOf({ ok: false, outcome: "empty-selection", error: empty }, 400);
        }
      }
      const name =
        typeof body?.name === "string" && body.name.trim() ? body.name.trim() : preset.name;
      let next = preset;
      if (content.prompts !== undefined || content.selection !== undefined) {
        next = setVariant(next, targetAgentPreset, {
          ...(content.prompts !== undefined ? { prompts: content.prompts } : {}),
          ...(content.selection !== undefined ? { selection: content.selection } : {}),
        });
      }
      const nextId = presetId(name, Object.keys(s.presets).filter((x) => x !== id));
      const nextPresets = { ...s.presets };
      delete nextPresets[id];
      nextPresets[nextId] = { ...next, name };
      const patch = { presets: nextPresets };
      if (nextId !== id) {
        if (s.global.presetId === id) patch.global = { ...s.global, presetId: nextId };
        const nextAssign = {};
        let touched = false;
        for (const [sid, v] of Object.entries(s.assignments)) {
          if (v === id) {
            nextAssign[sid] = nextId;
            touched = true;
          } else nextAssign[sid] = v;
        }
        if (touched) patch.assignments = nextAssign;
      }
      writeState(patch);
      syncInjector(ctx);
      diag.lastPresets = `update:${id}->${nextId}${targetAgentPreset ? `@${targetAgentPreset}` : ""}`;
      return jsonOf({
        ok: true,
        id: nextId,
        oldId: id,
        name,
        agentPreset: targetAgentPreset,
        preset: rowOf(nextId, nextPresets[nextId], targetAgentPreset),
      });
    }

    if (action === "delete-variant") {
      const id = typeof body?.id === "string" ? body.id : "";
      const s = readState();
      const preset = s.presets[id];
      if (!preset) {
        diag.lastPresets = "unknown-preset";
        return jsonOf({ error: `没有这条预设：${id}`, known: Object.keys(s.presets) }, 404);
      }
      if (!targetAgentPreset) {
        diag.lastPresets = "missing-agent-preset";
        return jsonOf({ error: "要删的是哪个 Agent 预设的独立配置？缺 agentPreset" }, 400);
      }
      const next = removeVariant(preset, targetAgentPreset);
      writeState({ presets: { ...s.presets, [id]: next } });
      syncInjector(ctx);
      diag.lastPresets = `delete-variant:${id}@${targetAgentPreset}`;
      return jsonOf({
        ok: true,
        id,
        agentPreset: targetAgentPreset,
        preset: rowOf(id, next, targetAgentPreset),
      });
    }

    if (action === "anchor") {
      const id = typeof body?.id === "string" ? body.id : "";
      const promptId = typeof body?.promptId === "string" ? body.promptId : "";
      const after = typeof body?.after === "string" && body.after ? body.after : "__end__";
      const s = readState();
      const preset = s.presets[id];
      if (!preset) {
        diag.lastPresets = "unknown-preset";
        return jsonOf({ error: `没有这条预设：${id}`, known: Object.keys(s.presets) }, 404);
      }
      if (!promptId) {
        diag.lastPresets = "missing-prompt";
        return jsonOf({ error: "缺 promptId" }, 400);
      }
      // 给这个 Agent 预设记一份插入位置；还没独立配置就先以「通用」为底稿建一份。
      const variant = variantOf(preset, targetAgentPreset);
      const next = setVariant(preset, targetAgentPreset, {
        prompts: variant.prompts,
        selection: variant.selection,
        anchors: { ...(variant.anchors ?? {}), [promptId]: after },
      });
      writeState({ presets: { ...s.presets, [id]: next } });
      syncInjector(ctx);
      diag.lastPresets = `anchor:${id}@${targetAgentPreset ?? "generic"}:${promptId}=${after}`;
      return jsonOf({ ok: true, id, agentPreset: targetAgentPreset, promptId, after });
    }

    if (action === "delete") {
      const id = typeof body?.id === "string" ? body.id : "";
      const s = readState();
      if (!s.presets[id]) {
        diag.lastPresets = "unknown-preset";
        return jsonOf({ error: `没有这条预设：${id}`, known: Object.keys(s.presets) }, 404);
      }
      const nextPresets = { ...s.presets };
      delete nextPresets[id];
      const patch = { presets: nextPresets };
      if (s.global.presetId === id) patch.global = { ...s.global, presetId: null };
      const nextAssign = {};
      let touched = false;
      for (const [sid, v] of Object.entries(s.assignments)) {
        if (v === id) touched = true;
        else nextAssign[sid] = v;
      }
      if (touched) patch.assignments = nextAssign;
      writeState(patch);
      syncInjector(ctx);
      diag.lastPresets = `delete:${id}`;
      return jsonOf({ ok: true, id });
    }

    if (action === "apply") {
      const id = typeof body?.id === "string" ? body.id : "";
      const s = readState();
      const preset = s.presets[id];
      if (!preset) {
        diag.lastPresets = "unknown-preset";
        return jsonOf({ error: `没有这条预设：${id}`, known: Object.keys(s.presets) }, 404);
      }
      const target = body?.target === "session" ? "session" : "global";
      if (target === "session" && !hasSession) {
        diag.lastPresets = "missing-session";
        return jsonOf({ error: "挂到会话上必须带 ?session=<sessionId>" }, 400);
      }
      if (target === "global") {
        writeState({
          global: { ...s.global, presetId: id, enabled: true },
        });
      } else {
        writeState({ assignments: { ...s.assignments, [sessionId]: id } });
      }
      syncInjector(ctx);
      diag.lastPresets = `apply:${target}:${id}`;
      return jsonOf({
        ok: true,
        id,
        name: preset.name,
        target,
        label: presetLabel(preset),
        applied: {
          prompts: preset.prompts.length,
          sections: Object.keys(preset.selection?.sections ?? {}).length,
          variants: Object.keys(preset.byAgentPreset ?? {}).length,
          signature: presetSignature(preset),
        },
      });
    }

    diag.lastPresets = "bad-action";
    return jsonOf(
      {
        error: `action 必须是 save / update / delete-variant / delete / apply，收到 ${JSON.stringify(action)}`,
      },
      400,
    );
  }

  return null;
}
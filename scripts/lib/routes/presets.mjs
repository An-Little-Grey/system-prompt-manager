// Preset CRUD and application to the global or session scope.
//
// v0.4.0：预设按 **Agent 预设** 分别存内容（`byAgentPreset`），顶层
// `prompts` / `selection` 是「通用」（没单独配的 Agent 预设用它）。
// 这个文件负责：
//   · 告诉界面有哪些 Agent 预设可选（roster）；
//   · 读写某条预设下**某一个 Agent 预设**的那份内容；
//   · 应用预设（全局 / 会话）—— 应用的是「预设」，具体用哪份内容在注入时
//     按会话的 Agent 预设决定。
import { isSafeKey } from "../safe-keys.mjs";

const MAX_AGENT_PRESET_ID = 80;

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
    storeOf,
    serializePresetBundle,
    parsePresetBundle,
    dshVersion,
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
    // ── 导出成 Markdown 预设包（?export=1&id=<预设 id>）────────────────────
    // 一次导出**整条预设**：通用层 + 每个 Agent 预设的变体 + 用到的改写正文。
    if (url.searchParams.get("export") === "1") {
      const id = url.searchParams.get("id") || "";
      const exporting = readState();
      const preset = exporting.presets[id];
      if (!preset) {
        diag.lastPresets = "export-unknown-preset";
        return jsonOf({ error: "没有这条预设", known: Object.keys(exporting.presets) }, 404);
      }
      const library = libraryOf(ctx);
      const usedIds = new Set(Array.isArray(preset.prompts) ? preset.prompts : []);
      const variants = preset.byAgentPreset ?? {};
      for (const variant of Object.values(variants)) {
        for (const pid of variant?.prompts ?? []) usedIds.add(pid);
      }
      // 缺正文的条目（库被删过）不能静默跳过 —— 否则导出的包里变体还引用着
      // 这个 id，导入时会被判成「引用了包里没有的提示词」而整包拒收。
      const missingIds = [...usedIds].filter((pid) => !library.resolve(pid));
      if (missingIds.length > 0) {
        diag.lastPresets = "export-missing-prompt";
        return jsonOf(
          {
            error:
              "提示词库里缺少这些提示词，先补回或从预设里移除后再导出：" +
              missingIds.join("、"),
            missing: missingIds,
          },
          400,
        );
      }
      const prompts = [...usedIds].map((pid) => library.resolve(pid)).filter(Boolean);
      // 改写正文：任何一层勾过就带上，否则导入方会「有 tag 没正文」。
      const listed = new Set(preset.selection?.listed ?? []);
      for (const variant of Object.values(variants)) {
        for (const name of variant?.selection?.listed ?? []) listed.add(name);
      }
      const sectionOverrides = Object.fromEntries(
        Object.entries(exporting.sectionOverrides ?? {}).filter(([name]) => listed.has(name)),
      );
      // v0.9.2：按 Agent 预设独立的改写正文也要带上。
      //
      // 某个 Agent 预设下改过正文后，state.sectionOverridesByAgentPreset[ap]
      // 会存一份独立表（不再回退通用表）。导出只带 sectionOverrides 的话，
      // 导入方拿通用那份顶替 —— chat / unrestricted 等预设的专属改写会丢。
      //
      // 只带这个 Agent 预设当前真正用到的段（有变体用变体的 listed，没有就
      // 沿通用）；跟通用表完全一致的不必单独带（导入后回退通用即可）。
      const sectionOverridesByAgentPreset = {};
      for (const [agentPreset, table] of Object.entries(
        exporting.sectionOverridesByAgentPreset ?? {},
      )) {
        if (!table || typeof table !== "object" || Array.isArray(table)) continue;
        const variant = variants[agentPreset];
        const layerListed = new Set(
          (variant ? variant.selection?.listed : preset.selection?.listed) ?? [],
        );
        const own = {};
        let differs = false;
        for (const name of layerListed) {
          const value = table[name];
          if (value) own[name] = value;
          const shared = exporting.sectionOverrides?.[name];
          if (
            (value?.text ?? null) !== (shared?.text ?? null) ||
            (value?.action ?? "replace") !== (shared?.action ?? "replace")
          ) {
            differs = true;
          }
        }
        if (differs) sectionOverridesByAgentPreset[agentPreset] = own;
      }
      let markdown;
      try {
        markdown = serializePresetBundle({
          preset,
          prompts,
          sectionOverrides,
          sectionOverridesByAgentPreset,
          dshVersion: typeof dshVersion === "function" ? dshVersion() : null,
        });
      } catch (err) {
        diag.lastPresets = "export-failed";
        return jsonOf({ error: err?.message ?? String(err) }, 400);
      }
      diag.lastPresets = `export:${id}`;
      return new Response(markdown, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="${encodeURIComponent(preset.name || "preset")}.md"`,
          "cache-control": "no-store",
        },
      });
    }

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
    if (
      targetAgentPreset &&
      (!isSafeKey(targetAgentPreset) || targetAgentPreset.length > MAX_AGENT_PRESET_ID)
    ) {
      diag.lastPresets = "bad-agent-preset";
      return jsonOf({ ok: false, error: "agentPreset 不合法" }, 400);
    }

    // ── 导入 Markdown 预设包：先预览（import-preview）再落盘（import-commit）──
    //
    // 两段式是**故意的**：导入会写提示词库 + 预设 + 改写正文三处，
    // 一定要让用户先看见「包里有什么、跟现有的撞不撞」，再决定写不写。
    if (action === "import-preview" || action === "import-commit") {
      let bundle;
      try {
        bundle = parsePresetBundle(body?.markdown);
      } catch (err) {
        diag.lastPresets = "import-bad-bundle";
        return jsonOf({ error: err?.message ?? String(err) }, 400);
      }
      const incoming = bundle.preset;
      const state = readState();
      const library = libraryOf(ctx);
      const store = storeOf(ctx);
      if (!library || !store) {
        diag.lastPresets = "import-no-library";
        return jsonOf({ error: "提示词库还没就绪，稍后再试" }, 503);
      }
      const rawEntries = typeof library.raw === "function" ? library.raw() || [] : [];
      const existingById = new Map(rawEntries.map((entry) => [entry.id, entry]));

      const promptConflicts = [];
      for (const p of incoming.prompts) {
        if (!existingById.has(p.id)) continue;
        const current = library.resolve(p.id);
        const sameOwner =
          (typeof current?.agentPreset === "string" && current.agentPreset
            ? current.agentPreset
            : null) === (p.agentPreset || null);
        if ((current?.text ?? "") !== p.text || !sameOwner) {
          promptConflicts.push({
            id: p.id,
            name: p.name,
            type: "prompt",
            reason: sameOwner ? "正文不同" : "正文或作用域不同",
          });
        }
      }
      const sectionConflicts = [];
      for (const [name, value] of Object.entries(incoming.sectionOverrides ?? {})) {
        const current = state.sectionOverrides?.[name];
        if (current && current.text !== value.text) {
          sectionConflicts.push({ name, type: "section", reason: "改写正文不同" });
        }
      }
      for (const [agentPreset, table] of Object.entries(
        incoming.sectionOverridesByAgentPreset ?? {},
      )) {
        const existingTable = state.sectionOverridesByAgentPreset?.[agentPreset];
        for (const [name, value] of Object.entries(table)) {
          // 独立表存在时不再回退通用表；没有独立表时当前生效的就是通用表。
          const current = existingTable ? existingTable[name] : state.sectionOverrides?.[name];
          if (current && current.text !== value.text) {
            sectionConflicts.push({
              name,
              type: "section",
              agentPreset,
              reason: `Agent 预设「${agentPreset}」的改写正文不同`,
            });
          }
        }
      }
      const rewriteNames = new Set(Object.keys(incoming.sectionOverrides ?? {}));
      for (const table of Object.values(incoming.sectionOverridesByAgentPreset ?? {})) {
        for (const name of Object.keys(table)) rewriteNames.add(name);
      }
      const preview = {
        name: incoming.name,
        prompts: incoming.prompts.length,
        rewrites: rewriteNames.size,
        variants: Object.keys(incoming.byAgentPreset ?? {}).length,
        formatVersion: bundle.version,
        dshVersion: bundle.dshVersion,
        conflicts: {
          name: Object.values(state.presets).some((p) => p.name === incoming.name),
          prompts: promptConflicts,
          sections: sectionConflicts,
        },
      };
      if (action === "import-preview") {
        diag.lastPresets = "import-preview";
        return jsonOf({ ok: true, preview });
      }

      let rename =
        typeof body?.name === "string" && body.name.trim() ? body.name.trim() : incoming.name;
      // 同名预设自动改名，避免列表里出现两条同名组合分不清是哪条。
      if (Object.values(state.presets).some((p) => p && p.name === rename)) {
        const base = rename;
        let n = 1;
        rename = `${base}（导入）`;
        while (Object.values(state.presets).some((p) => p && p.name === rename)) {
          n += 1;
          rename = `${base}（导入 ${n}）`;
        }
      }
      const taken = new Set(existingById.keys());
      const incomingIds = new Set(incoming.prompts.map((p) => p.id));
      const promptIdMap = {};
      const promptPlan = [];
      for (const p of incoming.prompts) {
        let id = p.id;
        // 同 id 且正文不同 → 另存一份，**不覆盖**用户现有的那条。
        const existing = existingById.get(id);
        const existingOwner = existing?.agentPreset ?? null;
        const sameOwner = existingOwner === (p.agentPreset || null);
        const hasExisting = existingById.has(id);
        const differs = (library.resolve(id)?.text ?? "") !== p.text || !sameOwner;
        if (hasExisting && differs) {
          let n = 2;
          id = `${p.id}-imported`;
          // 避开「现有库里的 id」和「包里后面的其它提示词 id」，
          // 否则两个条目可能落到同一个 id 上，后一个被静默跳过。
          while (taken.has(id) || incomingIds.has(id)) id = `${p.id}-imported-${n++}`;
        } else if (hasExisting) {
          // 同 id、同作用域、正文也一样：沿用现有条目，不重写。
          promptIdMap[p.id] = id;
          continue;
        } else if (taken.has(id)) {
          let n = 2;
          const base = id;
          while (taken.has(id)) id = `${base}-${n++}`;
        }
        promptIdMap[p.id] = id;
        taken.add(id);
        promptPlan.push({ p, id });
      }

      const createdIds = [];
      const rollbackCreated = () => {
        if (createdIds.length === 0 || typeof store.remove !== "function") return;
        for (const cid of createdIds) {
          try {
            store.remove(cid);
          } catch {
            /* 回滚尽力而为 */
          }
        }
        if (typeof library.reload === "function") library.reload();
      };
      const writeInputOf = (item) => ({
        id: item.id,
        name: item.p.name,
        description: item.p.description,
        mode: item.p.mode,
        text: item.p.text,
        after: item.p.after,
        agentPreset: item.p.agentPreset || null,
      });

      if (promptPlan.length > 0) {
        if (typeof store.saveMany === "function") {
          const saved = store.saveMany(promptPlan.map(writeInputOf));
          if (!saved?.ok) {
            diag.lastPresets = "import-save-prompt-failed";
            return jsonOf({ error: saved?.error || "写入提示词失败" }, 400);
          }
          createdIds.push(...(Array.isArray(saved.ids) ? saved.ids : []));
        } else {
          for (const item of promptPlan) {
            const result = store.save(writeInputOf(item));
            if (!result?.ok) {
              rollbackCreated();
              diag.lastPresets = "import-save-prompt-failed";
              return jsonOf(
                { error: result?.error || `提示词「${item.id}」写入失败` },
                400,
              );
            }
            const actualId = typeof result.id === "string" && result.id ? result.id : item.id;
            if (actualId !== item.id) {
              for (const [oldId, mapped] of Object.entries(promptIdMap)) {
                if (mapped === item.id) promptIdMap[oldId] = actualId;
              }
            }
            createdIds.push(actualId);
          }
        }
      }
      if (typeof library.reload === "function") library.reload();

      const mapIds = (ids) => (Array.isArray(ids) ? ids : []).map((x) => promptIdMap[x] || x);
      const remapAnchors = (anchors) =>
        Object.fromEntries(
          Object.entries(anchors ?? {}).map(([pid, after]) => [promptIdMap[pid] || pid, after]),
        );

      let preset = capturePreset({
        name: rename,
        note: incoming.note || "",
        prompts: mapIds(incoming.genericPrompts),
        selection: normalizeSelection(incoming.selection),
        anchors: remapAnchors(incoming.anchors),
      });
      for (const [agentPreset, variant] of Object.entries(incoming.byAgentPreset ?? {})) {
        preset = setVariant(preset, agentPreset, {
          prompts: mapIds(variant.prompts),
          selection: normalizeSelection(variant.selection),
          anchors: remapAnchors(variant.anchors),
        });
      }

      const id = presetId(rename, Object.keys(state.presets));
      const sections =
        body?.overwriteSections === true
          ? incoming.sectionOverrides
          : Object.fromEntries(
              Object.entries(incoming.sectionOverrides ?? {}).filter(
                ([name]) =>
                  !sectionConflicts.some((x) => !x.agentPreset && x.name === name),
              ),
            );
      // 按 Agent 预设独立的改写正文：写成 state.sectionOverridesByAgentPreset。
      // 冲突默认保留本地内容；还没有独立表时把本地生效的通用改写带进新表，
      // 否则新建独立表会让本地这条改写在当前 Agent 预设下失效。
      const incomingScoped = incoming.sectionOverridesByAgentPreset ?? {};
      const scopedPatch = {};
      let scopedApplied = 0;
      for (const [agentPreset, table] of Object.entries(incomingScoped)) {
        const existingTable =
          state.sectionOverridesByAgentPreset?.[agentPreset] &&
          typeof state.sectionOverridesByAgentPreset[agentPreset] === "object" &&
          !Array.isArray(state.sectionOverridesByAgentPreset[agentPreset])
            ? state.sectionOverridesByAgentPreset[agentPreset]
            : null;
        const nextTable = existingTable ? { ...existingTable } : {};
        for (const [name, value] of Object.entries(table)) {
          const current = existingTable ? existingTable[name] : state.sectionOverrides?.[name];
          const conflict = !!(current && current.text !== value.text);
          if (conflict && body?.overwriteSections !== true) {
            if (!existingTable && current) nextTable[name] = { ...current };
            continue;
          }
          nextTable[name] = {
            action: "replace",
            text: value.text,
            original: value.original,
            originalHash: value.originalHash,
            savedAt: value.savedAt,
            acceptedDrift: value.acceptedDrift === true,
          };
          scopedApplied += 1;
        }
        scopedPatch[agentPreset] = nextTable;
      }
      const patch = {
        presets: { ...state.presets, [id]: preset },
        sectionOverrides: { ...state.sectionOverrides, ...sections },
      };
      if (Object.keys(scopedPatch).length > 0) {
        patch.sectionOverridesByAgentPreset = {
          ...(state.sectionOverridesByAgentPreset ?? {}),
          ...scopedPatch,
        };
      }
      const wrote = writeState(patch);
      if (wrote === false) {
        rollbackCreated();
        diag.lastPresets = "import-write-state-failed";
        return jsonOf({ error: "写入状态文件失败，导入已中止" }, 500);
      }
      syncInjector(ctx);
      diag.lastPresets = `import:${id}`;
      return jsonOf({
        ok: true,
        id,
        name: rename,
        formatVersion: bundle.version,
        preview,
        applied: {
          prompts: incoming.prompts.length,
          rewrites: Object.keys(sections).length + scopedApplied,
          variants: Object.keys(incoming.byAgentPreset ?? {}).length,
        },
      });
    }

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
        const lib = libraryOf(ctx);
        const wrongScope =
          typeof lib.resolve === "function"
            ? prompts.filter((id) => {
                const one = lib.resolve(id);
                return one && one.agentPreset && one.agentPreset !== targetAgentPreset;
              })
            : [];
        if (wrongScope.length > 0) {
          return {
            error: `这些提示词只属于别的 Agent 预设，不能挂到当前预设：${wrongScope.join("、")}`,
          };
        }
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
      if (s.global.presetId === id) {
        // 全局指针指向被删的预设：同时关掉全局开关，避免留下「开着但没有预设」
        // 这种 /global 接口本身不允许的状态。
        patch.global = { ...s.global, presetId: null, enabled: false };
      }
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

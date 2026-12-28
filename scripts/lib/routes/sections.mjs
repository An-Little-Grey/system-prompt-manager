// Read and mutate native system-prompt sections.
//
// v0.4.0：段落清单按 **Agent 预设** 分开读、分开记 tag。
//   · GET  `?agentPreset=<id>` → 读该预设此刻的原生段落（活着的会话优先，
//     没有就走预设 scope 冷读），并用该预设对应变体的 tag 清单做投影；
//   · 不带参数时退回「默认 Agent 预设」，不再随手拿第一条存活会话。
//   · 改写**正文**在「通用」下存 state.sectionOverrides；在某个 Agent 预设下
//     存 state.sectionOverridesByAgentPreset[ap]。第一次在该预设下写时复制
//     通用表，之后独立 —— 其他预设看不到这里的修改。
import {
  effectiveSectionOverrides,
  writableSectionOverrides,
} from "../section-overrides.mjs";
import { isSafeKey } from "../safe-keys.mjs";

const MAX_AGENT_PRESET_ID = 80;

function storedRewriteRows(overrides) {
  return Object.entries(overrides ?? {}).map(([name, override]) => ({
    name,
    index: null,
    status: "pending",
    drifted: false,
    driftAcknowledged: override?.acceptedDrift === true,
    original: override?.original ?? "",
    originalHash: override?.originalHash ?? "",
    basedOn: override?.original ?? "",
    basedOnHash: override?.originalHash ?? "",
    action: "replace",
    text: override?.text ?? "",
    savedAt: override?.savedAt ?? "",
  }));
}

export async function handleSections(request, url, deps) {
  const {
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
    readSectionsForPreset,
    agentPresetOfSession,
    defaultAgentPreset,
    agentPresetName,
    listAgentPresets,
    syncInjector,
  } = deps;
  if (url.pathname !== SECTIONS_PATH) return null;
  const sessionId = url.searchParams.get("session") ?? undefined;

  // 先把 Agent 预设名单读一次（填缓存）—— 否则「默认预设」这一刻还是 null，
  // 就只能退回「随便找一条存活会话」的老行为。
  if (typeof listAgentPresets === "function") {
    try {
      await listAgentPresets();
    } catch {
      /* 没有这个服务就按「只有通用」处理 */
    }
  }

  /** 这次读/写的是哪个 Agent 预设（缺省 = 默认预设）。 */
  function targetAgentPreset(body) {
    const fromBody = body && typeof body.agentPreset === "string" ? body.agentPreset : "";
    const fromQuery = url.searchParams.get("agentPreset") ?? "";
    const fromSession = typeof agentPresetOfSession === "function" ? agentPresetOfSession(sessionId) : null;
    const fallback = typeof defaultAgentPreset === "function" ? defaultAgentPreset() : null;
    return fromBody || fromQuery || fromSession || fallback || null;
  }

  /**
   * 这次改写正文该落在哪个作用域。
   *
   * 跟 targetAgentPreset 分开：通用视图为了展示原生段落，读的是默认
   * Agent 预设的段落（display），但改写正文/勾选清单应落在「通用」本身
   * （scope = null），不能写进默认 Agent 预设的独立配置里。
   * 没显式传 scope 的旧调用仍按 display 处理，保持兼容。
   */
  function targetScopeAgentPreset(body, displayAgentPreset) {
    if (body && Object.prototype.hasOwnProperty.call(body, "scopeAgentPreset")) {
      const value = typeof body.scopeAgentPreset === "string" ? body.scopeAgentPreset : "";
      return isSafeKey(value) && value.length <= MAX_AGENT_PRESET_ID ? value : null;
    }
    if (url.searchParams.has("scopeAgentPreset")) {
      const fromQuery = url.searchParams.get("scopeAgentPreset") ?? "";
      return isSafeKey(fromQuery) && fromQuery.length <= MAX_AGENT_PRESET_ID ? fromQuery : null;
    }
    return displayAgentPreset;
  }

  /** 这个作用域有没有独立存过改写正文（通用作用域不算）。 */
  function hasOwnScopeOverrides(state, scopeAgentPreset) {
    const table = scopeAgentPreset
      ? state?.sectionOverridesByAgentPreset?.[scopeAgentPreset]
      : null;
    return !!(table && typeof table === "object" && Object.keys(table).length > 0);
  }

  /** 该 Agent 预设的原生段落；活着的会话优先，其次冷读预设 scope。 */
  async function nativeSections(agentPreset) {
    if (agentPreset && typeof readSectionsForPreset === "function") {
      const found = await readSectionsForPreset(agentPreset);
      if (found && found.outcome === "ok") return found;
      if (found) return found; // 有结论（比如 assemble 抛错）就照它报
      // 冷读拿不到：退回「按会话读」，但把没读到的原因留给调用方判断
      return null;
    }
    return injector.listSections(sessionId);
  }

  /** 生效的预设 + 该 Agent 预设的变体（tag 清单）。 */
  function activeSelection(agentPreset, scopeAgentPreset = agentPreset) {
    const state = readState();
    const foundPreset = presetForSession({
      sessionId,
      assignments: state.assignments,
      global: state.global,
      presets: state.presets,
    });
    const variant = foundPreset?.preset ? variantOf(foundPreset.preset, scopeAgentPreset) : null;
    return {
      state,
      foundPreset,
      variant,
      sel: {
        ...(variant ? variant.selection : normalizeSelection(null)),
        sections: effectiveSectionOverrides(state, scopeAgentPreset),
      },
    };
  }

  function viewOf({ agentPreset, scopeAgentPreset, found, state, sel }) {
    const liveTextOf = (name) => found.sections.find((s) => s.name === name)?.text ?? "";
    const indexOf = (name) => found.sections.findIndex((s) => s.name === name);
    const asRow = (row, status) => {
      const ov = sel.sections?.[row.name];
      return {
        name: row.name,
        index: indexOf(row.name),
        status,
        drifted: row.drifted === true,
        driftAcknowledged: ov?.acceptedDrift === true,
        original: liveTextOf(row.name),
        originalHash: "",
        basedOn: ov?.original ?? "",
        basedOnHash: "",
        action: status === "apply" || status === "pending" ? "replace" : null,
        text: row.text ?? "",
        savedAt: ov?.savedAt ?? "",
      };
    };
    const projected = projectSelection({
      native: found.sections.map((s) => ({ name: s.name, text: s.text ?? "" })),
      selection: sel,
    });
    const appliedRows = projected.plan.filter((r) => r.mode === "edited").map((r) => asRow(r, "apply"));
    const pendingRows = projected.plan.filter((r) => r.mode === "pending").map((r) => asRow(r, "pending"));
    // 「原生段没勾选」= 取消勾选 → 这一段不进提示词。它**不是改写**：
    // 以前这里把 dropped 混进 applied，界面就把未勾选的原生段显示成「已改写」。
    const excludedRows = projected.plan.filter((r) => r.mode === "dropped").map((r) => asRow(r, "excluded"));
    const untouchedRows = projected.plan.filter((r) => r.mode === "native").map((r) => asRow(r, "untouched"));
    const staleRows = (projected.stale ?? []).map((r) => asRow(r, "stale"));
    const summaryBits = [];
    if (appliedRows.length > 0) summaryBits.push(`改 ${appliedRows.length} 段`);
    if (excludedRows.length > 0) summaryBits.push(`未勾选 ${excludedRows.length} 段`);
    return {
      outcome: "ok",
      agentPreset: agentPreset ?? null,
      scopeHasOwnOverrides: hasOwnScopeOverrides(state, scopeAgentPreset),
      agentPresetName: typeof agentPresetName === "function" && agentPreset ? agentPresetName(agentPreset) : "",
      sectionSource: found.source ?? "session",
      agentId: found.agentId ?? null,
      summary: summaryBits.length > 0 ? summaryBits.join(" · ") : "全部原生",
      applied: appliedRows,
      pending: pendingRows,
      excluded: excludedRows,
      drifted: appliedRows.filter((r) => r.drifted),
      stale: staleRows,
      untouched: untouchedRows,
      availableNative: found.sections.map((s) => s.name),
      excludedSections: Array.isArray(sel?.excluded) ? sel.excluded : [],
      emptySlots: findEmptySlots(found.sections),
      slotTotal: SECTION_SLOTS.length,
      effectiveOverrides: sel.sections,
      globalOverrides: sel.sections,
      sessionOverrides: {},
      effectivePresetId: null,
      effectivePresetSignature: null,
      counts: {
        applied: appliedRows.length,
        drifted: appliedRows.filter((r) => r.drifted).length,
        excluded: excludedRows.length,
        stale: staleRows.length,
        untouched: untouchedRows.length,
        total: found.sections.length,
      },
      actions: OVERRIDE_ACTIONS,
    };
  }

  if (request.method === "GET") {
    const agentPreset = targetAgentPreset(null);
    const scopeAgentPreset = targetScopeAgentPreset(null, agentPreset);
    const found = await nativeSections(agentPreset);
    const { state, foundPreset, sel } = activeSelection(agentPreset, scopeAgentPreset);
    if (!found || found.outcome !== "ok") {
      const pendingRows = storedRewriteRows(sel.sections);
      return jsonOf({
        outcome: "stored-only",
        error:
          (found && found.error) ||
          (agentPreset
            ? `读不到「${agentPreset}」这个 Agent 预设的原生段落 —— 打开一个使用它的会话，或稍后再试。`
            : "当前没有打开的会话，暂时无法读取原生系统提示词。"),
        agentPreset: agentPreset ?? null,
        scopeAgentPreset: scopeAgentPreset ?? null,
        scopeHasOwnOverrides: hasOwnScopeOverrides(state, scopeAgentPreset),
        agentPresetName: typeof agentPresetName === "function" && agentPreset ? agentPresetName(agentPreset) : "",
        agentId: (found && found.agentId) ?? null,
        summary: pendingRows.length > 0 ? `已保存 ${pendingRows.length} 段改写` : "等待读取原生段落",
        applied: [],
        pending: pendingRows,
        excluded: [],
        drifted: [],
        stale: [],
        untouched: [],
        availableNative: [],
        excludedSections: Array.isArray(sel?.excluded) ? sel.excluded : [],
        emptySlots: [],
        slotTotal: SECTION_SLOTS.length,
        effectiveOverrides: sel.sections,
        globalOverrides: sel.sections,
        sessionOverrides: {},
        effectivePresetId: foundPreset?.id ?? null,
        effectivePresetSignature: foundPreset?.preset ? presetSignature(foundPreset.preset) : null,
        counts: { applied: 0, drifted: 0, excluded: 0, stale: 0, untouched: 0, total: pendingRows.length },
        actions: OVERRIDE_ACTIONS,
      });
    }
    diag.lastSections = found.outcome;
    const view = viewOf({ agentPreset, scopeAgentPreset, found, state, sel });
    view.scopeAgentPreset = scopeAgentPreset ?? null;
    view.effectivePresetId = foundPreset?.id ?? null;
    view.effectivePresetSignature = foundPreset?.preset ? presetSignature(foundPreset.preset) : null;
    return jsonOf(view);
  }

  if (request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      diag.lastSections = "bad-json";
      return jsonOf({ error: "请求体不是合法 JSON" }, 400);
    }

    const name = typeof body?.name === "string" ? body.name : "";
    const action = typeof body?.action === "string" ? body.action : "";
    if (!name) {
      diag.lastSections = "missing-name";
      return jsonOf({ error: "缺少 name" }, 400);
    }
    if (!["restore", "replace", "delete", "disable", "acknowledge"].includes(action)) {
      diag.lastSections = "bad-action";
      return jsonOf(
        {
          error: `action 必须是 replace / delete / disable / restore / acknowledge，收到 ${JSON.stringify(action)}`,
        },
        400,
      );
    }
    if (action === "replace" && typeof body?.text !== "string") {
      diag.lastSections = "missing-text";
      return jsonOf({ error: "replace 需要 text" }, 400);
    }

    const agentPreset = targetAgentPreset(body);
    const scopeAgentPreset = targetScopeAgentPreset(body, agentPreset);
    const foundLive = await nativeSections(agentPreset);
    const live = foundLive && foundLive.outcome === "ok"
      ? foundLive.sections.find((s) => s.name === name)
      : undefined;
    const before = readState();
    const previousOverride = effectiveSectionOverrides(before, scopeAgentPreset)[name];
    const liveText = typeof live?.text === "string" ? live.text : previousOverride?.original ?? "";
    if (
      ((action === "replace" && !previousOverride) || action === "disable") &&
      live === undefined
    ) {
      diag.lastSections = "unknown-section";
      return jsonOf(
        {
          error:
            `在 Agent 预设「${agentPreset ?? "默认"}」里找不到段落 ${name}` +
            " —— 它可能刚被官方删掉/改名，或这个预设本来就没有这一段。",
          knownNames: foundLive && foundLive.outcome === "ok" ? foundLive.sections.map((s) => s.name) : [],
          agentPreset: agentPreset ?? null,
        },
        404,
      );
    }

    let wroteTo = null;

    if (action === "replace") {
      const nextTable = {
        ...writableSectionOverrides(before, scopeAgentPreset),
        [name]: makeOverride({ action: "replace", text: body.text, original: liveText }),
      };
      if (scopeAgentPreset) {
        writeState({
          sectionOverridesByAgentPreset: {
            ...(before.sectionOverridesByAgentPreset ?? {}),
            [scopeAgentPreset]: nextTable,
          },
        });
      } else {
        writeState({ sectionOverrides: nextTable });
      }
    } else if (action === "delete" || action === "restore") {
      const cleanSelection = (sel) => {
        const one = normalizeSelection(sel);
        const nextSections = { ...one.sections };
        delete nextSections[name];
        return {
          ...one,
          listed: one.listed.filter((item) => item !== name),
          sections: nextSections,
        };
      };
      const scopedTables = before.sectionOverridesByAgentPreset ?? {};
      const nextPresets = {};
      for (const [id, preset] of Object.entries(before.presets)) {
        const byAgentPreset = {};
        for (const [ap, content] of Object.entries(preset.byAgentPreset ?? {})) {
          // 只在当前作用域里清 tag：
          //   · 非通用作用域 → 只清同名 Agent 预设的变体；
          //   · 通用作用域 → 仍有自己独立改写表的 Agent 预设不动，
          //     其余（沿用通用正文的）才清。
          const shouldClean = scopeAgentPreset
            ? ap === scopeAgentPreset
            : !scopedTables[ap];
          byAgentPreset[ap] = shouldClean
            ? { ...content, selection: cleanSelection(content.selection) }
            : content;
        }
        nextPresets[id] = {
          ...preset,
          // 通用作用域才清顶层通用清单；非通用作用域的通用清单属于别人。
          selection: scopeAgentPreset ? preset.selection : cleanSelection(preset.selection),
          byAgentPreset,
        };
      }
      if (scopeAgentPreset) {
        const nextTable = { ...writableSectionOverrides(before, scopeAgentPreset) };
        delete nextTable[name];
        writeState({
          sectionOverridesByAgentPreset: {
            ...(before.sectionOverridesByAgentPreset ?? {}),
            [scopeAgentPreset]: nextTable,
          },
          presets: nextPresets,
        });
      } else {
        const nextOverrides = { ...before.sectionOverrides };
        delete nextOverrides[name];
        writeState({ sectionOverrides: nextOverrides, presets: nextPresets });
      }
      syncInjector?.();
    } else if (action === "acknowledge") {
      const current = effectiveSectionOverrides(before, scopeAgentPreset)[name];
      if (!current) {
        diag.lastSections = "acknowledge-missing";
        return jsonOf({ error: `段落 ${name} 没有改动记录，无从确认` }, 404);
      }
      const nextTable = {
        ...writableSectionOverrides(before, scopeAgentPreset),
        [name]: { ...current, acceptedDrift: true },
      };
      if (scopeAgentPreset) {
        writeState({
          sectionOverridesByAgentPreset: {
            ...(before.sectionOverridesByAgentPreset ?? {}),
            [scopeAgentPreset]: nextTable,
          },
        });
      } else {
        writeState({ sectionOverrides: nextTable });
      }
    } else if (action === "disable") {
      const r = editActivePresetSelection({
        sessionId,
        fallbackToGlobal: true,
        agentPreset: scopeAgentPreset,
        edit: (sel) =>
          applySelectionEdit({
            native: [{ name, text: liveText }],
            selection: sel,
            name,
            action: "exclude",
          }),
      });
      if (!r.ok) {
        diag.lastSections = r.outcome;
        return jsonOf({ ok: false, outcome: r.outcome, error: r.error }, 409);
      }
      wroteTo = r;
    }

    const stateAfter = readState();
    const foundAfter = await nativeSections(agentPreset);
    if (!foundAfter || foundAfter.outcome !== "ok") {
      const pendingRows = storedRewriteRows(
        effectiveSectionOverrides(stateAfter, scopeAgentPreset),
      );
      return jsonOf({
        ok: true,
        action,
        name,
        outcome: "stored-only",
        agentPreset: agentPreset ?? null,
        scopeAgentPreset: scopeAgentPreset ?? null,
        scopeHasOwnOverrides: hasOwnScopeOverrides(stateAfter, scopeAgentPreset),
        error: (foundAfter && foundAfter.error) || "原生段落暂时读不到，已保存改写正文。",
        summary: pendingRows.length > 0 ? `已保存 ${pendingRows.length} 段改写` : "等待读取原生段落",
        applied: [],
        pending: pendingRows,
        excluded: [],
        drifted: [],
        stale: [],
        untouched: [],
        availableNative: [],
        excludedSections: [],
        emptySlots: [],
        effectiveOverrides: effectiveSectionOverrides(stateAfter, scopeAgentPreset),
        globalOverrides: effectiveSectionOverrides(stateAfter, scopeAgentPreset),
        counts: { applied: 0, drifted: 0, excluded: 0, stale: 0, untouched: 0, total: pendingRows.length },
      });
    }
    const { foundPreset: foundPreset2, sel: selAfter, variant: variant2 } = activeSelection(
      agentPreset,
      scopeAgentPreset,
    );
    const view = viewOf({
      agentPreset,
      scopeAgentPreset,
      found: foundAfter,
      state: stateAfter,
      sel: selAfter,
    });
    view.scopeAgentPreset = scopeAgentPreset ?? null;
    diag.lastSections = `${action}:ok`;
    return jsonOf({
      ...view,
      ok: true,
      action,
      name,
      ...(wroteTo
        ? {
            wroteTo: {
              presetId: wroteTo.presetId,
              via: wroteTo.via,
              fellBack: wroteTo.fellBack === true,
              wroteTo: wroteTo.wroteTo ?? (scopeAgentPreset ? scopeAgentPreset : "generic"),
            },
          }
        : {}),
      effectivePresetId: foundPreset2?.id ?? null,
      effectivePresetSignature: foundPreset2?.preset ? presetSignature(foundPreset2.preset) : null,
      variantOwn: variant2 ? variant2.own : false,
      excludedSections: Array.isArray(selAfter?.excluded) ? selAfter.excluded : [],
    });
  }

  return null;
}

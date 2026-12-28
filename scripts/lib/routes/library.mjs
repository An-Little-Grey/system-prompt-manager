// Prompt library editor endpoints.
export async function handleLibrary(request, url, deps) {
  const {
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
  } = deps;
  const path = url.pathname;
  if (path !== EDIT_PATH) return null;// Prompt library editor endpoints.
/**
 * 提示词库条目（**含正文**）。
 *
 * ⚠️ GET 和「保存之后的 POST 响应」必须用**同一份**结构。
 *    v0.3.9 的 POST 用的是 `libraryList()` —— 那份没有 `text` 字段，
 *    于是「保存完就变成空正文，关掉设置再打开才正常」（用户报的 bug）。
 *    统一走这里，两边就不会再漂。
 */
function listItems(ctx) {
  return libraryOf(ctx).raw().map((entry) => {
    const resolved = entry && typeof entry.id === "string" ? libraryOf(ctx).resolve(entry.id) : undefined;
    return {
      id: entry?.id ?? null,
      name: resolved?.name ?? entry?.name ?? entry?.id ?? null,
      description: resolved?.description ?? entry?.description ?? "",
      agentPreset:
        resolved?.agentPreset ??
        (typeof entry?.agentPreset === "string" && entry.agentPreset ? entry.agentPreset : null),
      category: resolved?.category ?? "other",
      mode: resolved?.mode ?? entry?.mode ?? "append",
      order: resolved?.order ?? entry?.order ?? 100,
      position: resolved?.position ?? 0,
      after: resolved?.after ?? entry?.after ?? "__end__",
      source: typeof entry?.file === "string" && entry.file ? "file" : typeof entry?.inline === "string" ? "inline" : "none",
      file: typeof entry?.file === "string" ? entry.file : null,
      tokens: resolved ? estimateTokens(resolved.text ?? "") : 0,
      chars: resolved ? (resolved.text ?? "").length : 0,
      text: resolved?.text ?? "",
    };
  });
}

if (path === EDIT_PATH && request.method === "GET") {
  const stEdit = readState();
  const items = listItems(ctx);
  const custom = [...new Set(
    items.map((p) => p.category).filter((c) => c && !CATEGORIES.some((k) => k.id === c)),
  )].sort();
  return jsonOf({
      prompts: items,
      categories: CATEGORIES,
      customCategories: custom,
      presets: stEdit.presets,
      global: stEdit.global,
      enabled: stEdit.global.enabled === true,
      toolEnabled: stEdit.toolEnabled === true,
      catalogPath: CATALOG_PATH,
      promptsDir: PROMPTS_DIR,
      libraryErrors: libraryErrors(),
    });
}

if (path === EDIT_PATH && request.method === "POST") {
  let body;
  try {
    body = await request.json();
  } catch {
    diag.lastPost = "bad-json";
    return new Response("Bad JSON", { status: 400 });
  }
  const action = body?.action;
  if (action !== "upsert" && action !== "delete" && action !== "reorder" && action !== "move") {
    diag.lastPost = "bad-action";
    return jsonOf(
      { ok: false, error: `action 必须是 upsert / delete / reorder / move，收到 ${JSON.stringify(action)}` },
      400,
    );
  }

  let result;
  if (action === "upsert") {
    result = storeOf(ctx).save(body?.prompt);
  } else if (action === "reorder") {
    result = storeOf(ctx).reorder(body?.ids);
  } else if (action === "move") {
    result = storeOf(ctx).move(body);
  } else {
    result = storeOf(ctx).remove(body?.id);
  }

  if (!result.ok) {
    diag.lastPost = `edit:${action}:failed`;
    return jsonOf(result, 400);
  }

  // 在某个 Agent 预设下编辑通用/别人的提示词时，store 会复制出一条专用条目。
  // 当前预设的清单要立刻把引用换过去，否则界面看着改了、实际还挂着旧条目。
  if (
    typeof replacePresetPrompt === "function" &&
    result.clonedFrom &&
    typeof body?.presetId === "string" &&
    body.presetId
  ) {
    replacePresetPrompt({
      presetId: body.presetId,
      agentPreset:
        typeof body?.agentPreset === "string" && body.agentPreset ? body.agentPreset : null,
      fromId: result.clonedFrom,
      toId: result.id,
    });
  }

  libraryOf(ctx).reload();
  const pruned = {};
  {
    const inner = injectorOf(ctx)?.pruneMissing() ?? {};
    if (inner && Object.keys(inner.defaults ?? {}).length) pruned.defaults = inner.defaults;
    if (inner && Object.keys(inner.sessions ?? {}).length) pruned.sessions = inner.sessions;
  }
  Object.assign(pruned, prunePresets((id) => libraryOf(ctx).has(id)));
  syncInjector(ctx);
  diag.editCount = (diag.editCount ?? 0) + 1;
  diag.lastPost = `edit:${action}:${result.id}`;
  // ⚠️ 用 listItems（含正文），不要用 libraryList（只有元数据）。
  //    后者会让界面在保存后把所有条目的正文渲染成空（v0.3.9 的 bug）。
  return jsonOf({ ...result, pruned, prompts: listItems(ctx), libraryErrors: libraryErrors() });
}

  return null;
}


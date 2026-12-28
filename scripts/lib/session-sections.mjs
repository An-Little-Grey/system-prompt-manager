/**
 * 读取 DSH 当前会话的原生系统提示词段落。
 *
 * 这部分只负责组装和过滤 section；会话查找、覆盖注入和状态管理留在
 * session-injection.mjs，避免注入器文件同时承载展示查询逻辑。
 */
export async function listSectionsForAgent({ agent, readOriginal, selfPrefix, sessionIdOf }) {
  if (!agent) {
    return { outcome: "awaiting-agent", error: "当前没有打开的会话，暂时无法读取原生系统提示词。", sections: [] };
  }
  const sp = agent.ctx?.systemPrompt;
  if (!sp || typeof sp.assemble !== "function") {
    return { outcome: "no-assemble-api", error: "该 agent 上取不到 systemPrompt.assemble", sections: [] };
  }

  let assembly;
  try {
    // 跟 DSH 真实装配（assembleContextFor）保持一致：带 session 和 agent，
    // 否则依赖 context.session 的其它插件段落会拿到 undefined 或空文本。
    assembly = await sp.assemble({
      agent,
      session: agent.session,
      scope: agent,
      [readOriginal]: true,
    });
  } catch (err) {
    return { outcome: "assemble-threw", error: `组装失败：${err?.message ?? String(err)}`, sections: [] };
  }

  // ⚠️ `selfPrefix` 收数组：本插件改名过（prompt-manager: → system-prompt-manager:），
  //    旧段名可能还留在历史状态里，两个前缀都得算「自己的」。
  const prefixes = (Array.isArray(selfPrefix) ? selfPrefix : [selfPrefix]).filter(
    (p) => typeof p === "string" && p !== "",
  );
  const sections = (assembly?.sections ?? [])
    .filter((s) => s && typeof s.name === "string")
    .filter((s) => !prefixes.some((p) => s.name.startsWith(p)))
    .map((s, index) => ({
      name: s.name,
      index,
      text: typeof s.text === "string" ? s.text : "",
      ...(typeof s.interpolate === "boolean" ? { interpolate: s.interpolate } : {}),
    }));
  return { outcome: "ok", agentId: sessionIdOf(agent), sections };
}

// Agent 预设（DSH 的 standard / 对话 / cordis / minimal …）读取工具。
//
// 插件自己的「提示词组合预设」现在按 Agent 预设分别存内容，所以到处都要问：
//
//   ① 这个会话现在跑在哪个 Agent 预设上？
//      会话可以有自己的选择记录（`agent-preset/selected` 事件），
//      活着的 agent 还可以直接问它绑定的那份 revision。
//   ② 有哪些 Agent 预设可选？（设置页要给用户挑「给哪个预设配」）
//   ③ 某个 Agent 预设此刻的原生段落长什么样？（哪怕没有活着的会话也要能看）
//
// ⚠️ 全部**容错**：`agentPresets` 是可选服务。老版本 DSH 没有它时，
//    roster 为空、解析返回 null —— 插件退化成「只有通用那一份」。
//    绝不能因为拿不到就抛错，那会让整页设置打不开。

/** 服务取用：可选依赖，取不到就返回 undefined。 */
function serviceOf(ctx, name) {
  try {
    if (!ctx) return undefined;
    if (typeof ctx.get === "function") return ctx.get(name) ?? undefined;
    return ctx[name] ?? undefined;
  } catch {
    return undefined;
  }
}

/** 字段裁剪：只把界面需要的元数据带出去。 */
function rowOf(preset) {
  const p = preset && typeof preset === "object" ? preset : {};
  return {
    id: typeof p.id === "string" ? p.id : String(p.id ?? ""),
    name: typeof p.name === "string" && p.name ? p.name : String(p.id ?? ""),
    description: typeof p.description === "string" ? p.description : "",
    isDefault: p.isDefault === true,
    broken: typeof p.broken === "string" && p.broken ? p.broken : null,
  };
}

/**
 * @param {object} options
 * @param {object} options.ctx  宿主 context（插件自己的）
 */
export function createAgentPresetReader({ ctx } = {}) {
  /** 最近一次读到的 roster（同步给 UI/注入用；过期就下次异步刷新）。 */
  let cached = [];
  let cachedAt = 0;
  let pending = null;

  async function list(force = false) {
    if (!force && Date.now() - cachedAt < 5000) return cached;
    if (!pending) {
      pending = (async () => {
        const svc = serviceOf(ctx, "agentPresets");
        if (!svc || typeof svc.list !== "function") return [];
        try {
          const rows = await svc.list();
          return (Array.isArray(rows) ? rows : []).map(rowOf).filter((row) => row.id);
        } catch {
          return [];
        }
      })().then((rows) => {
        cached = rows;
        cachedAt = Date.now();
        return rows;
      }).finally(() => {
        pending = null;
      });
    }
    return pending;
  }

  /** 同步版：只给已经读过一次的调用方（注入器每个模型步骤都会问）。 */
  function listCached() {
    return cached;
  }

  /** 默认的 Agent 预设 id（没有 roster 就是 null）。 */
  function defaultId() {
    const hit = cached.find((row) => row.isDefault);
    return hit ? hit.id : cached.length > 0 ? cached[0].id : null;
  }

  /** 会话记录的 Agent 预设（含「空白会话改过预设」这种）。 */
  function presetOfSession(session) {
    const svc = serviceOf(ctx, "agentPresets");
    if (svc && typeof svc.presetForSession === "function" && session) {
      try {
        const id = svc.presetForSession(session);
        if (typeof id === "string" && id) return id;
      } catch {
        /* 继续兜底 */
      }
    }
    try {
      const header = session?.header;
      if (header && typeof header.agentPreset === "string" && header.agentPreset) {
        return header.agentPreset;
      }
    } catch {
      /* 忽略 */
    }
    return null;
  }

  /** 活着的 agent 当前绑定的 Agent 预设。 */
  function presetOfAgent(agent) {
    const svc = serviceOf(ctx, "agentPresets");
    if (svc && typeof svc.composedPreset === "function" && agent?.ctx) {
      try {
        const id = svc.composedPreset(agent.ctx);
        if (typeof id === "string" && id) return id;
      } catch {
        /* 继续兜底 */
      }
    }
    return presetOfSession(agent?.session);
  }

  /** 名字（给界面用；找不到就返回 id 本身）。 */
  function displayName(id) {
    const hit = cached.find((row) => row.id === id);
    return hit ? hit.name : String(id ?? "");
  }

  /**
   * 读某个 Agent 预设的**当前**原生段落（不依赖活着的会话）。
   *
   * 用 `agentPresets.acquireScope()` 拿到这份预设 revision 的 scope，
   * 再让 `systemPrompt.assemble({scope})` 组一遍 —— 这正是它文档里
   * 「冷启动读注册」的用途。
   *
   * ⚠️ 只用于**展示**（设置页的段落列表）。失败返回 null，调用方降级提示，
   *    绝不能让这里抛出去把路由打挂。
   *
   * @param {string} agentPresetId
   * @returns {Promise<Array<{name: string, text: string}>|null>}
   */
  async function sectionsOf(agentPresetId) {
    const svc = serviceOf(ctx, "agentPresets");
    const sp = serviceOf(ctx, "systemPrompt");
    const id = typeof agentPresetId === "string" && agentPresetId ? agentPresetId : defaultId();
    if (!id || !svc || typeof svc.acquireScope !== "function" || !sp || typeof sp.assemble !== "function") {
      return null;
    }
    let lease = null;
    try {
      lease = await svc.acquireScope(id);
      const assembly = await sp.assemble({ scope: lease?.key });
      const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
      return sections
        .filter((s) => s && typeof s.name === "string")
        .map((s) => ({
          name: s.name,
          text: typeof s.text === "string" ? s.text : "",
          ...(typeof s.interpolate === "boolean" ? { interpolate: s.interpolate } : {}),
        }));
    } catch {
      return null;
    } finally {
      try {
        if (lease && typeof lease[Symbol.asyncDispose] === "function") await lease[Symbol.asyncDispose]();
      } catch {
        /* 释放失败不影响结果 */
      }
    }
  }

  return {
    list,
    listCached,
    defaultId,
    presetOfSession,
    presetOfAgent,
    displayName,
    sectionsOf,
  };
}

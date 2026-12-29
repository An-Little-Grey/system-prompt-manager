# 版本记录

倒序。每条写「改了什么」和「为什么」—— 踩过的坑比结论值钱，所以坑都留着。

## 关于版本号

**v0.2.8 起重新编号。** 之前号跳得随意（`0.3.7` 之后直接 `0.10.1` → `0.11.1`），
那次按**真实开发顺序**连成一条递减的线，从 `0.2.8` 往下排。

`0.3.0` 起回到**语义化**：修 bug 进末位，加功能进中位 ——
所以 `0.2.8` 之后不是 `0.2.9`，而是 `0.3.0`（那一版换掉了数据模型）。

对应关系，方便跟旧的 git 历史 / 本地装过的版本对上：

| 现在 | 曾经 | 现在 | 曾经 |
|---|---|---|---|
| 0.2.8 | 0.11.1 | 0.2.1 | 0.3.1 |
| 0.2.7 | 0.11.0 | 0.2.0 | 0.2.3 |
| 0.2.6 | 0.3.7 | 0.1.9 | 0.2.2 |
| 0.2.5 | 0.3.6 | 0.1.8 | 0.2.1 |
| 0.2.4 | 0.3.5 | 0.1.7 | 0.2.0 |
| 0.2.3 | 0.3.4 | 0.1.6 | 0.1.0 |
| 0.2.2 | 0.3.2 | | |

> 上面这张表只对 **0.2.8 及以下**有效 —— 那时是「按开发顺序补记」的。
> 从 `0.3.0` 起按语义化走，不再有「曾经叫什么」的问题。

---

## v0.9.5 — 修：系统提示词注入全部静默失效（Cordis inject 回调是异步的）

**症状**：不管是在 Web 端还是迁移后的桌面端，个人提示词与原生段落改写都不再生效；
会话的系统提示词里看不到任何 `system-prompt-manager:*` 段落，但设置页里配置一切正常，
心跳也显示插件已加载（`routes: 8`、`sectionSlots: 32`）。

**原因**：v0.9.4 为了避免二次卸载 section disposer，删掉了 `ctx.inject()` 回调的
返回值，改成在 `agent.ctx.inject(["systemPrompt"], …)` 返回后**同步**检查
`listenerDispose` / `sectionDispose` 有没有拿到；拿不到就认为挂载失败并立刻
`fiber.dispose()`。但 Cordis 4 的 `ctx.inject()` 是异步启动的：`inject()` 返回时
回调还没运行，回调产物必然是 `undefined`。于是瀑布监听器和 complete 遮蔽每次都被
当成失败销毁，注入从此全部静默失效。

**修法**：

- 段落覆盖监听不再在 `inject()` 返回后同步判成败，只保留 fiber，由 Cordis 的
  fiber 统一卸载 `scope.on()` 注册的监听器；同时记录一个 `ready` Promise 暴露给
  `agent/created`。
- complete 遮蔽安装改成 `await fiber`（等 Cordis 启动完成、回调跑过）再检查
  section 是否注册成功，避免在回调尚未执行时误判并销毁 fiber。
- `handleAgentCreated` 返回的 Promise 同时等待「段落覆盖监听就绪」与「complete
  探测完成」，保证新会话第一轮装配前两者都已挂好。
- 测试里的假宿主复刻 Cordis 4 的异步 `ctx.inject()`（microtask 启动、fiber 可
  await、dispose 语义），让这类同步/异步时序回归能被测试抓到。

（回归：测试总数不变，94 项全部通过。）

## v0.9.4 — 全面排查：外部数据容错、模板插值、其它插件兼容与装配上下文

这一版是对整条链路的审计修复，重点在**外部数据**（导入的 Markdown / 手改的
catalog）、**其它插件对系统提示词的修改**、以及之前只在边界上出现的 bug。

**修掉的真 bug**：

- **模板插值炸装配**：DSH 0.4 只注册了 `model` / `provider` 两个提示词变量，
  但旧代码把未知 `{{...}}` 的转义放在**读取提示词库时**，且还保留了未注册的
  `cwd`；段落改写正文则完全没转义。用户提示词或段落改写里写个 JSON/模板示例
  就会让 `assemble()` 抛 unknown/malformed，整个会话跑不动。现在库/状态里始终
  保存**原文**（编辑器与导出不再被改写成 `{ {`），只在注入与预览时按目标段落的
  `interpolate` 设置转义未注册变量（`interpolate:false` 的段落保持原样）。
- **complete 段落的装配上下文不完整**：探测、读原文、会话预览调用
  `assemble()` 时只传了 `agent/scope`，漏了 `session`（DSH 真实装配还会带
  `modelSelection/toolStep`）。依赖 `context.session` 的其它插件段落会拿到空值。
  现在这些都按 `assembleContextFor` 至少带上 `agent` 与 `session`。
- **complete 遮蔽被重复卸载**：注入回调把 section disposer 作为插件返回值，又在
  卸载时手动调了一次；DSH 的 `systemPrompt.section` disposer 不是幂等的，二次调用
  会误删同名的其它注册。现在只交给 scope fiber 统一卸载；`replacement` 字段也随
  原段落保留；`retire` 通知段落不再被改写正文“复活”。
- **`POST /state {enabled}` 是空操作**：路由把 `{ enabled }` 交给 `writeState`，
  但合并逻辑只认 `global.enabled`，所以接口回 ok、磁盘没变。现在写回
  `global.enabled` 并同步注入器。
- **写入状态文件静默失败**：`writeState` 以前吞掉所有异常（只读/磁盘满时接口仍回
  ok）。现在改为同目录临时文件 + rename 原子写，失败记日志并返回 `false`，
  导入分支会据此中止并回滚刚建的提示词。
- **提示词库目录/坏 catalog**：全新安装时 `prompts/` 目录还不存在，第一次保存
  直接 ENOENT；`catalog.json` 不是 JSON 或顶层是数组时写入还会静默丢数据。
  现在保存/批量保存自动建目录、原子写；坏 catalog 先备份成
  `catalog.json.bak-<时间>-corrupt.json` 再按空库继续；catalog 缺失不再报红字。
- **跨作用域复制提示词丢插入位置**：在某个 Agent 预设下改共享提示词会复制一条
  专用副本，但副本的 `after` 掉成 `__end__`。现在沿用原条目的 `after`。
- **删条目/删提示词后遗留锚点**：`prunePresets` 现在也清掉指向已删提示词的锚点。
- **导入/导出**：
  - 解析 Markdown 容忍 BOM / CRLF / 围栏后空格 / 末尾无换行；文件里前面有别的
    代码块时会逐个候选找真正的预设块。
  - 校验补全：提示词 id 去首尾空白后必须合法（只允许字母数字 `._-`）且有上限；
    `genericPromptIds` / 变体 prompts / anchors / 选择清单类型不对直接拒收；
    `__proto__` 等危险键拒收（写入对象也统一走安全键）。
  - 旧包里的 `action: "disable"` 改写转成对应层的 `excluded`，不再被当成正文；
    老包 `selection.sections` 里的内联改写正文会被抬进共享改写表（不再写盘时丢失）。
  - 冲突改名避开包内后续的提示词 id（以前 `a` 冲突改成 `a-imported` 会和包里
    原本的 `a-imported` 撞在一起，后一个被静默跳过）；导入先预检、支持
    `store.saveMany` 一次写盘，中途失败回滚已创建的提示词文件。
  - 导出改写正文时保留 `disable` 动作，不再一律写成 `replace`。
- **装配兼容**：
  - 监听 DSH 的 `system-prompt/change`，其它插件注册/改动系统段落（尤其
    complete 段落）后自动重探一次遮蔽，避免缓存的原始人设过期（防自激循环）。
  - 插件自己的事件处理（`agent/created` / `agent/disposed` / `seedAgents`）
    全部兜住异常，任何错误都不会把 DSH 的会话创建/销毁流程带崩；同 id 换了新
    agent 实例时会重建覆盖监听器，不会沿用旧 fiber。
  - 会话预览的「改写净增减」以前把 selection 对象当覆盖表喂给 `planOverrides`，
    永远算出 0；现在基于未改写原文与 `projectSelection` 实际计算；complete
    段落里合并进去的个人提示词也算进「自加段落」。
- **会话分配键**：`presetForSession` 支持 `session-` 前缀/大小写差异的键匹配；
  指向已删除预设的显式分配不再悄悄回落全局。

**回归**：94 项测试全过（逻辑/路由 37、独立 13、导入导出 22、界面 4、提示词作用域 8、
complete/新会话 10）。

## v0.9.3 — 修：会话开始时的预设按 Agent 预设取变体（首次装配与空通用层）

**症状**：

1. 新会话选 `chat` 这类带 complete 段落的 Agent 预设时，第一次请求里人设改写
   （以及合并进去的个人提示词）可能没生效，下一次模型步骤才生效。
2. 全局默认预设的「通用」层没有个人提示词、只在某个 Agent 预设变体里配了提示词时，
   新会话实际能注入，但状态 / 诊断里显示没挂上（`attached: false`）。

**原因**：

- `agent/created` 里对 complete 段落的探测是异步的，监听器没把 Promise 交回给
  DSH 等待。DSH 会在瀑布后强制恢复 complete 段落快照，第一次装配赶在遮蔽装好前
  发生时就改不动了。
- `register()` 拿通用层的 `defaults.length > 0` 决定要不要 attach；按 Agent 预设
  的提示词是在装配时按变体现取的，通用为空时这条判断把挂载记账漏掉了。

**修法**：

- `refreshCompleteShadow()` 返回探测 Promise，`handleAgentCreated()` 把它返回给
  DSH 的 serial `agent/created` 监听器 —— 等 complete 遮蔽装好再驱动第一轮。
- 没有显式分配的新会话改为按当前 `resolvedIds()` 判断是否挂载；通用层为空、
  Agent 预设变体有提示词时也会挂上。
- 说明：新会话页（会话开始时）下拉框设置的是**全局预设**；真正用哪份内容，
  注入时按新会话绑定的 Agent 预设取对应变体（`chat` / `standard` / …），
  第一轮前切换 Agent 预设仍会重挂。
- 回归：78 项测试全过（complete 段落/新会话测试 5 → 7 项）。

## v0.9.2 — 修：Markdown 导入导出在多 Agent 预设下丢改写正文

**症状**：

1. 导入任何 Markdown 预设包，包里的「系统提示词改写正文」全部不生效 ——
   导入看起来成功，段落却还是原生内容。
2. 多 Agent 预设下导出当前预设时，只在某个 Agent 预设下单独改过的改写正文
   （例如 chat / unrestricted 的人设、cordis 的 web 说明）不会进包；
   导入后这些预设会退回通用改写或原生正文。

**原因**：

- `preset-transfer.mjs` 解析包时把改写记录的 `action` 字段丢了，而 `writeState`
  里的 `normalizeOverrides` 会丢弃没有合法 `action` 的记录，于是整批改写都落不了盘。
  （原有测试用的假 store 没走归一化，所以没逮住。）
- 导出接口只读 `state.sectionOverrides`（通用表），没读
  `state.sectionOverridesByAgentPreset`（按 Agent 预设独立的表）；
  交换格式 v2 也没有这个字段。

**修法**：

- 解析改写记录时补回 `action: "replace"`，导入的改写正文能正常落盘。
- 交换格式升级到 **version 3**（仍能读 v1 / v2 老包），新增
  `preset.sectionOverridesByAgentPreset`：按 Agent 预设带出独立的改写正文
  （带这个预设当前用到的段；与通用表完全一致的不用重复带；独立空表也保留，
  避免导入后错误回退到通用改写）。
- 导入预览与落盘对按 Agent 预设的改写同样做冲突检测：默认保留本地正文，
  勾选 `overwriteSections` 才覆盖。测试用的假 store 改成跟真实 `writeState`
  一样走 `normalizeOverrides`，以后漏字段会被拦住。
- 导出时若预设引用的提示词在库里不存在，明确报 400，不再产出一个导入必失败的包。
- 回归：76 项测试全过（导入导出 12 → 16 项，新增按预设改写 round-trip / 导出 /
  冲突 / 缺提示词保护）。

## v0.9.1 — 新建提示词默认放在其他提示词前

**症状**：新建一条个人提示词并保存后，它落在系统提示词列表的最底部
（`after: "__end__"` 且追加在 `catalog.json` 末尾），列表一长就找不到。

**修法**：

- 新建条目在目录里插到**最前**（`entries.unshift`，不再 `push` 到末尾）。
- 新建且没有显式锚点时，`after` 默认写成 `"__start__"`（列表最前），
  这样保存后立即出现在其他提示词之前；之后仍可拖动到任意位置。
  导入预设包等带 `after` 的写入不受影响，编辑已有条目仍保留原锚点。
- 设置页新建草稿的默认锚点与按钮提示文案同步改为「默认放最前」。

（回归：`test/run.mjs` 新增 1 条新建默认位置断言；测试总数 72 项。）

## v0.9.0 — 适配 DSH 0.4.0-rc.1 + 设置页可开关 prompt_manager 工具（默认关）

**DSH 0.4.0-rc.1 适配**：

- `engines.dsh` 上限从 `<0.4.0-0` 提到 `<0.5.0-0`（0.4.0-rc.1 起不再被版本闸跳过）。
- 0.4 的 `AgentRegistry` 删了 `roots()`（只剩 `get()` / `list()`）—— 启动时「把已存在
  的顶层会话登记进来」的 `seedAgents` 改成两者都认（有 `roots` 先用，没有退到 `list()`）。
- `dsh.compatibility.dshReleases` 加 `0.4.0-rc.1: compatible` 与对应 evidence。

**新功能：设置页里能开关 `prompt_manager` 工具，默认禁用**：

- 状态文件新增 `toolEnabled`（默认 false）。**关着 = 这个工具根本不注册**
  （不是「注册了再在 execute 里拒绝」）—— 用 `ctx.tools.register()` 返回的
  disposer 做开关，拨动后下一步即可生效，不用重启。
- 「提示词组合」卡片下面多了一个复选框（`data-pm-tool-switch`）。
- `POST /state { toolEnabled }` 设置开关并当场 syncTool；`GET /state` 与
  `GET /edit` 都带 `toolEnabled`。

## v0.8.2 — 修：complete 段落（如 chat 预设的人设）改写不生效

**症状**：在 chat 预设里改写原生段落 `deployment:persona-prefix`，保存成功，
但会话里模型收到的仍是原始人设；挂在 chat 预设上的个人提示词也不生效。

**原因**：chat 预设的 persona 配置了 `complete: true`。DSH 的
`SystemPrompt.assemble()` 会在 `system-prompt/assemble` 瀑布前拍下 complete
段落的副本，瀑布后强制恢复，所以本插件在瀑布里做的改写和追加全部被丢弃。

**修法**：

- 探测到 agent 的当前装配里有 complete 段落时，在 agent scope 注册同名同 order
  的 `complete: true` scoped 段落来遮蔽它；正文用函数动态计算，按当前预设变体
  做段落投影（改写 / 还原 / 排除 / pending）并把个人提示词合并进这一段的正文。
- 预设切换时先同步撤掉旧遮蔽，再按新预设重新探测，避免旧 complete 段残留导致
  「多个 complete 段落」报错。
- 读原文接口（`READ_ORIGINAL`）下仍返回真正原生正文，设置页和预览不受遮蔽影响。
- 会话预览的 complete 冲突提示收窄：本插件已把个人提示词合并进 complete 正文时
  不再误报「被独占覆盖」。

（回归：新增 `test/complete-shadow.mjs`，覆盖改写/合并/动态更新/预设切换/普通段落；
测试总数 69 项。）

## v0.8.1 — 修：已有 Agent 预设专属改动时仍显示「还没有单独配置」

**症状**：在某个非通用 Agent 预设里，已经单独改过原生段落（或建过专用提示词），
但「勾选的提示词」还沿用通用（没有 `byAgentPreset` 变体）时，提示词组合卡片
下面仍写着「「对话」还没有单独配置，现在沿用通用」。

**修法**：判断「是不是自己那一份」不再只看 `byAgentPreset[editAp]`：
· 存在 `agentPreset === editAp` 的专用提示词；或
· `/sections` 返回 `scopeHasOwnOverrides: true`（该 Agent 预设自己的改写表非空）
时，也显示「正在编辑「对话」自己的那一份，只影响这个 Agent 预设。」

（回归：段落作用域路由测试补 `scopeHasOwnOverrides` 断言；共 64 项。）

## v0.8.0 — 新增：原生段落改写也按 Agent 预设独立

**用户要的**：在非「通用」的 Agent 预设下编辑原生提示词，其他预设里看不到，
同一段原生提示词可以在不同 Agent 预设下有不同修改。

**实现**：

- state 新增 `sectionOverridesByAgentPreset`：每个 Agent 预设一张改写正文表；
  `state.sectionOverrides` 继续作为「通用」表。旧数据不用迁移 —— 某个 Agent
  预设第一次在这份表里写入时，先复制当前通用表，再独立，之后互不影响。
  复制后立刻留下独立表，因此在这个预设里「还原」会真的回到原生，
  不会又落回通用表里的旧改写。
- `/sections` 把「展示用 Agent 预设」和「作用域」分开：通用面板仍按默认
  Agent 预设展示原生段落，但读写的是通用作用域（`scopeAgentPreset=null`）；
  非通用面板两者相同。改写正文、tag 清理、`acknowledge` 都只作用于当前作用域。
- 注入与预览改用当前 Agent 预设的改写表；保存预设时仍按变体存 tag。
- 通用作用域删除改写时，只清仍在沿用通用正文的变体 tag；已经有独立表的
  Agent 预设保留自己的改写和 tag。

（回归：`test/run.mjs` 加 3 条段落作用域路由断言 + 2 条作用域辅助断言；共 64 项。）

## v0.7.0 — 新增：非通用 Agent 预设下的提示词成为该预设专用

**用户要的**：在某个 Agent 预设（standard / 对话 / cordis…）下新建或编辑提示词时，
这条提示词不要跟其他预设互通，而是作为该预设的专用提示词。

**实现**：

- 提示词目录条目新增可选字段 `agentPreset`。空 = 通用共享；有值 = 只属于该 Agent 预设。
- `/edit` GET 返回 `agentPreset`；界面只显示「通用 + 当前 Agent 预设专用」的提示词，
  其他预设的专用条目在勾选列表和卡片列表里都不出现。
- 在非通用预设下**新建**：保存时直接写成该 `agentPreset` 的专用条目。
- 在非通用预设下**编辑**一条通用/别的预设的提示词：服务端复制出一条专用条目，
  原条目和原正文一个字都不动；当前预设变体里的引用（包括锚点）自动换到副本。
  再次编辑这条专用条目时就是原地更新，不会再复制。
- 注入与预览按当前 Agent 预设过滤提示词：专用条目不会漏到别的预设；
  保存预设时服务端也拒绝把别的预设的专用条目挂进来。
- 预设 Markdown 导入导出会带上 `agentPreset`，导入时同 id 但作用域不同也按冲突处理，
  另存副本，不覆盖原条目。

（回归：新增 `test/prompt-scope.mjs`，6 项作用域断言；共 59 项。）

## v0.6.2 — 修：新建提示词的编辑体验与回车误触

**新建提示词时，整个编辑框移到系统提示词列表的最顶**，不再跟在列表末尾；
点完「新建提示词」就能直接看到表单，不需要先滚到底。

**修：输入 id 每打一个字母就失焦。**

根因在 `client.editor.library.js` 的 `renderRow`：卡片根节点用
`key: p.id`，而新建草稿的 `id` 会随着每次按键变化。React 看到根 key 变了，
就会把整张卡片卸载再重建，里面的输入框自然丢掉键盘焦点。现在新建草稿
用固定的 key（`__pm-new-prompt__`），已保存的条目仍用 id 区分。

**修：编辑正文时回车不换行，反而触发别的插件操作（Shift+Enter 才能换行）。**

宿主的快捷键系统（以及个别插件）会在 `window` / `document` 上监听键盘；
普通回车被它们当成自己的动作，且 `preventDefault` 掉浏览器默认换行。
Shift+Enter 不在这些绑定里，所以只有它能换行。现在个人提示词表单和
系统提示词改写正文都只拦 `Enter` 的**冒泡**（不 `preventDefault`），
换行仍由 textarea 原生完成，页面级快捷键也不会再收到这个回车。

（回归：新增 `test/client-ui.mjs`，4 项界面行为断言；共 53 项。）

## v0.6.1 — 修：未勾选的原生提示词被显示成「已改写」

**症状**：在「提示词组合」的「系统提示词（原生 N 段）」里取消勾选一段，
回到下面的「系统提示词」列表，这一段的徽章是绿色的 **「已改写」**，字数还写着「0 字」。

**根因**：`viewOf` 把 `projectSelection` 的 `mode: "dropped"`（原生段被取消勾选 →
不进提示词）和 `mode: "edited"`（真改写）**一起塞进 `applied`**，再用 `asRow(..., "apply")`
统一给了 `status: "apply"` / `action: "replace"`。客户端 `sectionBadge` 于是按「已改写」
兜底显示；连带 `show = row.text`（空串 → 0 字）、`changed` 为真（多出「删除改写」按钮 /
改写切换）、`summary` 把 dropped 算进「改 N 段」、`sectionTagRows` 把它列进「改动提示词」。

**修法**：

- `/sections` 的 `viewOf` 新增 `excluded` 组（`status: "excluded"`、`action: null`），
  `applied` 只留 `edited`；`counts.excluded` / `summary`（如「改 1 段 · 未勾选 1 段」）对齐。
- `client.editor.sections.js` 的 `sectionBadge` 认 `status === "excluded"` → 徽章 **「未勾选」**
  （outline）；`groupKeys` 加 `excluded`（不然这行会从列表里消失）。
- `client.editor.js` 的 `draftSectionView`（本地草稿视图）同上：excluded 不再进 `applied`。

**顺带修的一个真 bug**：`projectSelection` 里 `if (ov) → pending` 排在 `excluded` 前面。
`sel.sections` 是**全局共享的改写库**（每条预设都带着），所以只要某段在改写库里
（别的预设改过），「取消勾选原生段」就会被 pending 吞掉：界面显示「已改写，未勾选」，
原生正文也照旧生效。现在顺序是 `ov && listed`（勾了改写副本，优先）→ `excluded` → `pending` → `native`。

（回归：`test/run.mjs` 加 3 条投影断言 + 2 条 /sections 路由断言；共 49 项。）

## v0.6.0 — 合入上游 0.4.0 的 Markdown 预设导入导出；更正基点版本

**背景**：本仓库的基点其实是上游 **v0.3.9**，不是之前文档里写的 v0.4.0（见下面「版本号撞车」）。
这一版把上游 0.4.0 唯一的新功能 —— 预设的 Markdown 导入导出 —— 补齐。

### 新增：预设 Markdown 导入导出

- 入口：「提示词组合」卡片的「更多」菜单 →「导入预设（Markdown）」/「导出当前预设（Markdown）」。
- 格式：Markdown 正文 + 一个 ```json dsh-prompt-preset 代码块。JSON 块是**纯数据**，
  导入只做 `JSON.parse` 与字段校验 —— 不执行 Markdown、不跑任何命令、不碰文件系统。
- **两段式**：先 `import-preview` 回答「包里有什么、跟现有的撞不撞」，确认后才 `import-commit`；
  导入**不会自动启用**预设。
- 冲突策略（一律不覆盖用户现有内容）：
  - 提示词同 id 但正文不同 → 另存 `<id>-imported`（再撞就 `-imported-2`…），原条目不动；
  - 同名预设 → 新预设自动改名；
  - 改写正文不同 → 默认保留本地正文，只有 `overwriteSections: true` 才覆盖。
- 上限 1 MB；坏包一律 400 并给出可读原因。
- 扩展为 format **version 2**：在上游 v1 之上多 `genericPromptIds`、`anchors`、`byAgentPreset`，
  即**按 Agent 预设的变体和拖动锚点也一起导出**。v1 文件仍可直接导入（变体为空）；
  只认 v1 的旧版本读到 v2 会明确报「不支持的预设格式版本」，不会装错。

### 为什么格式要自己扩一版

上游 v1 里 `preset.prompts` 就是「这条预设挂的全部提示词」—— 它没有变体的概念。
我们的模型里通用层与每个 Agent 预设各有一份清单，照抄 v1 会把变体**静默丢掉**，
导入方只看到通用那份。所以导出写 v2。

### 更正文档里的基点

- README / `package.json` 的 `dsh_origin` / 本文件，都改成「基于上游 **v0.3.9**」。
- 依据：本文件里 v0.3.9 及更早的 973 行与 npm `dsh-prompt-easymanager@0.3.9` **逐字节相同**；
  文件构成也与 0.3.9 包同构（没有 `.github`、没有上游那套 `scripts/*_test.mjs`）；
  上游 GitHub 的 `v0.3.9` tag 与 npm 0.3.9 包 **37 个共有文件全部一致**。

### 版本号撞车（重要）

上游的 0.4.0 是「支持预设 Markdown 导入导出」，我们的 0.4.0 是「按 Agent 预设分别存提示词」——
**同一个号，内容不同**。以后合并上游时不要按版本号对，按功能对。

### 验证

- `npm test` 新增 `test/transfer.mjs` 12 项：round-trip（变体 + 锚点 + 改写正文）、读 v1、
  坏包（超大 / 错格式 / 未知版本 / 重复 id / 变体引用缺失）、预览不落盘、落盘不自动启用、
  两类冲突、导出只带被勾选的改写、未知预设 404。
- 宿主入口在临时 `DSH_HOME` 下干跑：插件正常进入 `phase: ready`（见 `test/independence.mjs`）。

---

## v0.5.1 — 修复 DSH 0.3 下个人提示词段落缺 `order` 导致消息发送失败

**现象**：给 Agent 发送消息时报 `session event "system/message" carries non-JSON-serializable data`。

**原因**：`mergePromptsIntoSections()` 插入的个人提示词段落只有 `name` / `text`，没有数值 `order`。DSH 0.3 的 `system/message` 按无损 JSON 校验，`order: undefined` 被 `snapshotJsonValue()` 拒绝；同时瀑布结束后会按 `order` 重新排序，缺 `order` 也会让锚点顺序失效。

**修复**：为插入的提示词段落按相邻原生段分配有限数值 `order`，支持 `__start__`、指定锚点之后、`__end__` 及多段插入。

**验证**：模拟原生段落 + 三条锚点提示词调用 `mergePromptsIntoSections()`，所有插入段落均获得有限数值 `order`，顺序符合锚点预期。

**开源**：本版也是**首次在 GitHub 公开发布**的版本（MIT，基于上游
`XialerMoies/dsh-prompt-easymanager` v0.3.9 独立维护，上游作者未参与）。仓库新增
`test/`（33 项自测）、`.gitignore`；README 与 `docs/install.md` 改成「成品 tgz / GitHub 源码 /
`link:` 本地」三种安装方式，并注明本插件无 `prepare` 脚本、不触发 pnpm 的 `allowBuilds`。

---

## v0.5.0 — 独立于 dsh-prompt-easymanager，改名 system-prompt-manager

**目标**：不再受上游插件更新影响 —— 原插件走 npm，`pnpm install` / `dsh plugin update`
会按版本范围重新拉包，把本地改过的目录整个覆盖掉（2026-12-09 一天内就踩了两次，
第二次还因为模块导出对不上直接 `SyntaxError` 起不来）。这版起本插件有自己的包名、
自己的数据文件、自己的路由，两边互不干涉。

### 名字全换

| 东西 | 旧 | 新 |
|---|---|---|
| 包名 / 客户端 entry id | `dsh-prompt-easymanager` | `system-prompt-manager` |
| 插件显示名（`dsh.name` / 诊断工具名） | `个人提示词` | `系统提示词管理` |
| 设置页导航项 / 页内标题 | `提示词管理` | `系统提示词管理` |
| 路由前缀 | `/api/prompt-easymanager/*` | `/api/system-prompt-manager/*` |
| 状态文件 | `$DSH_HOME/dsh-prompt-easymanager-state.json` | `$DSH_HOME/system-prompt-manager-state.json` |
| 心跳文件 | `$DSH_HOME/dsh-prompt-easymanager-heartbeat.json` | `$DSH_HOME/system-prompt-manager-heartbeat.json` |
| 提示词库 | `$DSH_HOME/prompts/` | `$DSH_HOME/system-prompt-manager/prompts/` |
| 目录环境变量 | `DSH_PROMPT_EASYMANAGER_CATALOG` | `DSH_SYSTEM_PROMPT_MANAGER_CATALOG` |
| 注入段落名前缀 | `prompt-manager:` | `system-prompt-manager:` |
| 槽位 id | `settings.section: prompt-manager`、`hero.options: prompt-preset` | `system-prompt-manager` / `system-prompt-preset` |

⚠️ **客户端 entry id 必须等于包名** —— DSH 的模块表就是拿 `package.json` 的 `name`
当键（`client-modules/src/client/manifest.ts`：`Entry name == package name`）。
所以十几个 chunk 里的 `id:` 和 `exports.name` 是**一起**改的，漏一个就是
「loaded without registering」，设置页整片空白。

### 数据自动继承（复制，不移动）

首次启动时按顺序找旧位置，找到就**复制**一份过来：

```
状态：dsh-prompt-easymanager-state.json → dsh-prompt-manager-state.json（更早的名字）
库：  $DSH_HOME/prompts/ → <包>/prompts/（更早的位置）
```

三条规矩：

1. **复制不是移动** —— 旧文件原样留着，随时能退回旧插件。
2. **只在新位置还没有货的时候搬** —— 新位置一旦有文件就再也不看旧位置。
   否则用户在新插件里删掉的预设会被旧文件「复活」。
3. **失败不挡启动** —— 大不了读到空配置。心跳里新增 `inheritedStateFrom`
   字段写明这次是从哪个文件继承的（没继承就是 `null`）。

### 兼容性：旧前缀继续认

段名前缀和状态文件这两个地方，旧值仍然被当作「自己的」处理：

- `SELF_PREFIX` 从字符串变成**数组** `["system-prompt-manager:", "prompt-manager:"]`，
  过滤自身段落时两个都算。只认新前缀的话，历史状态里带旧前缀的段落会被
  当成原生段落显示到面板里。
- `stateFilePath()` 保留旧文件名的只读兜底，复制那一步万一失败也还能读到配置。
- 环境变量旧名 `DSH_PROMPT_EASYMANAGER_CATALOG` 仍作为兜底。

### 顺手修掉的老 bug

- `sectionLabel()` 里判断自身段落用的是 `name.slice(16)` —— 而旧前缀正好 **15** 个
  字符，于是「本插件注入 · 」后面每条都少第一个字。改成按 `prefix.length` 切。

### 验证

- **干跑**：临时 `DSH_HOME` 里灌一份旧数据 → 真的 import 宿主入口 → 状态文件与提示词库
  都复制到新位置、旧文件原地不动、心跳写明 `inheritedStateFrom`；再启动一次不再继承
  （不会把删掉的预设复活）。
- **真机**：`dsh plugin --profile web install` 之后，运行中的 DSH 直接把插件**热加载**了 ——
  Loader 条目 `include:system-prompt-manager` 存在、`dsh-prompt-easymanager` 已经消失；
  设置页 `settings.section` 里的 occupant 是 `registrant: "system-prompt-manager"`、`active: true`；
  状态文件与旧文件逐字节一致，提示词库 4 条 + 正文全部到位。
- **静态**：新增 `scripts/check-identity.mjs`，把「包名 / 12 个客户端文件的注册 id /
  8 条路由 / 版本三处」对齐这件事变成一条命令。故意在副本里注掉一个 chunk 的 id、
  把一条路由改回旧前缀、把 chunk 指向不存在的文件 —— 三种都能被它抓出来。

### 安装方式一起换掉

从 `dsh plugin add <npm 包>` 改成 `link:` 本地目录
（`"system-prompt-manager": "link:/path/to/system-prompt-manager"`）。
pnpm 对 `link:` 只建软链，不复制、不解析版本、不覆盖 —— 这才是根治。
`docs/install.md` 整篇重写成「本地维护」的版本（2026-12-20 开源后改为三种安装方式并列，`link:` 降为开发用）。

---

## v0.4.8 — 进设置页默认打开「通用」那一份

- 之前第一次进「提示词管理」会默认选中 Agent 预设名单里的**默认预设**（standard），
  于是打开就看到 standard 的段落和勾选。改成默认落在**「通用」**：
  没单独配置的 Agent 预设都用它，进去先看到的是真正对所有预设生效的那一份。
  用户自己切过哪个，之后就保持哪个。

## v0.4.7 — 修三个交互 bug（删除整页空白 / 保存后不刷新 / 拖放弹回）

1. **点删除按钮整页空白**：v0.4.3 加的「删除提示词」确认弹层用了 `ActionButton`，
   但 `client.editor.js` 里**没有定义**它 —— 渲染期 ReferenceError，React 把整棵
   子树卸载，表现就是整个「提示词管理」页变空白。补上定义（并加了静态扫描，
   这类「用了没定义」的组件标识符现在是 0 个）。
2. **保存预设后界面不刷新**：草稿是从 `presetsData` 里重建的，但保存成功后
   先 `setPresetEpoch(+1)` 再发请求 —— effect 在**旧数据**上跑了一遍，
   presetId 又没变，之后不会再跑，于是显示的还是改之前的内容
   （切走再切回来才更新）。改成**等 `loadPresets()` 回来再 +1**。
3. **拖放显示线却弹回原位**：原来按「事件目标元素的上半/下半」判边界，而线画在
   下方条目的上沿（≈两条目之间的空隙），空隙不属于任何条目 —— 在那里松手时
   事件目标是外层容器、没有处理器接住，于是什么都没发生。
   改成**整张列表一个容器接管拖放，按 clientY 与各条目中线比较算边界**：
   画线用的和落点用的是同一个值，松手即落在线上。

## v0.4.6 — 新会话页下拉框改用官方槽位，控制台不再刷错误

- 新会话页（hero）的「提示词组合」下拉框不再用 DOM 补丁，改为注册到官方
  **`conversation.hero.options`** 列表槽位（「新会话行里工作区 / agent 预设之后的
  紧凑选项」，additive、replaceRisk none）。
- 之前那个 DOM 补丁找的是 `conversation.hero.agentPreset`，在现在的 dsh 上这个
  槽位**根本没渲染**（0 个容器），于是它用 MutationObserver 反复重试、
  每次把「页面上有 62 个槽位容器…」整段诊断打到控制台 —— 这就是持续报错的来源。
  补丁连同那段诊断输出一起删了。

## v0.4.5 — 卡片圆角与序号（纯 UI）

- 个人提示词卡片的拖动把手后面那个顺序号（看着像「⋮⋮ 2」）删掉了；把手保留（拖动要用）。
- 圆角从 `--dsw-radius-xl` 改小到 `--dsw-radius-md`：个人提示词卡片、同一列表里的
  原生段落卡片、以及「没有被注册的位置」灰卡片一起改，避免同一个列表里圆角不一致。

## v0.4.4 — 插入位置可按 Agent 预设分开；合并列表的间距与插入线修正

- **插入位置改为「按 Agent 预设各记一份」**：在某个 Agent 预设下拖动提示词，
  位置写进那条组合预设该 Agent 的 `anchors`（不动「通用」）；在「通用」下拖动
  才写提示词目录里的 `after`。注入与预览都按 `anchors` 优先取位置。
  —— 之前拖动只改全局 `after`，界面上却显示「还没有单独配置」，说不清到底按哪个生效。
- 合并列表里个人提示词卡片的外层加了 `marginBottom: 8px`，跟原生段落卡片的间距一致。
- 插入线改成**按边界**绘制：两个条目之间永远只有一条线（画在下方条目的上沿），
  末尾那条单独画在列表底部；不再出现「同一处两条线」。

## v0.4.3 — 个人提示词并进系统提示词列表，可插到任意原生段之间

- 取消独立的「个人提示词」区块：卡片直接排进「系统提示词」列表，可展开编辑、可删除；
  「新建提示词」也在那一行。列表里只显示**当前预设选中**的提示词。
- 每条提示词多了一个**锚点**（`after` = 插在哪一段之后；`__start__` / `__end__`）。
  拖动时按松手位置算锚点，所以能精确插到「某两条原生段之间」。
- 注入方式随之改变：不再把个人提示词注册成固定 order 的段落（注册时算不出段间位置），
  改为在装配瀑布里按锚点插入；预览也用同一个合并函数，所见即所得。
- 插入线统一为 **1px 黑色**。
- 新建/删除提示词会自动同步当前预设的选中清单（仍需点「保存」把预设存盘）。

## v0.4.2 — 拖动排序显示插入位置

- 拖动个人提示词时，指针所在卡片的上沿/下沿画一条提示线，表示松手后的落点；
  列表末尾单独有投放区（拖到最下面＝放到最后）。
- 拖拽影像改成整张卡片，不再是只拖一个「⋮⋮」。

## v0.4.1 — 预览搬到设置页；个人提示词改成拖动排序；移除会话头部入口

1. **移除会话头部的入口**：那里原来的「系统提示词预设」选项和挨着的
   「预览（正在回炉重造，敬请期待）」都删掉了，也不再注册
   `conversation.session.header.actions` 槽位。提示词组合统一在设置页按
   Agent 预设管理；新会话页的下拉框保留。
2. **预览真的做了**：设置页「提示词组合」卡片新增「预览」按钮，按当前选中的
   Agent 预设组装**最终**系统提示词 —— 原生段落（活着的会话优先，没有就冷读
   预设 scope）→ 按变体 tag 改写/关闭 → 末尾追加个人提示词，弹层里显示全文、
   段数、条数与 token 估算。
3. 分包缓存：DSH 的分块缓存键取**入口 client.js 的 rev**（mtime/size）。只改
   `client.*.js` 不动 client.js 时 rev 不变，浏览器会继续用旧分块 —— 现象是
   「代码改了、刷新还是旧界面」。新增 `scripts/bump-client-rev.mjs`
   （`npm run bump:rev`）：改完分块跑一次，刷新页面即可。
4. **个人提示词去掉「分类」和「order」**：条目不再有分类字段与手填 order，
   列表改成平铺；顺序就是 `catalog.json` 里 `prompts` 数组的顺序，用拖动
   （⋮⋮ 把手）或 ↑/↓ 调整，越靠上越先注入。
   注入位置统一成**所有原生段落之后的一个连续块**（order 20000 起，每条 +10），
   不再按分类散落在 persona / 工具说明之间。
   旧数据里的 category / order 仍能读，但不再写、也不再生效。

## v0.4.0 — 按 Agent 预设分别存提示词；修两个设置页的显示 bug

**新能力：一条组合预设可以按 DSH 的 Agent 预设（standard / 对话 / cordis / minimal …）分别存内容。**

- 每个 Agent 预设可以有自己的「个人提示词 + 系统提示词改动」；没单独配的沿用「通用」。
- 段落改写正文仍全局共享一份（按段名匹配），但「勾哪些改写、关哪些原生段」按 Agent 预设分开记。
- 设置页「提示词组合」卡片多了「按 Agent 预设：通用 / Standard / 对话 / …」一排；
  系统提示词面板会标出正在读哪个 Agent 预设的段落，并带 `?agentPreset=` 去读
  （活着的会话优先，没有就走预设 scope 冷读）。
- 会话注入按「这个会话当前绑定的 Agent 预设」取对应那份；空白会话在第一轮前
  换 Agent 预设会自动重挂。
- 会话 / 全局的分配语义不变：分配的是**预设**，具体用哪一份内容在注入时按会话的 Agent 预设决定。

**数据安全（按用户要求）**

- 读到坏数据（状态文件不是 JSON / 预设或变体不合法）时：先把状态文件复制成
  `…state.json.bak-<时间>-<原因>.json`，再把坏的那部分从活动配置移除，并在设置页顶部提示。
- 旧格式升级前自动留一份 `…state.json.pre-v4.bak`。

**修 bug**

- 新建提示词预设后列表里看不到，等勾选并保存才突然出现：
  根因是「内容为空」被当成「系统提示词（原生）」从列表过滤掉。现在只认出厂的默认预设，
  用户新建的空预设立即显示。
- 编辑并保存提示词后所有条目正文变空，关掉设置再打开才正常：
  根因是 `POST /edit` 的响应用了只含元数据的列表（没有 `text`），客户端却拿它替换了整份数据。
  现在保存响应与 `GET /edit` 同一份（含正文），客户端保存后也重新读取一次。

## v0.3.9 — 系统提示词原生/改写对比体验优化

1. 原有系统提示词功能卡片增加改写系统提示词的相关组件，可快捷对比和查看原生提示词与改写提示词。
2. 优化系统提示词功能卡片中的按钮操作体验。

## v0.3.8 — 适配 DSH 原生风格，优化设置页体验

基本使用 DSH 原生组件和样式，适配 DSH 整体风格。优化插件设置页的使用体验。

## v0.3.7 — 样式逐步换成原生样式，优化和增强一些功能的体验

样式逐步换成原生样式，优化和增强一些功能的体验。

## v0.3.6 — 优化了插件的使用体验

优化了插件的使用体验。

## v0.3.5 — 系统提示词预设重构成「三块勾选清单」，修掉段落改写不受开关管的 bug

**修掉的是一个真 bug：**

    全局注入关掉 / 会话选「不注入」  →  段落改写**照样生效**

原因是段落改写和个人提示词**是两套东西、各走各的**：改写存在一张独立的表里，
注入时无条件读取，压根不问开关、也不问这个会话选了哪条预设。

现在两半**合并成同一套规则**了。

### 为什么值钱：用户为什么看不出这个 bug

关掉全局注入是为了「这个会话我想干净地跑」—— 结果系统提示词还是被改了，
而且**界面上没有任何迹象**。用户只会觉得「模型行为怪怪的」，查不出来。

### 新模型：预设 = 从三个文件夹里勾出来的清单

    📁 个人提示词        要挂哪几条
    📁 改动提示词        哪几段被改成了什么
    📁 系统提示词        dsh 原生的那些段（全列出来，没动的也列）

某一段的三种状态：

    改过的     →  用你改的那份
    取消勾选   →  不进提示词      ← 原来的「关闭」按钮现在就是这个
    都没提到   →  用 dsh 原版

**「关闭段落」那个按钮删了。** 它原来是个独立动作（`action: "disable"`），
现在用「不勾」表达 —— 好处是一眼能看出**哪些没进提示词**，
比一个按钮留下的状态清楚得多。后端的 `disable` 动作保留（老客户端还用），
它现在等价于「取消勾选」。

### ⚠️ 关键设计：记「动作」，不记「快照」

一开始想的是「预设里存一份完整的段落快照」。**那样是错的**：

    快照 = 那一刻的原生全文。dsh 之后加了新段、改了旧段，快照都不知道。
    结果每条预设都得手动更新，而且 dsh 加的新段会**静静地不进提示词**。

改成只记「用户主动做过的动作」：

    没动过的段    不在任何名单里  →  **跟着 dsh 走**（自动包含、内容取最新）
    改过的段      记下改成什么
    取消勾选的段  记下「不要它」

于是 dsh 加了新段：**不用改任何预设，它自动就在提示词里**。

「取消勾选」必须**显式记下来** —— 不记的话「从没出现过的段」和
「用户明确不要的段」就分不开了（前者该自动包含，后者不该）。

### 作用域终于统一了

改动跟着**这会话实际生效的那条预设**走：

    会话选了预设      →  用那条
    没选，全局也开着   →  用全局那条
    都没（含全局关掉） →  **一段都不改**，系统提示词原样

判定完全交给 `presetForSession` —— 个人提示词那半一直走它。

### 默认预设

第一次加载时造一条「全原生」的（清单是空的，而空清单的意思正是「全勾」）。
用状态文件里的 `hasLoaded` 标记区分「刚装上」和「你把它删了」——
**后者不许造回来**，不然用户永远删不掉它。

### 拦住空清单

把原生段全排除、又没改过任何一段 → 保存时 400 并说清怎么办。

判据**不是「清单是空的」**（那正好是默认的全勾状态），
而是「该有的原生段全被排除了」—— 所以界面要把「当前有哪些原生段」递过来
（`availableNative`）。递不了就不拦（宁可少拦，别挡住正常保存）。

### 踩过的坑（都留在代码注释里）

**① 兼容层可能把 bug 搬个家（最值钱的一个）**

为了让老的 `/sections` 路由还能用，一开始加了段「桥接」：读的时候把老那张表
折算进清单。结果它让那张表变成**影响所有预设的一层** ——
本质上就是这次要修的 bug **换个地方复发**。

怎么发现的：把「没有生效的预设就返回 null」那句注入掉之后，
测试**照样全绿**。空的判据 = 没守住。

正确做法是**写的时候直接写进预设**，不是读的时候折算。

**② 参数校验的顺序**

把「有没有生效的预设」放在最前，于是「非法 action → 400」
「replace 缺 text → 400」「段落不存在 → 404」**全被盖成了 409** ——
而那几条校验本来就不该依赖有没有预设。

**③ `acknowledge` 要单独提前**

它**不写任何东西**，只是把漂移基准推到当前原文。所以「没有预设」对它不是错误
—— **没有记录**才是（404）。跟别的动作放一起时，那条 404 的路永远走不到。

**④ 新形状的段落输入被静默丢弃**

预设保存路由用的是老模型的 `normalizeOverrides()`，它要求 `action` 合法。
`{ text }` 这种新形状会被整条丢掉 —— 界面上看着存进去了，实际一段都没有。

**⑤ `applySelectionEdit` 在 include 分支里把正文丢了**

只记了「勾上」、正文没存进去 → 表现是「改完保存，还是原生」。

**⑥ 一条守卫差点是空的**

加「不许再有『关掉』按钮」那条反向断言时，用了另一个测试文件的习惯写法。
**空守卫比没有守卫更糟** —— 你会以为它在守着。

验证方式：注入一个「关掉」按钮，确认它真的变红。

**⑦ 改 chunk 之后必须 `npm run bump:rev`**

不顶 mtime 的话 `?rev=` 不变号，浏览器取的是**旧 chunk**，表现是「改了没反应」。

### 界面

`/sections` 多回两个字段：`availableNative`（有哪些原生段）、
`excludedSections`（哪些被排除了）。后者是勾选框画对必需的 ——
光看 `applied` 分不出「没改过」和「明确不要」。

`GET /sections` 也改成走新模型了（原来读的是那张已退休的表，
后果是「界面显示的还是改之前的样子」）。

⚠️ `globalOverrides` / `sessionOverrides` / `effectiveOverrides` 三个字段
**暂时留着**（值为空），只为让还没改完的调用方不崩。它们反映的是那两张
已退休的表，读到的永远是空。

## v0.3.4 — 加载心跳、预算说明、兼容声明修 bug

四件事，都是「`优化功能体验.md`」清单里挑出来的小项。

### ① 加载心跳 —— 新文件 `$DSH_HOME/dsh-prompt-easymanager-heartbeat.json`

排查「插件到底加载了没」原来只能开 F12 翻控制台 —— 而控制台是**易失**的，
刷一下就没了，用户也很难把那段贴出来。现在有一份落在盘上、随时能 `cat` 的记录。

**写三次，不是一次：**

    模块加载时   →  phase: "starting"
    apply 成功   →  phase: "ready"     ok: true
    apply 抛错   →  phase: "failed"    error 里有原因和堆栈

为什么要三次：**「加载了」和「生效了」不是一回事** —— 模块 import 成功但
`apply` 抛错时，进程还在、文件也读了，可功能是死的。只写一次的话这两种情况
看起来一模一样，而那正是最难查的一种失败。现在「只有 starting 没有 ready」
就说明它挂了。

**跟状态文件分开放**（`…-heartbeat.json` vs `…-state.json`）：
一个诊断信息、一个用户数据。分开放，删心跳永远不会误伤配置。

另外：原子写（`cat` 时不会看到半截 JSON）、**心跳里不含任何用户数据**
（所以能放心贴出来求助）、写失败**绝不影响插件**。

### ② 兼容版本声明 —— 顺带修了一个**真 bug**

`engines.dsh` 原来是 `>=0.1.7`。看着没问题，直到实际去算：

    semver.satisfies('0.1.7-rc.2', '>=0.1.7')   →   false

**semver 的规则是：范围里不含预发布标识时，预发布版本永远匹配不上。**
而我们跑的 dsh 全是 `-rc.N` —— 也就是说包管理器一直看到的是
「不兼容当前环境」。而且 `>=X` 这种形式**永远够不到下一个预发布版**
（0.2.0-rc.1），所以只能按次版本逐个列：

    >=0.1.7-rc.2 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0

**不写 `|| >=0.3.0`** —— 没在 0.3.x 上跑过，不声称。

新增 `dsh.compatibility.dshReleases`，逐版本标**证据等级**：
`tested`（真跑过）/ `api-identical`（没跑过，但依赖的两个 dsh 包与跑过的版本
**逐字节相同**）。哈希和复现方法写在那个字段里，不是空口说「一样」。

### ③ 预览面板：把「成本」和「缓存」讲清楚

**先查证：官方没有「提示词预算」这回事。** `dsh-system-prompt` 里搜不到任何
budget / 截断 / 大小限制 —— 所以「太长会被截断」那种警告在这儿是**假的**，不能写。

官方真正有的是两条（README 的 Token effect / KV Cache effect）：

    · 系统提示词是**每轮请求**的固定成本，不是一次性开销
    · 前缀不变时 KV cache 才有效 → 改了段落 = 前缀变了 = 缓存失效，下一轮更贵

**还加了「本插件的增量」**：原来的 totalTokens 是「原生 + 我们」的合计，
看不出「我挂的这东西花了多少」。现在分两个来源报：

    自加段落  名字是 prompt-manager:<id>，整段都是我们的
    段落改写  用覆盖记录里的 original（当前官方原文）和 text 相减

两个刻意的点：**分别估算再相减**（不用字符数差换算 —— 中英字符/token 比不同，
拿字符差换算会偏得离谱）；算不出来时报 **`null` 而不是 `0`**
（「算不出来」和「就是零」是两回事）。

### ④ 文档：说清测试的边界，收掉手抄的值

`docs/permissions.md` 新增一节，13 个套件**按「在什么上跑」分类**，
并明说**不保证**什么：不驱动真浏览器（界面靠人工核对）、不连真 dsh（宿主 API 是桩）、
不发真请求给模型、不测并发。

**顺手抓到文档里一个会烂的地方**：那份文档**手抄**了一份 engines JSON，
改了 `package.json` 却没改文档 —— 文档开始说假话而且没人会发现。
现在有守卫盯着：手抄的值必须**严格相等**、必须**明说**那是手抄、
套件名**从文档里抠出来**跟实际比对（写死名单就等于没验）。

`docs/install.md` 里那些教学用的版本号改成占位符 `v0.3.N` ——
它们是**示意**不是真相，写死了每次发版都要手改，早晚忘一次。

### 增加版本范围交叉检查

`docs_test` 里为验版本范围，自己实现了一个极简 semver 比较器。
**自己写的判据验自己写的声明，不引入外部真值就是个闭环** ——
所以这个脚本从 dsh 的依赖树里借**真的 semver** 交叉验证。

**它当场抓到一个错**（第二段没上界时 `0.3.0-rc.1` 会被误判为匹配），
**也逼着修了比较器本身**（预发布放行要求跟待判版本同一个 x.y.z）。

### 这一版我自己的判据写坏了四次

都记在测试注释里了，因为每一个都会重犯：

    ① includes() 比子串 —— 文档里 `>=0.2.0-rc.1 <0.3.0-0` **包含** `>=0.2.0`，
       所以「只改 package.json」那个错验不出来。改成抠出值严格比对。
    ② 写死套件名单 —— 「文档里点了个不存在的套件」验不出来。改成从文档抠。
    ③ 注入验证把 spawn 的 status===null（进程没跑起来）当成了「红了」。
    ④ 心跳测试里用字面量拼版本号，而本轮真实版本**恰好撞上**——
       断言退化成了废的。改成派生且结构上不可能撞。

---



DSH STORE 的自动检查把项目标成 **Catalog blocked**，四条原因：

    DSH compatibility is not explicitly declared;
    runtime source contains the files permission signal;
    runtime source contains the network permission signal;
    runtime source contains the commands permission signal;
    runtime source contains the credentials permission signal

逐条处理如下。

### ① DSH 兼容范围 —— **这一条是真缺**

以前只有 engines.node。查了 @deepseek-ai/dsh-package-manifest 的
DshEnginesManifest，它明确有 dsh 字段：

    /** Compatible DSH versions as a SemVer range, including an exact version. *\/
    dsh?: string;

补上：

    "engines": {
      "node": "^22.19.0 || >=24.0.0",
      "dsh":  ">=0.1.7"
    }

⚠️ 用 \`>=\` 不用 \`^\`：semver 里 \`^0.1.7\` 等于 \`>=0.1.7 <0.2.0\`，
而 0.x 的次版本号算破坏性变更 —— 那个上限是**假精确**，会把同一个
API 的 0.2.x 挡在外面。

⚠️ **只声明下限不声明上限**：声明上限需要有版本矩阵的测试，而我没有。
实测环境是 DSH 0.1.7-rc.2 / Node 22.23.2 / Windows x64。

### ② 四个权限信号 —— 扫了一遍，性质各不相同

    files        真的读写文件。**这是它的工作** —— 它就是靠存文件做持久化的。
    network      真的 fetch。但**全是调自己注册的本地路由**
                 （/api/prompt-easymanager/*，由 dsh 的 webServer 提供），
                 **零外部服务**。
    commands     没有真信号。那条命中只是注释里出现了「命令」二字。
    credentials  **假阳性**。命中的 token 一词**全是 LLM token 计数**
                 （估算一条提示词占多少上下文），跟身份凭据无关。

⚠️ dsh 那边**没有权限模型**可声明（参考 dsh-xray 那篇
"The dsh Plugin Ecosystem Has No Permission Model"），package.json 里
没有对应的字段。所以按商店给的第二条建议办：**写清楚**。

  · 新增 \`docs/permissions.md\` —— 人读的完整说明：碰什么、连什么、
    坏了会怎样、卸载后留什么
  · \`package.json\` 的 \`dsh.capabilities\` —— 同一份内容的**机器可读摘要**，
    四条信号逐条对应，每条带 scope

⚠️ **文档里的每条断言都有脚本核实**（不只是写完就算）：不执行子进程、
每个 fetch 都指向本地路由常量、零外部依赖、路由清单跟代码一致、
engines 跟代码一致。写完先跑一遍，抓到两条我自己写得不实的地方。

### ③ 一次性 Profile 的安装/启动/卸载证据

在**隔离的 DSH_HOME** 里从 tarball 走完整流程（真实 ~/.dsh 全程没碰）：

    ① 建一次性 profile（从随包发的 web 模板）
    ② dsh plugin --profile evidence add <tgz>      exit 0
    ③ dsh --profile evidence --dump-config         exit 0  条目里有本插件
    ④ dsh plugin --profile evidence remove …       exit 0  node_modules 与依赖都清掉

⚠️ **第 ① 步是 1，原因跟插件无关**：\`--from-default-profile\` 建完 profile
**会立刻启动它**，而默认 web profile 要占 \`127.0.0.1:3080\` —— 验证时那个端口
正被另一个 dsh 实例占着（\`EADDRINUSE\`）。**换个没被占用的端口就能到 0。**
第 ②–④ 步都是 0，装/启/卸本身没问题。

### ④ 顺手修的两个**真 bug**

**路由前缀一直是旧的。**

    /api/prompt-manager/*   →   /api/prompt-easymanager/*      （18 处）

改名那次**没改到这里** —— 改名脚本替换的是包名（\`dsh-prompt-manager\`），
而路由前缀是**短名字**（\`prompt-manager\`，没有 \`dsh-\` 前缀），所以没被命中。
⚠️ 我在当时的报告里说「路由前缀跟着变了」是**错的**，查 git 才发现从没改过。
现在改了（还没发布，没有兼容负担），并且加守卫盯住**两份常量不许飘** ——
路由常量在 \`index.js\` 和 \`client.js\` 里各有一份，少改一边就是前端 404。

**\`/defaults\` 这条退役路由删掉了。**

它原来是「留着但不干活，回 410 告诉调用方去哪儿」。那个设计的前提是
**有老客户端** —— 而这个插件从没发布过，没有老客户端。
路由、常量、客户端那份死常量（\`ROUTE_DEFAULTS\`，只在注释里出现过）一起删。

> 同一个道理，之前那两处「改名兼容读」（老状态文件名、老环境变量）也是
> 白带的复杂度，v0.3.2 已经去掉了。

---


## v0.3.2 — 提示词库移出包外（能发 npm 的前提）

### 为什么必须搬

库原来在**包内**（<包>/prompts/）。本地 link: 装法**看不出问题** ——
包里就是源码目录，读写都正常，所以一直没暴露。

但装在 node_modules 里的包目录**是可以被覆盖的**：

    用户 pnpm update
      → 包目录整个换掉
      → 他攒的提示词**全没了**

这是发 npm 的硬前提 —— 不搬就不能发。

### 搬到哪

    ~/.dsh/dsh-prompt-easymanager-state.json   预设、会话选择、段落改写（本来就在这）
    ~/.dsh/prompts/catalog.json                库的目录（条目元数据）  ← 新
    ~/.dsh/prompts/<id>.md                     每条提示词的正文        ← 新

跟状态文件并排。DSH_HOME 改了它跟着走。

### 迁移（会动你现有的库）

老位置有货、新位置没有 → **自动搬过去**（catalog + 所有正文）。
**老位置留着不动**（不是删）—— 新版有问题时能退回去。

四个边界都做了测试，每个错了都会**丢数据或覆盖数据**：

    ① 老位置有货、新位置空   → 要搬
    ② 老位置是空库           → **不搬**（发布包里那个就是空的，别当用户数据）
    ③ 老位置没 catalog       → 不搬（不新建空文件）
    ④ 新位置已经有库         → **不许覆盖**

⚠️ ②特别要紧：发布包里的 catalog 恒为空库。要是「存在就搬」，
新装的人一打开就被塞一份空迁移。

### 顺手删掉的东西

库搬出去之后，下面这些**全变成多余的**：

    prompts/.gitignore              不用挡了（库不在仓库里）
    scripts/pack-release.mjs        不用「清空再打包」了（包里本来就没库）
    package.json 的 pack:release、files 里的 prompts
    docs_test 里守这套机制的那一节（11 条断言）
    根 .gitignore 里那段解释

**不能只删测试** —— 删了机制还留着守它的断言，测试就红；
只删断言不删机制，代码里就留着死文件。两边一起动。

### 顺带修的

  · 老环境变量名 DSH_PROMPT_MANAGER_CATALOG 不再认了 —— 只认
    DSH_PROMPT_EASYMANAGER_CATALOG。**没发布过，没有「老用户」**，
    留着兼容读只是白带的复杂度。（原来那两处「改名兼容」也一并去掉。）
  · 状态文件的**改名兼容读**同样去掉了 —— 同理。

### 这一版踩到的坑

  · **fs.cpSync 在这个环境里崩**（退出码 0xC0000409）—— 测试里造临时目录时
    踩到，逐个 copyFileSync 就没事。成因不明，绕开了。

  · **测试崩了 ≠ 测试红了**。去掉 mkdirSync 的 recursive 之后，
    测试**进程直接崩**（读一个不存在的文件），报出来是「? 条」、
    后面所有断言都没跑。加固成「文件不在 = 一条正常的失败断言」，
    这样才看得出是哪坏了。

  · **注入验证脚本必须 try/finally 还原**。第一版没有，
    spawn 崩了之后**注入留在了源文件里** —— 我手工看才发现。

  · **Node 的 ESM 缓存不认查询串**。所以「用不同环境变量加载插件四次」
    在一个进程里做不到（模块只求值一次）。改法：把迁移逻辑抽成
    scripts/lib/library-migration.mjs 里的**纯函数**，直接测它 ——
    想测几个场景就测几个。

---


## v0.3.1 — 改名 dsh-prompt-easymanager（为发 npm）

**改名的原因**：npm 上的 \`dsh-prompt-manager\` 已经被别人占了
（SaiSenBox 的另一个实现，2026-08-15 首发，跟这个插件**没有关系**）。
不换名字就没法发 npm。

### 改了哪些地方

这个字符串同时是**好几种身份**，所以不是「全局替换」那么简单 —— 扫出 82 处：

| 身份 | 改法 |
|---|---|
| npm 包名 / DSH 插件 id / cordis 注册名 | 全改 |
| **chunk 注册 id**（\`__ModuleLoader__.load({id})\`） | 全改（8 个文件） |
| URL 路由前缀 | 全改（\`/api/prompt-manager/*\` → \`/api/prompt-easymanager/*\`） |
| 状态文件名 | 改，**但要兼容读老文件**（见下） |
| 环境变量 | **新名字也认，老名字继续认** |
| CHANGELOG 里的历史 | **不改** —— 那是事实 |

⚠️ **chunk 注册 id 漏一个就加载不到**：DSH 解析包内 chunk 靠
「包名 + 文件名」（\`dsh-prompt-easymanager/client.picker.js\`），
所以 \`client.js\` 和每个 \`client.*.js\` 里的 id 必须字字一致。

### 兼容读老状态文件（不然老用户配置全丢）

状态文件名跟着包名变了：

    ~/.dsh/dsh-prompt-manager-state.json      → 老
    ~/.dsh/dsh-prompt-easymanager-state.json  → 新

只认新名字的话，升级后**读不到自己那份配置**，打开插件一片空白
（跟 v0.3.0 那个「开关关着就丢配置」是同一类后果）。

策略：**新名字优先；新文件不在而老文件在 → 读老的**。
写的时候一律写新名字，所以读一次就迁过来了；**老文件留着不动** ——
万一新版有问题，退回去还能用。

### 环境变量也留了旧名

    DSH_PROMPT_EASYMANAGER_CATALOG    ← 新
    DSH_PROMPT_MANAGER_CATALOG        ← 老，继续认

已经按老名字配了的人**不该因此静默失效** —— 那种失败不报错，
只是「以为配了却没生效」，最难查。

### 顺手补的包元数据（要发 npm 就得像个正经包）

    author / repository / homepage / bugs / keywords / engines / publishConfig
    \`pack:check\` 脚本
    \`dsh.repo\` 从 \`local/dsh-prompt-easymanager\` 改成真的仓库地址（原来是过时的）

\`engines\` 写的是 \`^22.19.0 || >=24.0.0\` —— 跟另一个实现对齐，
免得装到不支持的 Node 上再出怪问题。

### 升级方法

    dsh plugin --profile web remove dsh-prompt-manager
    dsh plugin --profile web add dsh-prompt-easymanager

---


## v0.3.0 — 预设成为「唯一载体」；会话页换成预设下拉框

这一版是**加功能**（所以进中位），也是改动最大的一版 —— 数据模型换了。

### 换了什么模型

以前是「两层提示词」：

    全局默认 defaults[]        一串裸的提示词 id
    会话分配 assignments[sid]  另一串裸的提示词 id
    段落改写 sectionOverrides  又是单独一份

现在**预设**是唯一的载体 —— 一条预设 = 个人提示词 + 系统提示词改动：

    global:      { enabled, presetId }
    assignments: { "<会话>": "<预设 id>" | null }
    presets:     { "<id>": { name, prompts[], sections{} } }

**「原生」是一个状态，不是一个选项** —— 一段没被预设改过，它就是原生的。

### 界面上变了什么

  · **会话页头部**：原来的多选面板 → **一个预设下拉框**（532 行削到 210 行）。
    点一下就生效，没有「应用」按钮。三个状态分得清清楚楚：

        具体预设    这个会话用它
        系统提示词  显式什么都不挂（压过全局）
        跟随全局    吃全局那条（全局改了就跟着变）

    > 后两个**不能合并**：全局开着时，前者一条都不挂，后者吃全局那条。
    > 合并了就没法表达「这个会话别挂全局的」。

  · **标签按场景显示**：有个人提示词→预设名；只有系统改动→「系统提示词 · 改」；
    都没改→「系统提示词」。

  · **新会话页**：工作区 / agent 预设后面插了同一个下拉框。
    只能 **DOM 补丁** —— 那一行的两个槽位都是 kind 为 single 且已被占，
    也没有第三个槽位。好处是**不碰 dsh 的文件、它更新不会覆盖**。

  · **设置页**：全局注入开关**合进提示词组合卡片**（它管的就是这一层）；
    卡片头一行就是全部动作 —— 开关 / 标题 / 下拉 / 保存 / **删除** / 刷新；
    勾选区加了一排**系统提示词 tag**（勾 = 这段的改动留在预设里）。

  · 开关**关掉 = 全局这一层整体停用**：没自己选过的会话什么都不挂，
    会话页也只能选「具体预设」或「系统提示词」，**不能跟随全局**。

### 迁移：会动你现有的配置

老数据（defaults 数组 + 裸 id 的 assignments）会自动搬成预设。
**演练真机状态文件时发现过一个会丢配置的 bug**：

    你的状态是 defaults: ["my-prompt-1"] + enabled: false
    原来的迁移只在**开关开着**时才搬 → 你那一条**什么都不剩**

修成「不管开关开着还是关着都搬」，并且**开关照原位保留**
（迁移的职责是保住配置，不是替你决定要不要开）。

### 这一版踩过的坑（都留在代码注释里）

  · **面板背景用了遮罩色**（--dsw-alias-bg-overlay）—— 变量存在、明暗也不同，
    但深色下它是中灰 #61666b，把面板糊成一片灰。
    正解是弹层自己用的 --dsw-specific-menu + --dsw-menu-backdrop-filter。
    **判据从「变量存不存在」升级成「语义对不对」**。

  · **props 被换成了两个字段** —— renderOption(p, { hoverId, setHoverId })
    把完整 props 顶掉了，sessionId 丢了 → 后端 400「缺少 sessionId」
    → 表现是**点了没反应**。断言只查了「发的是什么」，没查「带全了没有」。

  · **DOM 补丁找了四次位置**：往上两层走太高 →
    精确的 aria 属性太紧（0 个）→ 数孩子太松（插到发送按钮后面）→
    最后**读 dsh 源码**找到它自己的槽位键 data-slot="conversation.hero.agentPreset"。
    **前三次都在猜结构，第四次才去读源码。**

  · **同一件事写在两个地方**：会话页的「点完刷新 + 关面板」写进了模块级函数，
    而那函数看不到面板闭包里的 tick —— ReferenceError 被 catch 吞了，
    **一直是坏的而没人知道**。改成回调，两个面板走同一条路。

  · **整节测试被压成一行**：加测试的脚本把数组跟字符串相加
    （BLOCK + anchor 会变成 join(",")），语法上是**逗号表达式**，
    node --check 过得去，**整节不执行**、测试全绿。
    靠「加完断言总数没变」发现。**踩了两次。**

### 顺带

  · 界面跟随 dsh 明暗主题（11 处硬编码灰度改成主题变量）
  · 下拉菜单按 **dsh 原生菜单项**重做（34px / 6px 8px / radius-md / 13px）
  · 补了 hover 反馈（内联样式写不了 :hover，得自己跟 state）
  · 删掉 5 处「本地兜底的样式常量」—— 它们**顶掉了**宿主给的值，
    让「宿主漏给常量」那条守卫**形同虚设**
    （注入验证：删之前全绿，删之后当场抛）

---


## v0.2.8 — 修 `import failed: [object Promise]`

拆包之后真机上启动就挂：

```
Failed to load plugins
dsh-prompt-manager: import failed: [object Promise]
```

**原因：在 `factory` 里等了 chunk。**

DSH 的 client bundle 是**同步 CJS 工厂**：

```js
window.__ModuleLoader__.load({
  id: "dsh-prompt-manager",
  factory: (require) => {
    var module = { exports: {} };
    // …
    return module.exports;   // ← 必须直接返回
  },
});
```

为了「label 这类东西第一帧就要用」，在 factory 里写了
`var helpersBox = useChunk(loadHelpers)`。而 `require.async` 在浏览器里返回的是
**真 Promise** —— 在 factory 里等它 = factory 抛出一个 pending Promise，
`module.exports` 永远返回不了，宿主拿到的是「没有导出」，报 `[object Promise]`。

**两处都错，都得改：**

1. **factory 必须同步。** `client.helpers.js` 那 66 行（段落中文名表 +
   `sectionLabel` + `fmtTokens` + 路由常量）搬回宿主的模块级。
   `fmtTokens(p.tokens)` 是当函数调的，做成延迟 getter 也没用 —— 拿不到就是
   `undefined is not a function`。不为省 66 行留一个「factory 不许异步」的隐性约束。

2. **factory 里不许调 hooks。** `useChunk` 内部是 `react.useState`，
   在 factory 里调它就是 `Invalid hook call`。

### 测试为什么没拦住：影子层比真 React 宽松

两处都补上了，都是**通用**检查，不是给这一个 bug 打补丁：

| 补的检查 | 在哪 | 拦什么 |
|---|---|---|
| factory 返回值必须是对象、不能是 thenable | `scripts/lib/client-loader.mjs` 的 `load()` | 「在 factory 里等 chunk」这一类 |
| 渲染之外调 `useState` 直接抛 | `client_render_test.mjs` 的影子层 | 「在 factory 里调 hooks」这一类 |

影子层以前对 `useState` 是照单全收的，所以 `useChunk(loadHelpers)` 在测试里
一路绿灯。现在它跟真 React 一样会抛。

**教训**：影子层每宽松一处，就有一类真机故障在测试里隐形。宽松必须是**故意**的、
写下来的，不能是「顺手就没检查」。

---

## v0.2.7 — 客户端拆包

`client.js` 原来是 **3817 行**的单文件，其中 `PromptEditor` 一个函数就占 **1878 行**（49%）。
拆成宿主 + 3 个包内 chunk：

| 文件 | 行数 | 装什么 |
|---|---:|---|
| `client.js` | 480 | 注册、会话头部那一个按钮、样式常量、纯函数、按需加载 |
| `client.picker.js` | 1129 | 多选面板 + 会话头部入口 |
| `client.preview.js` | 359 | 最终系统提示词预览 |
| `client.editor.js` | 2227 | 设置页那一栏（原来挤在宿主里的那一大块） |

（中途还有过一个 `client.overlay.js` 和一个 `client.helpers.js`，都删了 ——
前者是死代码，后者是上面那个 `[object Promise]` 的根因。）

### 用的是什么机制

DSH 的客户端模块系统支持**包内 chunk**：把文件命名成 `client.<名字>.js`、
注册时带上 `chunk` 字段，宿主就能用 `require.async("./client.xxx.js")` 按需拉。
官方 `dsh-client-ui-sidebar-documentpreview` 的 PDF / Excel 预览就是这么做的
（那两个 chunk 各有 7MB）。

**注册键必须写全**：

```
register() 里：ownerId = id 去掉结尾的 /client  →  "dsh-prompt-manager"
              key     = ownerId + "/" + chunk 字段
importChunk 找的正是： "dsh-prompt-manager/client.picker.js"
```

而 `require.async` 收的是**相对说明符**（`"./client.picker.js"`），不是这个键 ——
一开始把完整注册键传了进去，被 `if (!spec.startsWith("./"))` 当成「别的包」去 import，
chunk 永远拉不起来。

**`dsh.client.external` 帮不上忙**：那里列的名字必须是**别的包**的 boot row，
写本包的文件名会被判成「本包要求自己」，构建期直接抛错。

### 样式常量为什么留在宿主

宿主自己还要渲染会话头部那一个按钮，**注册期**就得有；chunk 是异步到的，等不了。
给 chunk 用的那几个纯函数通过 `CHUNK_API` 显式传过去 —— 同一个东西在几个文件里
各写一份，迟早改一处漏一处。

### 顺手修掉的三个真问题

拆的过程中测试抓出来的。**都不是「拆坏了」，是原来就有毛病、只是没人看得见**：

1. **多选面板里点「预览」会炸。** 面板和预览本来在同一个文件里，靠闭包互相看得见。
   拆开之后面板那一份里 `PreviewPanel` 成了未定义 —— 而且**点了才炸**：
   React 随即卸载整棵子树，看起来就是「点了预览之后控件全没了」。
   现在宿主把面板和预览**一起**拉好，预览随 props 交给面板。

2. **`useChunk` 的缓存键曾经是每次渲染都新建的函数。** 上面第 1 条的同一类问题：
   缓存永远 miss，组件每次都重新等一个 Promise，表现是「那一栏一直是空的」而且不报错。
   现在加载器放在模块级，引用恒定。

3. **`client.overlay.js` 是死代码。** 按「浮层只有 17 行，两边各留一份」处理，
   结果宿主白拉了一个**没有任何人读它导出**的文件。删掉了，
   旧版实现说明不再随仓库保留。

   顺带发现一个更值钱的：`OVERLAY` / `PANEL` / `PANEL_HEAD` 那一族常量
   其实是被**面板和预览两个 chunk 从 `api.style` 取的** —— 不是各自复制的。
   所以它们必须留在宿主，删 `client.overlay.js` 的时候差点一起删掉。

### 测试也跟着改了

`scripts/lib/client-loader.mjs` 新增一个客户端沙箱：**复刻 DSH 真实的注册规则**
（`ownerId + "/" + chunk`），把 chunk 当脚本读出来执行一遍。
注册键写错的话它就直接报「bundle loaded without registering」——
而不是简单地 `require` 一下文件让测试变成「自己考自己」。

宿主那份 api 也是**抓来的**（`sandbox.lastApi`），不是测试照着复刻的 ——
复刻的话宿主漏传一个样式常量，测试照样全绿。

静态扫描（样式常量是否都有定义、有没有编出来的段落键、主题变量写法）现在扫
**全部 4 个客户端文件**：只扫 `client.js` 的话，那些东西大多搬进了 chunk，断言会
「全绿但什么都没扫到」，比没有还糟。

`client_render_test.mjs` 从 229 条断言涨到 **283 条**。

---

## v0.2.6 — 两个分类的建议 order 跟 dsh 自己的段落撞了

### 问题

`order` 决定段落在最终提示词里插在哪。本插件给分类配了「建议 order」，
选分类时自动带出来。但这两个值是**拍脑袋定的**，没跟 dsh 原生段落对过：

| 分类 | 原来的建议 order |
|---|---:|
| 领域 | 500 |
| 工具 | 3000 |

而 dsh 原生段落的 `order` 是：

```
plan:policy     300
team:policy     400
tools:ptc-only  2900
tools:sdk       2900
```

### 撞了会怎样

| 我们的 | 原生 | 结果 |
|---|---|---|
| 领域 500 | `plan:policy` 300 / `team:policy` 400 | 领域提示词**插在计划策略之后** —— 但它讲的是业务知识，应该在策略之前 |
| 工具 3000 | `tools:ptc-only` 2900 | 正好都在 2900 之后，**这条其实没错** |

第二条是碰巧对的。**碰巧对的东西最危险** —— 官方哪天把 `tools:*` 挪到 3100，它就错了。

### 还有一个说明写错了

界面上那句提示原来是：

> `order 决定插入位置：100 在 persona 之后、工具说明之前；2900 在工具说明之后。`

2900 就是 `tools:ptc-only` **自己的** order。把「别人的 order」当成「分界线」写进说明，
用户照着填 2900，就会**正好和官方段落撞在同一格**，谁在前谁在后取决于稳定排序的实现。

### 改动

| 分类 | 原 | 新 | 为什么 |
|---|---:|---:|---|
| 领域 | 500 | **950** | 落在 `team:policy`(400) 之后、技能段(~1000) 之前 |
| 工具 | 3000 | **3200** | 明确在 `tools:*`(2900) 之后，留 300 的余量 |
| 身份 | 100 | 100 | 本來就对（`deployment:persona-*` 是 10/20） |
| 输出 | 3300 | 3300 | 本來就对 |

界面那句提示改成：

> `100 = persona 之后；950 = 策略之后；3200 = 工具说明之后。`

**报的是分类名，不再是别人的 order 数字。**

### 为什么原来的测试没拦住

`section_order_test.mjs` 当时**只检查插件自己的分类之间有没有冲突**，
从来没拿 dsh 真实段落的 `order` 比对过 —— 而冲突恰恰发生在「我们的」和「官方的」之间。

### 补的测试：`scripts/section_order_test.mjs`（26 条断言）

从 dsh 源码里读出真实的 `SECTION_ORDERS`，逐个跟分类建议 order 比对：

- 任何分类的建议 order **不得等于**任何原生段落的 order
- 「领域」必须 > `team:policy` 且 < 技能段
- 「工具」必须 > `tools:*`

**这是从「自己和自己比」升级成「跟真实数据比」。**

### 这一类错误的共同点

**用一个值去表达「跟别人的相对位置」，却不检查别人现在在哪。**

修法不是把 500 改成 950，是**把检查补上** —— 否则下次还是拍脑袋。

---

## v0.2.5 — 分类改回 `<select>`

原来用 `<input list="…">` + `<datalist>`，想「既能挑又能写」。真机上 `<datalist>`
在部分浏览器/主题下**弹不出来**，等于选不了。改回原生 `<select>`。

---

## v0.2.4 — 修的两处预览细节

### 一、「第 66 轮」看着旧，其实是对的

预览取会话日志里最后一条 `system/message`。有问题的那次取到了**最后一条空事件**，
显示成很旧的轮次。改成取**最后一条有正文的**。

### 二、取日志要取「最后一条**有正文**的」

同上。

### 三、顺手：纯文本 UI 里混进了 markdown 星号

预览正文里原本直接显示 `**粗体**` 的字面量。纯文本环境不做 markdown 渲染，去掉星号。

---

## v0.2.3 — 修的两个「看着像没事、其实在骗人」的问题

### 一、`assemble()` 漏传了 `agent`

预览里**上下文段恒为 0 tokens**。原因是调用 `assemble({ agent })` 时没传 `scope`，
而 `assemble` 是 **scope 分发**的 —— 不带 scope 读，scoped 注册的段落一个都看不见。

正确写法见 `dsh-agent/lib/types/dispatch.js` 的
`assembleContextFor(agent) => { agent, scope: agent }`。

### 二、那行汇总本身也在误导

同一处，汇总把「读不到」显示成「就是 0」。**0 和「没读到」必须能分开。**

---

## v0.2.2 — 修删掉「正在被用」的提示词后留烂摊子

删掉一条正在被会话引用的提示词，会话的分配表里就留下一个**指向不存在 id 的悬挂引用**。
挂载时静默跳过，界面上却显示「已挂载 N 条」。

加了 `pruneMissing()`：装载提示词库后把悬挂引用清掉，并回报清了哪些。

---

## v0.2.1 — 删掉了做不到事的子代理工具

v0.3.0 曾加过 `list_personas` / `get_persona` 两个工具，**v0.2.1 删掉了**。

**原因**：原以为 dsh 的 `subagent` 工具有个 `persona` 参数可以让模型传。**没有。**
模型能传的只有这些：

```
description（必填）、prompt（必填）
provider / model / reasoning_effort、run_in_background
```

`persona` 是**插件级 config**（`dsh-tool-subagent` 的 `Config` 里的一项），
由 `config.persona` 填进内部请求 —— 模型够不着。
所以那两个工具取回正文也**没地方送**，是死路。

**留着比没有更糟** —— 模型会以为能用，然后白折腾一轮。

### 那到底能不能设子代理人格？能，但是全局的

在 profile 的 `cordis.patch.yml` 里配置 `tool-subagent`：

```yaml
- id: tool-subagent
  config:
    persona: |
      # 角色
      你是代码审查员。只读文件，不改不写。
      发现问题分「必须修」「建议」两档，每条附文件路径和行号。
```

| | 效果 |
|---|---|
| 谁决定用不用 | **平台强制加**，不依赖模型选择 |
| 生效范围 | **所有**子代理，不能这次派审查员、下次派研究员 |
| 何时生效 | `cordis.patch.yml` 是 `patchReload: live`，改完即生效 |
| 和本插件的关系 | **没有关系** —— 本插件管不到它，这里只是把方法记下来 |

**顺带说清一件容易混的事**：这个 `persona` 是**顶掉**子代理的 persona 段
（`deployment:persona-prefix`），不是追加。子代理的其余段落（工具说明、harness 身份）照旧。
它要求 provider 支持 `persona` 能力；两个内置 provider
（`dsh-subagent-spawn-in-process` / `dsh-subagent-fork-in-process`）都声明了 `persona: true`。

### 为什么不做成「自己实现一个带 persona 的子代理工具」

那要自己重写 spawn 逻辑、自己管生命周期，等于把 `dsh-tool-subagent` 抄一遍 ——
而它已经有完整的进程内/派生两条路径。**为了一个参数抄一个工具，不值。**

---

## v0.2.0

小的界面与文案调整。

## v0.1.9

- **删掉 `replace`（替换）模式** —— 见下。目录里残留 `replace` 模式会给出迁移提示。
- 「任意组合都合法」：不再有互斥约束。

### ⚠️ `replace`（替换）模式已在 v0.1.9 删除

原来是「用这条提示词**替掉** dsh 的全部原生段落」。
问题：一旦替掉，工具说明、harness 身份这些也一起没了，agent 直接不会用工具。
**这不是一个用户能安全使用的开关**，删掉。

想改某一段，用「段落改写」（v0.4.0 起）—— 它只动你指定的那一段。

## v0.1.8

修文案与状态点颜色。

## v0.1.7

- 每条提示词有自己的 `order`，插到指定位置（原来是固定追加到末尾）
- 分类 + 建议 order
- 会话头部状态点

---

## v0.1.6 — 首次发布

由 `dsh-infinite-gen-4` v0.9.3 改造而来：从「按会话开关一段写死的载荷」
变成「按会话选择任意提示词 + 预览最终结果」。

### ⚠️ 两个曾经「点了没反应」的坑（v0.1.6 修复）

#### 1. HTTP 路由的 `path` 必须是单个字符串，不能传数组

曾经写 `connection.fetch.register({ path: [A, B, C, D], ... })`，
结果**四条路由全部失效** —— 界面上所有按钮点了都没有任何反应。

原因：`dsh-client-connection` 把路由存在 `Map` 里，按 `url.pathname` **精确匹配**：

```
lib/index.js:611  const route = this.fetchRoutes.get(url.pathname);
lib/index.js:634  this.fetchRoutes.set(route.path, registered);
```

键写成数组，`get(pathname)` 就永远取不到，请求落到服务器的默认处理（404）。
类型也写明了：`dsh-host-webserver/lib/types/index.d.ts:36` → `path: string`。
所有一方插件（`/api/file`、file-upload、deliverables）传的都是单个字符串。

**正确做法**：

```js
[A, B, C, D].map((p) =>
  connection.fetch.register({ path: p, methods: [...], requestBody: "buffered", fetch: handler })
)
```

四条路径共用一个 handler，内部按 pathname 分发。测试里有专门的防回归断言
盯住「每个 path 都是字符串」。

#### 2. 浮层必须 portal 到 `document.body`

预览弹窗原本渲染在会话头部那一行**里面**。`position: fixed` 会被祖先的
`transform` / `overflow` / `contain` 关住 —— 点击有响应、fetch 也成功，
但**画面上什么都没出现**。

一方插件（`dsh-client-ui-attachment`、`dsh-client-ui-chat`）统一用
`reactDom.createPortal(..., document.body)`。客户端半体要 `require("react-dom")`。

#### 3. 操作都要有可见反馈

- 选提示词 → 「已挂载，下一步生效」/「已选择，但未挂载（原因）」
- 点预览 → 弹窗；失败时红色提示条
- 点 ↻ → 「已重载 N 条提示词」，有格式问题时显示第一条问题
- 按钮忙碌时 ↻ 变成 `…`，下拉框变半透明
- 提示 4 秒后自动消失

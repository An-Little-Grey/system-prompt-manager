// system-prompt-manager · 个人提示词库（包内 chunk）
//
// 由 client.editor.js 用 require.async 拉起；必须注册成 id "system-prompt-manager"
// + chunk 文件名，否则宿主报「loaded without registering」。
//
// ⚠️ 改完必须重启 dsh —— chunk 的 rev 跟着 client.js 的 mtime 走。改完跑
//    `npm run bump:rev`。
//
// 这一块是**提示词库本身**：平铺列表（拖动排序）、展开详情、编辑表单、新建/刷新。
// 分工：总开关管「注不注入」，提示词组合管「哪几条生效 + 预设」，
// 本块管「库里有哪几条、每条长什么样」，系统提示词管「dsh 原生段落怎么改写」。
//
// ⚠️ **状态不在这里**：prompts / busy / edit / openId / closedCats / message / err
//    以及 send / load 全留在 client.editor.js —— 它们跟 /state、/edit、/reload
//    几条接口的数据流缠在一起，而且测试按 hook 下标塞状态。本块只搬渲染。

window.__ModuleLoader__.load({
  id: "system-prompt-manager",
  chunk: "client.editor.library.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var react = require("react");

    function create(api) {
      var ActionButton = api.ui.ActionButton;
      var Button = api.ui.Button;
      var Input = api.ui.Input;
      var Menu = api.ui.Menu;
      var Modal = api.ui.Modal;
      var Tag = api.ui.Tag;
      var IconChevronDownOutlineRegular = api.ui.IconChevronDownOutlineRegular;
      var fmtTokens = api.tokens;
      var CARD = api.style.CARD;
      var CARDS_GRID = api.style.CARDS_GRID;
      var CARD_ACTIONS = api.style.CARD_ACTIONS;
      var CARD_DESC_ROW = api.style.CARD_DESC_ROW;
      var CARD_DETAILS = api.style.CARD_DETAILS;
      var CARD_HEAD = api.style.CARD_HEAD;
      var CARD_HEADING = api.style.CARD_HEADING;
      var CARD_MAIN_ROW = api.style.CARD_MAIN_ROW;
      var CARD_TITLE = api.style.CARD_TITLE;
      var CHEVRON = api.style.CHEVRON;
      var CHEVRON_OPEN = api.style.CHEVRON_OPEN;
      var DD = api.style.DD;
      var DETAILS_GRID = api.style.DETAILS_GRID;
      var DT = api.style.DT;
      var FORM = api.style.FORM;
      var FORM_FIELD = api.style.FORM_FIELD;
      var FORM_LABEL = api.style.FORM_LABEL;
      var FORM_ROW = api.style.FORM_ROW;
      var FORM_TEXTAREA = api.style.FORM_TEXTAREA;
      var HEADING_COUNT = api.style.HEADING_COUNT;
      var HEADING_TITLE = api.style.HEADING_TITLE;
      // ⚠️ MODE_LABEL **不在 api.style 里** —— 宿主是当 api.mode 导出的
      //    （跟 api.label / api.tokens 一样，是函数不是样式对象）。
      var MODE_LABEL = api.mode;
      var MONO = api.style.MONO;
      var MUTED = api.style.MUTED;
      var RAW_NAME = api.style.RAW_NAME;
      var STATUS_LINE = api.style.STATUS_LINE;

      /**
       * 按分类把提示词分组。
       *
       * ⚠️ 原来这段在编辑器里**写了两遍**（一遍在空态判断之前、永远走不到，
       *    一遍在 else 分支里），连注释都一样。搬过来时合成一份。
       */
      function groupByCategory(props) {
  // ⚠️ v0.4.1 起列表改成平铺（分类已移除），这个分组函数只为兼容旧调用保留。
    // 空分类不显示（只有一条也不显示，免得满屏小标题）。
    var seen = {};
    var groups = [];
    for (var gi = 0; gi < props.builtinCategories.length; gi++) {
      groups.push({ id: props.builtinCategories[gi].id, items: [] });
      seen[props.builtinCategories[gi].id] = true;
    }
    var customs = [];
    for (var pi = 0; pi < props.prompts.length; pi++) {
      var c = (props.prompts[pi] && props.prompts[pi].category) || "other";
      if (!seen[c]) {
        seen[c] = true;
        customs.push(c);
      }
    }
    customs.sort();
    for (var ci = 0; ci < customs.length; ci++) groups.push({ id: customs[ci], items: [] });
    for (var qi = 0; qi < props.prompts.length; qi++) {
      var qc = (props.prompts[qi] && props.prompts[qi].category) || "other";
      for (var gj = 0; gj < groups.length; gj++) {
        if (groups[gj].id === qc) {
          groups[gj].items.push(props.prompts[qi]);
          break;
        }
      }
    }

        return groups;
      }

  /** 取某个分类的建议 order；自定义分类返回 null（没有建议值）。 */
  function suggestedOrderOf(category, props) {
    for (var i = 0; i < props.builtinCategories.length; i++) {
      if (props.builtinCategories[i].id === category) return props.builtinCategories[i].order;
    }
    return null;
  }

  function categoryName(id, props) {
    for (var i = 0; i < props.builtinCategories.length; i++) {
      if (props.builtinCategories[i].id === id) return props.builtinCategories[i].name;
    }
    return id || "其他";
  }

  /**
   * 改分类时**带出建议 order**（用户选的方案）。之后 order 仍然可以手改。
   * 自定义分类没有建议值，那就保持原样不动。
   */
  function setCategory(v, props) {
    props.setEdit(function (prev) {
      var next = Object.assign({}, prev, { category: v });
      var sug = suggestedOrderOf(v, props);
      if (sug !== null) next.order = sug;
      return next;
    });
  }

  function newPrompt(props) {
    var base = "my-prompt";
    var n = 1;
    var ids = {};
    for (var i = 0; i < props.prompts.length; i++) ids[props.prompts[i].id] = true;
    while (ids[base + "-" + n]) n += 1;
    // 分类和 order 都去掉了：位置由列表顺序（拖动排序）决定。
    props.setEdit({
      isNew: true,
      id: base + "-" + n,
      name: "新提示词",
      description: "",
      mode: "append",
      text: "",
      source: "none",
    });
  }

  function field(key, props) {
    return function (e) {
      var v = e.target.value;
      props.setEdit(function (prev) {
        return Object.assign({}, prev, { [key]: v });
      });
    };
  }

  /**
   * 设置页里的回车只用于换行 / 确认当前输入，不再往页面级快捷键冒泡。
   *
   * 宿主和其它插件会在 window/document 上监听键盘；普通回车被它们
   * 当成自己的动作（比如发送），于是正文输入框里回车不换行、反而触发
   * 别的功能。Shift+Enter 不在它们的绑定里，所以之前只有它能换行。
   * 这里只拦传播，不 preventDefault —— 换行仍由 textarea 原生完成。
   */
  function stopEnterPropagation(e) {
    if (e.key === "Enter") e.stopPropagation();
  }

  function MenuSelect(props) {
    var openState = react.useState(false);
    var open = openState[0];
    var setOpen = openState[1];
    var current = props.options.find(function (option) { return option.id === props.value; });
    var anchor = react.createElement(
      ActionButton,
      {
        type: "button",
        disabled: props.disabled,
        title: props.title,
        "data-pm-category": props["data-pm-category"],
        "aria-haspopup": "menu",
        "aria-expanded": open ? "true" : "false",
        onClick: function () { setOpen(function (value) { return !value; }); },
      },
      [
        react.createElement("span", { key: "label" }, current ? current.label : props.placeholder || "选择"),
        react.createElement(
          "span",
          { key: "icon", style: { color: "var(--dsw-alias-label-tertiary)", display: "inline-flex" } },
          react.createElement(IconChevronDownOutlineRegular, { size: 12 }),
        ),
      ],
    );
    return react.createElement(Menu, {
      open: open,
      anchor: anchor,
      items: props.options.map(function (option) {
        return { id: option.id, label: option.label, disabled: option.disabled === true };
      }),
      selectedId: props.value,
      onSelect: function (id) {
        setOpen(false);
        props.onChange(id);
      },
      onClose: function () { setOpen(false); },
      portal: true,
    });
  }

  function renderForm(props) {
    if (!props.edit) return null;
    var idOk = /^[a-z0-9][a-z0-9._-]*$/i.test(props.edit.id || "");
    return react.createElement("div", { style: FORM, onKeyDown: stopEnterPropagation }, [
      props.scopeAgentPreset
        ? react.createElement(
            "div",
            { key: "scope", style: MUTED },
            "保存后只用于当前 Agent 预设「" +
              (props.scopeAgentPresetName || props.scopeAgentPreset) +
              "」；其他预设看不到，也不会被改到。",
          )
        : null,
      react.createElement("div", { key: "r1", style: FORM_FIELD }, [
        react.createElement("span", { key: "l", style: FORM_LABEL }, "id"),
        react.createElement(Input, {
          key: "i",
          value: props.edit.id,
          disabled: !props.edit.isNew,
          onChange: field("id", props),
          placeholder: "只允许字母数字 . _ -",
          title: props.edit.isNew ? "唯一标识，创建后不可改" : "已存在的条目不能改 id（改 id 等于换一条）",
        }),
        !idOk ? react.createElement(Tag, { key: "w", tone: "warning" }, "id 非法") : null,
      ]),
      react.createElement("div", { key: "r2", style: FORM_ROW }, [
        react.createElement("div", { key: "name", style: FORM_FIELD }, [
          react.createElement("span", { key: "l", style: FORM_LABEL }, "名称"),
          react.createElement(Input, {
            key: "i",
            value: props.edit.name,
            onChange: field("name", props),
            placeholder: "显示名",
          }),
        ]),
        react.createElement("div", { key: "mode", style: FORM_FIELD }, [
          react.createElement("span", { key: "l", style: FORM_LABEL }, "模式"),
          react.createElement(MenuSelect, {
            key: "s",
            value: props.edit.mode,
            options: [
              { id: "append", label: "追加" },
              { id: "none", label: "不注入" },
            ],
            onChange: function (value) {
              props.setEdit(function (prev) { return Object.assign({}, prev, { mode: value }); });
            },
          }),
        ]),
      ]),
      react.createElement("div", { key: "r3", style: FORM_FIELD }, [
        react.createElement("span", { key: "l", style: FORM_LABEL }, "说明"),
        react.createElement(Input, {
          key: "i",
          value: props.edit.description,
          onChange: field("description", props),
          placeholder: "一句话说明，会显示在选择器里",
        }),
      ]),
      props.edit.mode === "none"
        ? react.createElement(
            "div",
            { key: "none-note", style: MUTED },
            "不注入模式不需要正文 —— 已有的正文文件在保存时会被删除。",
          )
        : react.createElement("div", { key: "body", style: FORM_FIELD }, [
            react.createElement("span", { key: "l", style: FORM_LABEL }, "正文"),
            react.createElement("textarea", {
              key: "t",
              style: FORM_TEXTAREA,
              value: props.edit.text,
              onChange: field("text", props),
              placeholder: "提示词正文（保存后写到 prompts/" + props.edit.id + ".md）",
            }),
          ]),
      react.createElement("div", { key: "foot", style: CARD_ACTIONS }, [
        react.createElement(
          "span",
          { key: "n", style: STATUS_LINE },
          props.edit.mode === "none" ? "" : "约 " + props.edit.text.length + " 字符 · 保存到 prompts/" + props.edit.id + ".md",
        ),
        react.createElement("span", { key: "sp", style: { flex: "1 1 auto" } }),
        react.createElement(
          ActionButton,
          {
            key: "s",
            type: "button",
            variant: "primary",
            disabled: props.busy || !idOk,
            onClick: function () {
              props.send(
                {
                  action: "upsert",
                  prompt: {
                    id: props.edit.id,
                    name: props.edit.name,
                    description: props.edit.description,
                    mode: props.edit.mode,
                    text: props.edit.text,
                  },
                },
                props.edit.isNew ? "已新建「" + props.edit.name + "」" : "已保存「" + props.edit.name + "」",
              );
            },
          },
          props.busy ? "保存中…" : "保存",
        ),
        react.createElement(
          ActionButton,
          {
            key: "c",
            type: "button",
            variant: "outline",
            disabled: props.busy,
            onClick: function () {
              props.setEdit(null);
            },
          },
          "取消",
        ),
      ]),
    ]);
  }

  /** 展开某张卡片（原生插件列表就是这个交互：点卡片头展开详情）。 */
  function toggleOpen(id, props) {
    props.setOpenId(function (prev) {
      return prev === id ? null : id;
    });
  }

  function pillFor(mode) {
    if (mode === "append") return react.createElement(Tag, { tone: "info" }, "追加");
    return react.createElement(Tag, { tone: "outline" }, "不注入");
  }

  /**
   * 一张个人提示词卡片。
   *
   * ⚠️ 头部结构**与系统提示词卡片（renderSectionCard）保持一致** ——
   *    两块内容在同一个页面里上下挨着，头部长得不一样会显得是两套东西：
   *      一行：名字（+ 原始 id 小字） → 徽章 → 字数 → 箭头
   *      两行：id / 描述（有才显示）
   *    原来这里是「标题 + 徽章 + 箭头」挤在 CARD_MAIN_ROW 里、下面单独一行
   *    id、再一行描述 —— 高度和信息排布都跟系统那边对不上。
   *
   * ⚠️ 两个坑沿用 renderSectionCard 的结论（那边踩过，这边照抄）：
   *    1. 内边距要用 `CARD_HEAD`（12px 14px）—— `CARD_MAIN_ROW` 只是布局行、
   *       没有 padding，只用它内容会贴着边框；
   *    2. `CARD_HEAD` 是 `flexDirection: "column"`，`CARD_MAIN_ROW` 没设
   *       flexDirection，Object.assign 之后 column 会赢 —— 要一行就得显式
   *       改回 row。否则名字/徽章/箭头竖成三行居中（真机上就是这么错的）。
   */
  /**
   * 一个大类别卡片，里面装这个类别的个人提示词卡片。
   *
   * 用户要的：**个人提示词的卡片跟系统提示词的卡片长得一样，
   * 外面再套一层大类别卡片。**
   *
   * 为什么要套这一层（而不只是给分组标题加个框）：
   *   原来分类是「一段灰字标题 + 一个网格」，网格里的卡片各自独立，
   *   分类归属只靠标题的位置暗示。套上类别卡片之后边界是画出来的，
   *   而且可以折叠 —— 库大了以后能整类收起来。
   *
   * 折叠状态复用 props.openId（存 `"cat:<id>"`）：
   *   个人提示词的 id 不可能以 `cat:` 开头（id 是文件名派生、不许有冒号），
   *   所以两边塞进同一个格不会撞。
   *
   * ⚠️ 卡片头**照抄系统提示词卡片那套**（CARD_HEAD + CARD_MAIN_ROW +
   *    显式 flexDirection: "row"），理由见 renderRow 上面那段。
   */
  function renderGroupCard(g, isCustom, props) {
    var openKey = "cat:" + g.id;
    // ⚠️ 默认**展开**。
    //
    //    全折叠的话，打开设置页只能看见一排分类名，库里有什么一条都看不到
    //    —— 而「库里有几条提示词」正是进这个页面最先要知道的事。
    //    所以折叠要做成**显式动作**：用户自己点了才折，没点过就一直是开的。
    //    （不是「默认 null = 全折」那种，那样每次进来都得手点一遍。）
    var isOpen = props.closedCats.indexOf(openKey) < 0;
    var cards = [];
    for (var i = 0; i < g.items.length; i++) cards.push(renderRow(g.items[i], props));
    return react.createElement(
      "div",
      {
        key: "grp-" + g.id,
        style: Object.assign({}, CARD, { marginBottom: "10px" }),
      },
      [
        react.createElement(
          Button,
          {
            key: "head",
            type: "button",
            variant: "ghost",
            size: "md",
            "data-pm-disclosure": "1",
            style: Object.assign({}, CARD_HEAD, CARD_MAIN_ROW, {
              flexDirection: "row",
              minHeight: "0",
              height: "auto",
              padding: "10px 14px",
            }),
            "aria-expanded": isOpen,
            onClick: function () {
              var next = props.closedCats.slice();
              var at = next.indexOf(openKey);
              if (at >= 0) next.splice(at, 1);
              else next.push(openKey);
              props.setClosedCats(next);
            },
          },
          [
            react.createElement("span", { key: "n", style: Object.assign({}, CARD_TITLE, { flex: "0 1 auto" }) }, categoryName(g.id, props)),
            isCustom
              ? react.createElement(Tag, { key: "t", tone: "quiet" }, "自定义分类")
              : null,
            react.createElement("span", { key: "sp", style: { flex: "1 1 auto" } }),
            react.createElement("span", { key: "c", style: HEADING_COUNT }, g.items.length + " 条"),
            react.createElement(
              "span",
              { key: "ch", style: isOpen ? CHEVRON_OPEN : CHEVRON },
              react.createElement("span", { style: { color: "var(--dsw-alias-label-tertiary)" } },
                react.createElement(IconChevronDownOutlineRegular, { size: 14 })),
            ),
          ],
        ),
        isOpen
          ? react.createElement(
              "div",
              { key: "body", style: CARD_DETAILS },
              react.createElement("div", { style: CARDS_GRID }, cards),
            )
          : null,
      ],
    );
  }

  function renderRow(p, props) {
    if (!p || !p.id) return null;
    var isEditing = props.edit && props.edit.id === p.id;
    var isOpen = props.openId === p.id || isEditing;
    var idx = -1;
    for (var ii = 0; ii < props.prompts.length; ii++) {
      if (props.prompts[ii] && props.prompts[ii].id === p.id) { idx = ii; break; }
    }
    var dragging = props.dragId === p.id;
    var hint = props.dropTarget;
    var dropEdge =
      hint && hint.id === p.id && props.dragId && props.dragId !== p.id ? hint.edge : null;
    return react.createElement(
      // 与原生 .card 对齐：.5px 描边 + settings-card-fill + radius-xl + overflow hidden
      "div",
      {
        // ⚠️ 新建时 id 会随输入变化。根节点 key 如果继续跟着 p.id 走，
        //    每打一个字母 React 都会卸载/重建整张卡片，输入框随之失焦
        //    （表现就是「每输入一个字母就得再点一下输入框」）。
        //    新建草稿用固定 key，已保存的条目仍按 id 区分。
        key: p.isNew ? "__pm-new-prompt__" : p.id,
        "data-pm-prompt-id": p.id,
        "data-pm-prompt-index": idx,
        draggable: false,
        onDragOver: function (ev) {
          if (typeof props.onDragOverRow === "function") props.onDragOverRow(ev, p.id);
        },
        onDragLeave: function (ev) {
          if (typeof props.onDragLeaveRow === "function") props.onDragLeaveRow(ev, p.id);
        },
        onDrop: function (ev) {
          if (typeof props.onDropRow === "function") props.onDropRow(ev, p.id);
        },
        style: Object.assign(
          {},
          isOpen ? Object.assign({}, CARD, { borderColor: "var(--dsw-alias-border-l3)" }) : CARD,
          dragging ? { opacity: 0.55, borderColor: "var(--dsw-alias-state-business-primary)" } : {},
          // 插入位置提示：在卡片上沿/下沿画一条线，松开就插到这里。
          // 用 inset box-shadow 而不是 border —— 加 border 会把卡片撑高 2px，
          // 拖动过程中整列会跟着抖。
          dropEdge === "before"
            ? { boxShadow: "inset 0 1px 0 0 #000" }
            : dropEdge === "after"
              ? { boxShadow: "inset 0 -1px 0 0 #000" }
              : {},
          // ⚠️ 圆角必须放在 **CARD 之后** —— CARD 自己带 `borderRadius: xl`，
          //    写在它前面会被覆盖（第一版就是这么错的：改了没效果）。
          { borderRadius: "var(--dsw-radius-md)" },
        ),
      },
      react.createElement(
        Button,
        {
          type: "button",
          variant: "ghost",
          size: "md",
          "data-pm-disclosure": "1",
          style: Object.assign({}, CARD_HEAD, CARD_MAIN_ROW, {
            flexDirection: "row",
            minHeight: "0",
            height: "auto",
            padding: "10px 14px",
          }),
          "aria-expanded": isOpen,
          onClick: function () {
            toggleOpen(p.id, props);
          },
        },
        [
          // 拖动排序的把手：只有它 draggable，卡片本身不拖 —— 否则点标题展开
          // 也会被当成拖拽起点，交互会打架。
          react.createElement(
            "span",
            {
              key: "grip",
              draggable: true,
              title: "拖动调整顺序（越靠上越先注入）",
              "aria-label": "拖动排序",
              "data-pm-drag-handle": p.id,
              style: { cursor: "grab", color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px", flex: "none", userSelect: "none" },
              onDragStart: function (ev) {
                try {
                  ev.dataTransfer.effectAllowed = "move";
                  ev.dataTransfer.setData("text/plain", p.id);
                  // 拖拽影像用整张卡片，比只拖一个「⋮⋮」直观。
                  var card = ev.currentTarget && ev.currentTarget.closest
                    ? ev.currentTarget.closest("[data-pm-prompt-id]")
                    : null;
                  if (card && ev.dataTransfer.setDragImage) ev.dataTransfer.setDragImage(card, 16, 16);
                } catch {
                  /* 某些环境不支持 dataTransfer，靠 dragId 也能工作 */
                }
                if (typeof props.onDragStartRow === "function") props.onDragStartRow(p.id);
              },
              onDragEnd: function () {
                if (typeof props.onDragEndRow === "function") props.onDragEndRow();
              },
            },
            "⋮⋮",
          ),
          react.createElement(
            "span",
            { key: "t", style: Object.assign({}, CARD_TITLE, { flex: "0 1 auto" }) },
            p.name || p.id,
          ),
          // 原始 id 小字跟在后面 —— 名字给人看，这个给排查用。同一行，不占高度。
          react.createElement("span", { key: "raw", style: RAW_NAME, title: p.id }, p.id),
          react.createElement("span", { key: "sp", style: { flex: "1 1 auto" } }),
          pillFor(p.mode),
          p.agentPreset
            ? react.createElement(
                Tag,
                { key: "own", tone: "outline", title: "仅用于 Agent 预设「" + p.agentPreset + "」" },
                "专用",
              )
            : null,
          react.createElement("span", { key: "c", style: HEADING_COUNT }, fmtTokens(p.tokens)),
          react.createElement(
            "span",
            { key: "ch", style: isOpen ? CHEVRON_OPEN : CHEVRON },
            react.createElement("span", { style: { color: "var(--dsw-alias-label-tertiary)" } },
              react.createElement(IconChevronDownOutlineRegular, { size: 14 })),
          ),
        ],
      ),
      // 第二行留给描述：没有就不占位（原来无论有没有都留一行空）
      p.description && !isOpen
        ? react.createElement("div", { key: "d", style: CARD_DESC_ROW }, p.description)
        : null,
      isOpen
        ? react.createElement(
            "div",
            { style: CARD_DETAILS },
            isEditing
              ? renderForm(props)
              : react.createElement("div", null, [
                  // 原生的详情区是 `dt/dd` 两列网格
                  react.createElement("dl", { key: "meta", style: DETAILS_GRID }, [
                    react.createElement("dt", { key: "l1", style: DT }, "模式"),
                    react.createElement(
                      "dd",
                      { key: "v1", style: DD },
                      MODE_LABEL[p.mode] || p.mode,
                    ),
                    react.createElement("dt", { key: "l3", style: DT }, "规模"),
                    react.createElement(
                      "dd",
                      { key: "v3", style: DD },
                      fmtTokens(p.tokens) + " · " + p.chars + " 字符",
                    ),
                    react.createElement("dt", { key: "l4", style: DT }, "正文"),
                    react.createElement(
                      "dd",
                      { key: "v4", style: DD },
                      p.source === "file"
                        ? p.file
                        : p.source === "inline"
                          ? "内联在 catalog.json 里（保存后会转成文件）"
                          : "无（不注入模式）",
                    ),
                  ]),
                  p.text
                    ? react.createElement("pre", { key: "body", style: MONO }, p.text)
                    : null,
                  react.createElement("div", { key: "act", style: CARD_ACTIONS }, [
                    react.createElement(
                      ActionButton,
                      {
                        key: "e",
                        type: "button",
                        disabled: props.busy,
                        onClick: function () {
                          props.setEdit({
                            isNew: false,
                            id: p.id,
                            name: p.name || p.id,
                            description: p.description || "",
                            mode: p.mode || "append",
                            text: p.text || "",
                            source: p.source,
                            agentPreset: p.agentPreset || null,
                          });
                        },
                      },
                      "编辑",
                    ),
                    react.createElement(
                      ActionButton,
                      {
                        key: "d",
                        type: "button",
                        variant: "outline",
                        disabled: props.busy,
                        title: "删除这条（正文文件一并删除）",
                        onClick: function () {
                          if (typeof props.requestDelete === "function") props.requestDelete(p);
                        },
                      },
                      "删除",
                    ),
                  ]),
                ]),
          )
        : null,
    );
  }

      /**
       * 「个人提示词」标题行 + 分类卡片 —— **一个**整体。
       *
       * ⚠️ 标题行和卡片必须在一起：`SECTION` 是 `gap:12px` 的列，body 里每一项
       *    之间都隔 12px。拆成两项的话标题和卡片之间会硬隔 12px、还各自和上下
       *    邻居等距，看着就像标题是独立的一条、跟卡片没关系。
       */
      function LibraryBlock(props) {
        var deleteState = react.useState(null);
        var deleteTarget = deleteState[0];
        var setDeleteTarget = deleteState[1];
        // 拖动排序：只记「正在拖哪一条」，真正的顺序写回由宿主 reorder 完成。
        var dragState = react.useState(null);
        var dragId = dragState[0];
        var setDragId = dragState[1];
        // 松开会插到哪：{ id, edge: "before"|"after" }，id 为 "__tail" 表示末尾。
        var hintState = react.useState(null);
        var dropTarget = hintState[0];
        var setDropTarget = hintState[1];

        function doReorder(nextIds) {
          if (typeof props.reorder !== "function") return;
          props.reorder(nextIds);
        }

        function movePrompt(id, delta) {
          var ids = props.prompts.map(function (p) { return p.id; });
          var at = ids.indexOf(id);
          var to = at + delta;
          if (at < 0 || to < 0 || to >= ids.length) return;
          ids.splice(at, 1);
          ids.splice(to, 0, id);
          doReorder(ids);
        }

        /** 把正在拖的那条放到目标位置（edge 决定目标前/后）。 */
        function dropAt(targetId, edge) {
          var moving = dragId;
          setDragId(null);
          setDropTarget(null);
          if (!moving) return;
          if (targetId === moving) return;
          var ids = props.prompts.map(function (p) { return p.id; });
          ids = ids.filter(function (x) { return x !== moving; });
          var at;
          if (targetId === "__tail") {
            at = ids.length;
          } else {
            at = ids.indexOf(targetId);
            if (at < 0) at = ids.length;
            else if (edge === "after") at += 1;
          }
          ids.splice(at, 0, moving);
          doReorder(ids);
        }

        var viewProps = Object.assign({}, props, {
          requestDelete: function (prompt) { setDeleteTarget(prompt); },
          dragId: dragId,
          dropTarget: dropTarget,
          onDragStartRow: function (id) {
            setDragId(id);
            setDropTarget(null);
          },
          onDragEndRow: function () {
            setDragId(null);
            setDropTarget(null);
          },
          onDragOverRow: function (ev, id) {
            ev.preventDefault();
            if (!dragId || dragId === id) {
              if (dropTarget) setDropTarget(null);
              return;
            }
            // 指针在卡片上半 → 插到它前面；下半 → 插到它后面。
            var rect = ev.currentTarget.getBoundingClientRect();
            var edge = ev.clientY - rect.top < rect.height / 2 ? "before" : "after";
            if (!dropTarget || dropTarget.id !== id || dropTarget.edge !== edge) {
              setDropTarget({ id: id, edge: edge });
            }
          },
          onDragLeaveRow: function (ev, id) {
            // 只在真的离开这张卡片时才清；移动到子元素会触发 leave，
            // 用 relatedTarget 判断一下，避免线老是闪。
            if (dropTarget && dropTarget.id === id) {
              var next = ev.relatedTarget;
              if (!next || !ev.currentTarget.contains(next)) setDropTarget(null);
            }
          },
          onDropRow: function (ev, id) {
            ev.preventDefault();
            // 落点用事件当场算，不依赖上一次 dragover 留下的 state ——
            // 快速松开时 state 可能还没渲染到这一帧。
            var rect = ev.currentTarget.getBoundingClientRect();
            var edge = ev.clientY - rect.top < rect.height / 2 ? "before" : "after";
            dropAt(id, edge);
          },
          onDragOverTail: function (ev) {
            ev.preventDefault();
            if (!dragId) return;
            if (!dropTarget || dropTarget.id !== "__tail") setDropTarget({ id: "__tail", edge: "after" });
          },
          onDropTail: function (ev) {
            ev.preventDefault();
            dropAt("__tail", "after");
          },
          movePrompt: movePrompt,
        });
        var body = [renderHeader(props)].concat(renderCards(viewProps));
        if (deleteTarget) {
          body.push(
            react.createElement(
              Modal,
              {
                key: "delete-modal",
                open: true,
                title: "删除提示词",
                closeLabel: "关闭",
                onClose: function () { setDeleteTarget(null); },
              },
              [
                react.createElement(
                  "p",
                  { key: "message", style: { margin: "0 0 14px", lineHeight: "1.6" } },
                  "确定删除「" + (deleteTarget.name || deleteTarget.id) + "」吗？正文文件也会删掉。",
                ),
                react.createElement(
                  "div",
                  { key: "actions", style: CARD_ACTIONS },
                  [
                    react.createElement(
                      ActionButton,
                      {
                        key: "delete",
                        type: "button",
                        variant: "primary",
                        onClick: function () {
                          var target = deleteTarget;
                          setDeleteTarget(null);
                          props.send({ action: "delete", id: target.id }, "已删除「" + (target.name || target.id) + "」");
                        },
                      },
                      "删除",
                    ),
                    react.createElement(
                      ActionButton,
                      {
                        key: "cancel",
                        type: "button",
                        variant: "outline",
                        onClick: function () { setDeleteTarget(null); },
                      },
                      "取消",
                    ),
                  ],
                ),
              ],
            ),
          );
        }
        return react.createElement("div", null, body);
      }

      /** 「个人提示词」标题行：名字 + 条数 + 提示条 + 新建/刷新。 */
      function renderHeader(props) {
  // 分组标题（对齐原生 .catalogHeading：h3 + 计数）
  //
  // ⚠️ 间距跟「系统提示词」那个标题行**取同一组值**（下面 22 / 10）。
  //    两个区块在同一个页面里上下挨着，标题跟卡片的距离不一样会显得
  //    一个是「标题+内容」、另一个是「一条独立的说明条」。
  var header = react.createElement(
    "div",
    { style: Object.assign({}, CARD_HEADING, { marginTop: "22px", marginBottom: "10px" }) },
    [
    react.createElement("h3", { key: "t", style: Object.assign({}, HEADING_TITLE, { margin: 0 }) }, "个人提示词"),
    react.createElement(
      "span",
      { key: "c", style: HEADING_COUNT },
      props.prompts.length + " 条 · 拖动 ⋮⋮ 调整顺序（越靠上越先注入）",
    ),
    react.createElement("span", { key: "sp", style: { flex: "1 1 auto" } }),
      props.message
      ? react.createElement(Tag, { key: "m", tone: props.err ? "danger" : "success" }, props.message)
      : null,
    react.createElement(
      ActionButton,
      {
        key: "n",
        type: "button",
        variant: "outline",
        disabled: props.busy || !!props.edit,
         onClick: function () { newPrompt(props); },
      },
      "新建",
    ),
    react.createElement(
      ActionButton,
      {
        key: "r",
        variant: "outline",
        disabled: props.busy || !!props.edit,
        title: "从磁盘重新读取提示词库",
        onClick: props.reload || props.load,
      },
      "重新读取",
    ),
    ],
  );
        // ⚠️ 这一句原来漏了（搬过来时只留了 `var header = react.createElement(...)`，
        //    没把 return 带上）—— 表现是整块标题静默消失，而且不报错。
        return header;
      }

      /** 分类卡片列（含空态、以及贴在最前的新建表单）。 */
      function renderCards(props) {
  // 个人提示词：标题行 + 分类卡片，最后作为一个块推入（见下面那段说明）
  var cards = [];
  if (props.prompts.length === 0) {
    // "新建"表单放在卡片列之外（它需要整行宽度）
    if (props.edit && props.edit.isNew) {
      cards.push(
        react.createElement(
          "div",
          { key: "new", style: Object.assign({}, CARD, { marginBottom: "10px" }) },
          react.createElement("div", { style: CARD_DETAILS }, renderForm(props)),
        ),
      );
    }
    cards.push(
      react.createElement(
        "div",
        { key: "empty", style: STATUS_LINE },
        "提示词库是空的，点「新建」加一条。",
      ),
    );
  } else {
    // "新建"表单放在卡片列最前（它需要整行宽度）
    if (props.edit && props.edit.isNew) {
      cards.push(
        react.createElement(
          "div",
          { key: "new", style: Object.assign({}, CARD, { marginBottom: "10px" }) },
          react.createElement("div", { style: CARD_DETAILS }, renderForm(props)),
        ),
      );
    }
    // 平铺列表 —— 顺序就是注入顺序（拖动排序写回 catalog 的数组顺序）。
    // 分类和 order 都去掉了：分类只是显示用的分组，去掉之后用户只需要
    // 关心「谁在前谁在后」。
    for (var pi = 0; pi < props.prompts.length; pi++) {
      cards.push(renderRow(props.prompts[pi], props));
    }
    // 列表末尾的投放区：拖到最下面（列表空白处）＝放到最后。
    var tailActive = !!(props.dropTarget && props.dropTarget.id === "__tail" && props.dragId);
    cards.push(
      react.createElement("div", {
        key: "tail-drop",
        "data-pm-drop-tail": "1",
        style: {
          height: "12px",
          margin: "0 0 2px",
          // 细黑线：用一个 1px 高的背景条，而不是把整块涂黑。
          background: tailActive ? "linear-gradient(#000,#000) center/100% 1px no-repeat" : "transparent",
          transition: "background 120ms ease",
        },
        onDragOver: function (ev) {
          if (typeof props.onDragOverTail === "function") props.onDragOverTail(ev);
        },
        onDrop: function (ev) {
          if (typeof props.onDropTail === "function") props.onDropTail(ev);
        },
      }),
    );
  }
        return cards;
      }

      /** 这一块没有 CSS module，只有内联样式；保留成接口形状，宿主会调。 */
      function installStyles() {}

      /**
       * 单条提示词卡片 —— 由「系统提示词」列表按锚点位置渲染（v0.4.3 合并）。
       * 展开/编辑/删除/拖动都由宿主传进来的 props 驱动，跟原来一模一样。
       */
      function PromptRow(props) {
        if (!props || !props.prompt) return null;
        return renderRow(props.prompt, props);
      }

      return {
        LibraryBlock: LibraryBlock,
        PromptRow: PromptRow,
        installStyles: installStyles,
      };
    }

    module.exports.create = create;
    return module.exports;
  },
});

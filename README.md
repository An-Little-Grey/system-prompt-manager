# 系统提示词管理 · system-prompt-manager

DeepSeek Harness（DSH）的**系统提示词管理器**插件：把「个人提示词 + 对系统提示词的改动」存成预设，
**按 DSH 的 Agent 预设分别管理**，可以改写、关闭、还原 DSH 的原生提示词段落，还能预览模型最终收到的完整提示词。

纯 JavaScript（ESM），**没有构建步骤、没有安装脚本、不联网**，装上一个目录即可用。

## 来源与授权

本仓库是 [XialerMoies/dsh-prompt-easymanager](https://github.com/XialerMoies/dsh-prompt-easymanager) 的衍生分支，
基于上游 **v0.3.9**（MIT）独立维护。上游作者**未参与**本仓库的维护，本仓库的问题请提到本仓库的 Issues，不要打扰上游。

> ⚠️ **版本号撞车**：上游的 0.4.0 是「支持预设 Markdown 导入导出」，本仓库的 0.4.0 是
> 「按 Agent 预设分别存提示词」—— 同一个号、内容不同。合并上游改动时请按功能对，不要按版本号对。
> 上游 0.4.0 的那个导入导出功能，已在本仓库 **v0.6.0** 里补齐（并扩展到导出 Agent 预设变体）。

`LICENSE` 保留上游的版权署名（MIT / Copyright (c) 2026 Minglink），这是 MIT 允许再分发的前提。

相对上游的主要变化：

| 变化 | 说明 |
|---|---|
| 改名与独立命名空间 | 包名 / 插件 id / 路由前缀 / 数据文件名统一改成 `system-prompt-manager`，可与上游插件并存而不互相覆盖 |
| 按 Agent 预设分别配置 | 同一条组合预设，在 standard / 对话 / cordis 等不同 Agent 预设下可以挂不同提示词、改不同段落；在该 Agent 预设下新建或编辑的提示词会成为它的**专用提示词**，原生段落改写正文也按 Agent 预设独立保存，其他预设看不到、也不会被改到；没单独配的沿用「通用」 |
| 个人提示词并入原生段落列表 | 卡片可拖到任意两条原生段落之间（记为锚点），不再有分类和 order；可展开编辑、删除 |
| 预设变成「三块勾选清单」 | 预设只记录勾选状态，改写正文独立保存 |
| 预览搬到设置页 | 显示当前 Agent 预设下模型最终收到的完整系统提示词，并标出哪些段落是本插件注入的 |
| 修 DSH 0.3 的消息发送失败 | 插入的段落补上数值 `order`，否则 `system/message` 会因 `order: undefined` 被判为非 JSON 可序列化 |
| 坏数据先备份再处理 | 读到坏数据会先备份成 `…state.json.bak-<时间>-<原因>.json`，再修活动配置 |
| 预设 Markdown 导入导出 | 把一条预设（含 Agent 预设变体、锚点、通用与按预设独立的改写正文）导出成可读的 Markdown 文件；导入前先预览冲突，不自动启用 |

## 安装

从 [Releases](https://github.com/An-Little-Grey/system-prompt-manager/releases) 下载 `system-prompt-manager-<版本>.tgz`，然后：

```bash
dsh plugin --profile <profile> add ./system-prompt-manager-<版本>.tgz
```

直接从源码装（会装在 profile 的 `node_modules` 下）：

```bash
dsh plugin --profile <profile> add github:An-Little-Grey/system-prompt-manager
```

> 本插件是纯 JS，`package.json` 里没有 `prepare` / `postinstall`，所以**不会**触发 pnpm 10 的
> `allowBuilds` 构建限制 —— 不需要授权任何安装期脚本。
> 想锁定版本可以写 `github:An-Little-Grey/system-prompt-manager#<commit>`。

装完在 `dsh.profile.bundles` 里确认有 `system-prompt-manager`（`dsh plugin add` 通常会自动加上），
然后**重启 DSH Web**（宿主代码只在启动时加载一次）。

本地改代码调试时用 `link:` 挂源码目录 —— 细节、更新与卸载、迁移与排错见 [docs/install.md](docs/install.md)。

## 用起来什么样

打开 **设置 → 系统提示词管理**：

1. 选一个 **Agent 预设**（顶部），没单独配过的会显示为「通用」的那一份。
2. **个人提示词**：新建（默认放在最前、在其他提示词前） / 展开编辑 / 拖动排序 / 删除；拖到原生段落之间即「插在这一段之后」。在非「通用」的 Agent 预设下新建或编辑，会自动只属于该预设。
3. **原生段落**：可以改写正文（按 Agent 预设独立保存）或关闭该段；勾选状态记在预设里。
4. **预览**：看模型最终收到的完整系统提示词。

### 导入 / 导出预设

「提示词组合」卡片右上角的「更多」菜单里：

- **导出当前预设（Markdown）**：把这条预设写成 `名字.md`，可直接发给别人或进版本库。
  文件里是一个 JSON 代码块（纯数据），路径写的是**人类可读的 Markdown**。
- **导入预设（Markdown）**：选文件后**先出预览**（几条提示词、几段改写、几个 Agent 预设变体、
  跟现有的哪些撞了），点「导入」才真正写入。导入**不会自动启用**该预设。

冲突一律不覆盖你的现有内容：提示词同 id 但正文不同会另存成 `id-imported`；同名预设会自动改名；
系统提示词改写正文不同时保留本地版本（按 Agent 预设独立保存的改写同样按这个规则处理）。

## 数据在哪

所有用户数据都在 `$DSH_HOME` 下，**卸载插件不会删除**：

| 路径 | 内容 |
|---|---|
| `$DSH_HOME/system-prompt-manager-state.json` | 预设、会话选择、段落改写 |
| `$DSH_HOME/system-prompt-manager-heartbeat.json` | 加载心跳，每次启动重写，可随时删 |
| `$DSH_HOME/system-prompt-manager/prompts/catalog.json` | 提示词库条目 |
| `$DSH_HOME/system-prompt-manager/prompts/<id>.md` | 每条提示词的正文 |

从上游插件（`dsh-prompt-easymanager`）迁过来时不用手工搬数据：首次启动如果新位置还没有文件，
会自动从旧位置（`$DSH_HOME/dsh-prompt-easymanager-state.json`、`$DSH_HOME/prompts/`）**复制**一份，
旧文件保持不动。心跳里的 `inheritedStateFrom` 会写明这次是从哪继承的（没继承就是 `null`）。

## 兼容性

- `engines.dsh`: `>=0.2.1-alpha.1 <0.5.0-0`
- 已实际验证：`0.1.7-rc.2`（Windows x64 真机）、`0.2.1-alpha.1`（隔离 profile 安装并启动）、`0.3.0-rc.4`（本仓库日常运行）、`0.4.0-rc.1`（本机 DSH 0.4.0-rc.1，过版本闸）
- 其余版本为 API 一致的推断，未列出的版本不声称兼容。依据与复现方法见 `package.json` 的 `dsh.compatibility`。

## 开发

```bash
npm test              # 94 项：37 项逻辑/路由 + 13 项「独立于旧插件」+ 22 项导入导出 + 4 项界面行为 + 8 项提示词作用域 + 10 项 complete 段落/新会话
npm run check:identity # 包名 / 客户端 chunk 注册 id / 路由 / 版本 四处对齐
npm run bump:rev       # 改了 client.*.js 分块后跑一次，让浏览器重新拉分块
```

目录结构：

```
index.js              宿主入口（注册路由、systemPrompt 服务、诊断工具）
client.js             客户端入口（设置页栏目注册）
client.*.js           客户端分块（编辑器 / 预览 / 选择器 / 提示词库）
cordis.patch.yml      bundle patch
scripts/lib/**        宿主侧的纯逻辑模块 + 路由处理
scripts/check-identity.mjs  身份一致性检查
scripts/lib/preset-transfer.mjs  Markdown 预设包的序列化/校验
test/*.mjs            自测（不启动 DSH，用临时目录/内存假库）
docs/install.md       安装、更新、卸载、迁移、排错
CHANGELOG.md          版本记录（每条都写「改了什么、为什么」）
```

## 安全边界

- 不连任何外部服务，网络请求只打到插件自己注册的 `/api/system-prompt-manager/*`（由 DSH 的 webServer 提供）。
- 不执行任何子进程或 shell 命令；不读写插件包目录以外的文件（除自己的数据目录）。
- 不读取、不存储、不传输任何凭据。源码里的 `token` 指 LLM 的 token 计数（估算提示词占用），与身份凭据无关。
- 详见 [docs/permissions.md](docs/permissions.md)。

## 授权

MIT，见 [LICENSE](LICENSE)。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

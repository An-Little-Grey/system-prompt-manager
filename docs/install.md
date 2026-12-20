# 安装、更新与卸载

三种安装方式，按场景选一种即可。装完都要**重启 DSH Web**（宿主代码只在启动时加载一次）。

- **成品 tgz**（推荐给普通用户）：不需要构建，不需要任何构建授权。
- **GitHub 源码**：`dsh plugin add github:...`，本插件没有 `prepare` 脚本，因此也不会触发 pnpm 的 `allowBuilds`。
- **`link:` 本地目录**：只有改代码调试时才用。

---

## 一、用 Release 里的 tgz 安装

从 [Releases](https://github.com/An-Little-Grey/system-prompt-manager/releases) 下载
`system-prompt-manager-<版本>.tgz`，然后：

```bash
dsh plugin --profile web add ./system-prompt-manager-0.5.1.tgz
```

## 二、从 GitHub 源码安装

```bash
dsh plugin --profile web add github:An-Little-Grey/system-prompt-manager
# 想锁死内容就带 commit：
# dsh plugin --profile web add github:An-Little-Grey/system-prompt-manager#<commit>
```

pnpm 10 起，git 依赖默认被拦在构建脚本之外。**本插件没有构建脚本**（纯 ESM，`main` 直接指向 `index.js`），
所以正常不会遇到 `allowBuilds`。如果确实被拦，说明 pnpm 把某个依赖的脚本也算进来了 ——
按 pnpm 打印的包键写进该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 再重试；
请只在你信任该源码时这么做。

## 三、`link:` 挂本地源码（开发用）

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": {
    "system-prompt-manager": "link:/path/to/system-prompt-manager"
  },
  "dsh": {
    "profile": {
      "bundles": ["system-prompt-manager"]
    }
  }
}
```

```bash
dsh plugin --profile web install
```

`dependencies` 里的 `link:` 是**包名 → 源码目录**的映射；`dsh.profile.bundles` 是**要加载哪几个 bundle** 的白名单，
两个都得有。`link:` 下 pnpm 只建软链，不复制、不解析版本、不覆盖，`dsh plugin update` 也不会碰它 ——
这是「本地改过的插件被 `pnpm update` 悄悄换回旧版」的根治办法。

---

## 确认装上了

1. profile 的 `package.json` 里 `dsh.profile.bundles` 有 `system-prompt-manager`
   （只有 `dependencies` 不够，bundle 不会加载）。
2. 心跳文件存在且 `ok: true`：
   ```bash
   cat ~/.dsh/system-prompt-manager-heartbeat.json
   ```
3. 设置页出现「系统提示词管理」（设置 → 系统提示词管理）。

## 更新

| 安装方式 | 更新办法 |
|---|---|
| tgz | 下载新 tgz，`dsh plugin --profile web add ./新版本.tgz`（同名包会覆盖安装） |
| GitHub 源码 | 在插件页对该插件点**更新**（Host 标记为 `update: 'git'`，从同一个仓库拉新版本）；或 `dsh plugin --profile web add` 再装一遍 |
| `link:` | 直接改源码目录，然后**重启 DSH** |

> 用 `link:` 时**别**对这个包名跑 `dsh plugin add system-prompt-manager`（会去 npm 找同名包），
> 也**别**把 `link:` 改成版本号或 `github:` 引用。

## 改代码之后

| 改了什么 | 要做什么 |
|---|---|
| `client.*.js`（分块） | `npm run bump:rev` → 刷新页面（Ctrl+Shift+R） |
| `client.js`（客户端入口） | 直接刷新页面 |
| `index.js` / `scripts/lib/**`（宿主） | **重启 DSH** |

`npm run bump:rev` 之所以必要：DSH 给 `/plugins/<包名>/<分块>` 的缓存键是**入口 `client.js` 的 rev**
（由 mtime/ctime/size 算出）。只改分块时 rev 不变，浏览器就按 immutable 缓存继续用旧分块 ——
表现是「改了代码但界面没变」。

---

## 从上游插件（dsh-prompt-easymanager）迁过来

两个插件**同时启用会重复注册**（都改 `system-prompt` 段落、都往设置页加栏目），所以先停掉上游那个：

```bash
# 1. 从 profile 的 dependencies 和 dsh.profile.bundles 里删掉 "dsh-prompt-easymanager"
# 2. 按上面的方式装 system-prompt-manager
# 3. 重启 DSH Web
```

数据不用手工搬：新插件第一次启动时，如果 `$DSH_HOME/system-prompt-manager-state.json`
和 `$DSH_HOME/system-prompt-manager/prompts/` 还不存在，会自动从旧位置**复制**一份。
**旧文件一律保留**，随时能退回去。心跳里的 `inheritedStateFrom` 写明这次从哪继承的（没继承就是 `null`）。

## 卸载

```bash
dsh plugin --profile web remove system-prompt-manager
```

⚠️ **用户数据不会被删**：

```
$DSH_HOME/system-prompt-manager-state.json            预设、会话选择、段落改写
$DSH_HOME/system-prompt-manager-heartbeat.json        加载心跳（随时可删）
$DSH_HOME/system-prompt-manager/prompts/catalog.json  提示词库条目
$DSH_HOME/system-prompt-manager/prompts/<id>.md       每条提示词的正文
```

想清干净就手工删掉它们；想备份就整个拷走。

---

## 装不上 / 页面不出来时

### 设置页不出现「系统提示词管理」

按顺序查：

1. `dsh.profile.bundles` 里有没有 `system-prompt-manager`。
2. 心跳文件在不在、`ok` 是不是 `true`：`cat ~/.dsh/system-prompt-manager-heartbeat.json`
3. 改的是客户端还是宿主 —— 客户端改动要**刷新页面**，宿主改动要**重启 DSH**。
4. 分块改动没跑 `npm run bump:rev` → 浏览器还在用旧分块（控制台会报 404 或
   `loaded without registering`）。

### 报 `allowBuilds` / 构建脚本被拦

本插件没有构建脚本。若被拦，检查是不是同时装了别的带 `postinstall` 的包。

### 没有 pnpm

```bash
corepack enable pnpm
```

### 身份检查

改了包名 / 路由 / 客户端分块之后，跑一次：

```bash
npm run check:identity
```

它会核对：包名 == `dsh.id` == 各分块 `load({id})` 的 id == `exports.name` == `cordis.patch.yml` 的 id；
`version` / `dsh.version` / `PLUGIN_VERSION` 三处版本一致；宿主路由与客户端调用的路由完全匹配。
**漏改一个分块的注册 id 不会报错，只会让设置页整片空白**，所以这条检查别省。

---

## 版本历史

见 [CHANGELOG.md](../CHANGELOG.md)。当前版本在 `package.json` 的 `version` / `dsh.version` 两处（要保持一致）。

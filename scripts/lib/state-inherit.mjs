/**
 * 从**旧插件**的数据文件继承一份配置。
 *
 * ═══ 为什么要这一步 ═══
 *
 * 本插件 2026-12-10 从 `dsh-prompt-easymanager` 复制出来独立维护，包名、路由、
 * 数据文件名全换了。用户攒的预设不能因为改个名字就没了，所以第一次启动时
 * 把旧文件**复制**到新名字下。
 *
 * ═══ 三条错了就丢数据的边界 ═══
 *
 *   ① **只在新位置还没有文件时复制。** 新文件一旦存在就再也不看旧位置 ——
 *      否则用户在新插件里删掉的预设会被旧文件「复活」，而且每次启动都复活。
 *   ② **复制，不是移动。** 旧文件原样留着，用户随时能退回旧插件。
 *   ③ **失败不能挡启动。** 读不到就当没有旧数据，界面照常起来（空配置而已）。
 *
 * ⚠️ 抽成独立模块而不是内联在 `index.js` 里，就是为了能**直接单元测试**：
 *    `index.js` 是插件入口，加载它会读环境变量、跑迁移、注册东西，
 *    一个进程里只能测一种环境（Node 的 ESM 缓存不认查询串）。
 */
import { copyFileSync, existsSync } from "node:fs";

/**
 * 新状态文件不存在时，把最早找到的那份旧状态复制过来。
 *
 * @param {object} options
 * @param {string} options.targetFile - 当前状态文件的绝对路径（复制到这儿）
 * @param {string[]} options.legacyFiles - 旧状态文件候选，**按新→旧排**
 * @param {(msg: string) => void} [options.log] - 成功时的说明（默认 `console.info`）
 * @returns {{from: string|null}} `from` 是来源路径；没继承就是 `null`
 */
export function inheritStateFile({ targetFile, legacyFiles, log }) {
  const info = log ?? ((m) => console.info(m));
  try {
    // ① 新位置已经有货 → 一律不动。
    if (existsSync(targetFile)) return { from: null };

    for (const src of Array.isArray(legacyFiles) ? legacyFiles : []) {
      if (typeof src !== "string" || src === "") continue;
      if (!existsSync(src)) continue;
      copyFileSync(src, targetFile);
      try {
        info(
          "[system-prompt-manager] 已从 " +
            src +
            " 复制一份配置到 " +
            targetFile +
            "。旧文件保留不动。",
        );
      } catch {
        /* 没有 console 就算了 */
      }
      return { from: src };
    }
  } catch {
    // ③ 失败不挡启动。
  }
  return { from: null };
}

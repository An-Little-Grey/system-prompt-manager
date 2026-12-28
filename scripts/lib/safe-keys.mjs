// 外部 JSON 里的对象键安全工具。
//
// 导入的 Markdown 预设包、用户手工编辑的 catalog/state 都是**外部数据**：
// 键名可能是 "__proto__" / "constructor" / "prototype"。直接用 `obj[key] = value`
// 写这些键会改掉原型而不是新增条目（数据静默丢失），所以统一过一遍这里的检查。

const BLOCKED = new Set(["__proto__", "constructor", "prototype"]);

/** 这个键能不能安全地写进普通对象。 */
export function isSafeKey(key) {
  return typeof key === "string" && key.length > 0 && !BLOCKED.has(key);
}

/** 安全地定义一条自有属性（绕开 __proto__ setter）；返回是否写入。 */
export function setOwnKey(obj, key, value) {
  if (!obj || typeof obj !== "object" || !isSafeKey(key)) return false;
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return true;
}

/** 遍历一个记录对象的自有可枚举键，跳过危险键。 */
export function safeEntries(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw).filter(([key]) => isSafeKey(key));
}

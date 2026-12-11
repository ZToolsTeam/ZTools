/**
 * 目录本地快照瘦身。
 *
 * 背景：宿主 `config_set` 对单个字符串值上限为 512 * 1024 个字符（见 electron-client method-params），
 * 官方目录 JSON 已接近/超过该上限（readme、screenshots 等展示型大字段占比最高），
 * 一旦超限写入会被 `value is invalid` 拒绝，离线快照永远写不进去，弱网/离线冷启动就退化为 9 款内置插件。
 *
 * 快照只用于离线兜底展示与列表，不需要完整 readme / 截图清单；按优先级逐级剔除大字段，
 * 仍超限则返回 null（调用方放弃本次持久化，不影响内存目录与在线使用）。
 */

/** 宿主 config_set 字符串上限（字符数）。预留约 4% 安全余量。 */
export const CATALOG_SNAPSHOT_MAX_CHARS = 500 * 1024

/** 按“对离线展示价值从低到高”的剔除顺序，逐级加码。 */
const SLIM_TIERS = [
  ['readme', 'screenshots', 'twoManReview'],
  ['features']
]

function stripFields(list, fields) {
  const drop = new Set(fields)
  return list.map((item) => {
    if (!item || typeof item !== 'object') return item
    const copy = {}
    for (const [key, value] of Object.entries(item)) {
      if (!drop.has(key)) copy[key] = value
    }
    return copy
  })
}

/**
 * 生成可安全写入宿主配置的目录快照 JSON 字符串。
 * @param {Array<object>} list - 合并后的完整目录
 * @param {number} [maxChars] - 允许的最大字符数
 * @returns {string|null} 序列化结果；无法压到上限内时返回 null
 */
export function buildCatalogSnapshotJson(list, maxChars = CATALOG_SNAPSHOT_MAX_CHARS) {
  if (!Array.isArray(list) || list.length === 0) return null

  let json = JSON.stringify(list)
  if (json.length <= maxChars) return json

  let slim = list
  for (const fields of SLIM_TIERS) {
    slim = stripFields(slim, fields)
    json = JSON.stringify(slim)
    if (json.length <= maxChars) return json
  }
  return null
}

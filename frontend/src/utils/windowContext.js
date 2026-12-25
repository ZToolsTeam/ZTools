/**
 * 判断当前页面跑在哪种窗口里：悬浮条、独立弹出插件窗，还是工作台主窗口。
 *
 * 宿主加载的真实地址：
 * - 悬浮条：ztools://web/index.html?mode=launcher#/launcher，同时设置 window.__ztoolsWindowMode = 'launcher'
 * - 独立弹出窗：ztools://web/index.html#/popout/<pluginId>?...，没有单独的窗口标记，只能看地址
 *
 * 工作台地址里带着用户输入的搜索词（例如 #/list?q=launcher），所以只认完整的路径段和参数值；
 * 按「地址里包含某个词」判断，搜一下 launcher 就会把主窗口当成悬浮条。
 */

const LAUNCHER_HASH_RE = /^#\/launcher(?:[/?]|$)/
const POPOUT_HASH_PREFIX = '#/popout/'

function readAddress() {
  return {
    params: new URLSearchParams(window.location?.search || ''),
    hash: window.location?.hash || ''
  }
}

/** 当前窗口是不是悬浮条 */
export function isLauncherWindowContext() {
  if (typeof window === 'undefined') return false
  if (window.__ztoolsWindowMode === 'launcher') return true
  const { params, hash } = readAddress()
  return params.get('mode') === 'launcher' || LAUNCHER_HASH_RE.test(hash)
}

/** 当前窗口是不是独立弹出插件窗 */
export function isPopoutWindowContext() {
  if (typeof window === 'undefined') return false
  if (window.__ztoolsWindowMode === 'popout') return true
  const { params, hash } = readAddress()
  return params.get('popout') === '1' || hash.startsWith(POPOUT_HASH_PREFIX)
}

// 页面加载时就确定，之后在窗口里换页面不影响
const openedAsPopout = isPopoutWindowContext()

/**
 * 当前窗口是不是宿主单独开的插件窗。
 * 主窗口开不出新窗口时会在自己身上显示 #/popout 页面，地址相同但不算
 */
export function isStandalonePopoutWindow() {
  return openedAsPopout
}

/** 当前窗口是不是不承载工作台主路由的辅助窗口（悬浮条或独立弹出插件窗） */
export function isAuxiliaryWindowContext() {
  return isLauncherWindowContext() || isPopoutWindowContext()
}

/**
 * 开源版能力入口（@edition 在开源仓库指向这里，见 vite.config.js / vitest.config.js）
 *
 * 公共代码只通过 @edition 使用与版本相关的能力。开源版默认离线：
 * 不连接任何官方后台，没有账号、端内反馈、插件留言评分、安装上报、云同步与在线统计；
 * 插件市场、安装与更新只读取 CDN 静态插件目录（见 src/api/pluginCatalog.js）。
 * 官方发行版在同一套接口上提供这些在线能力。
 */
import { computed } from 'vue'
import { t } from '@/i18n'

export { useUserStore } from './userStore.js'

/** 版本标识 */
export const EDITION = 'oss'

/** 版本扩展词条（开源版为空，避免任何商业文案进入开源包） */
export const localeMessages = Object.freeze({})

/** 是否连接官方在线服务 */
export const isOnline = false

/** 原生插件附加目录地址（开源版不拉取商业原生插件目录） */
export const nativeCatalogUrl = ''

/** 顶层附加路由（与主布局平级） */
export const rootRoutes = Object.freeze([])

/** 主布局内的附加子路由 */
export const layoutRoutes = Object.freeze([])

/** 空闲时预加载的附加页面 */
export const preloadRouteLoaders = Object.freeze([])

/** 侧栏底部附加组件 */
export const headerExtraComponents = Object.freeze([])

/** 顶栏右侧附加组件 */
export const topBarExtraComponents = Object.freeze([])

/** 主布局挂载一次的全局附加组件 */
export const layoutExtraComponents = Object.freeze([])

/** 侧栏「反馈建议」入口：开源版在浏览器打开 GitHub Issues（routeName 与 externalUrl 二选一） */
export const feedbackEntry = Object.freeze({
  visible: true,
  get title() {
    return t('nav.feedback')
  },
  titleKey: 'nav.feedback',
  routeName: '',
  externalUrl: 'https://github.com/ZToolsTeam/ZTools/issues'
})

/** 侧栏反馈入口的未读提示：开源版没有端内反馈，始终没有未读 */
export function useFeedbackIndicator() {
  return { hasUnread: computed(() => false) }
}

/**
 * 插件详情页附加区块：开源版没有（详情页只有头部与「插件详情」卡片）
 * 每项为 { key, placement: 'detail' | 'card', component, props(ctx) }：
 * 'detail' 放进「插件详情」卡片底部，'card' 作为详情卡下方的独立卡片
 */
export const pluginDetailSections = Object.freeze([])

/** 账户相关：开源版没有账号，安装插件不需要登录 */
export const auth = Object.freeze({
  isAuthenticated: async () => false,
  /** 安装插件前的登录检查：返回 false 表示已提示登录、不要继续安装。开源版总是放行 */
  ensureCanInstall: async (_options = {}) => true
})

/**
 * 操作失败且错误表示「需要登录」时由版本处理：返回 true 表示已处理，调用方不再提示。
 * 开源版没有账号，总是返回 false，调用方按普通错误处理。
 * @param {unknown} _error 捕获到的错误
 * @param {{ action?: 'install', level?: 'warning' | 'error' }} [_options] 出错的操作与提示级别
 * @returns {boolean}
 */
export function onAuthRequired(_error, _options) {
  return false
}

/** 使用统计：开源版不上报任何数据 */
export function track() {}

/** 使用统计附带的界面层版本号：开源版不上报，忽略 */
export function setTrackingWebVersion() {}

/**
 * 应用启动钩子：开源版什么都不做（不读取 ctx，也不上报已安装插件）
 * @param {{ getInstalledPluginIds?: () => Promise<string[]|null> }} [_ctx]
 */
export function onAppStart(_ctx) {}

/**
 * 插件安装状态变化通知：开源版不上报，全部为空操作
 * - onInstalled(pluginId)：插件市场插件安装成功
 * - onUninstalled(pluginId)：插件卸载成功
 */
export const pluginLifecycle = Object.freeze({
  enabled: false,
  onInstalled: () => {},
  onUninstalled: () => {}
})

/**
 * 插件评分：开源版没有评分，汇总始终为空、不发请求，界面不显示任何评分
 * - summaries：{ [pluginId]: { average: number|null, count } }
 * - loadAll() / load(pluginId)：拉取汇总
 */
export const pluginRatings = Object.freeze({
  enabled: false,
  summaries: Object.freeze({}),
  loadAll: async () => {},
  load: async () => {}
})

/**
 * 插件统计汇总：开源版不连官方后台，汇总始终为空、不发请求
 * - summaries：{ [pluginId]: { downloads, users } }
 * - loadAll()：空操作返回 null
 */
export const pluginStats = Object.freeze({
  enabled: false,
  summaries: Object.freeze({}),
  loadAll: async () => null
})

/**
 * 云同步：开源版不提供，全部为空操作，公共代码可直接调用
 * - pullFavorites(pluginsStore)：拉取云端收藏覆盖本地
 * - pullHomeLayout(ctx)：「我的」页面拉取云端固定与排序
 * - push(fields)：推送部分字段
 */
export const cloudSync = Object.freeze({
  enabled: false,
  pullFavorites: async () => {},
  pullHomeLayout: async () => {},
  push: async () => {}
})

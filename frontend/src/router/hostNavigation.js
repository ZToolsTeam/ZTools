import { findInV2StaticCatalog } from '../api/pluginCatalog'
import { isPluginSupportedOnCurrentPlatform } from '../utils/platform'
import { isPluginVisible } from '../utils/pluginVisibility'
import { routeUtils } from './routes'

export function createHostNavigation(router) {
  let latestRequest = 0
  return async (message) => {
    const request = ++latestRequest
    const { route, marketPluginId } = message || {}
    if (typeof marketPluginId === 'string' && marketPluginId) {
      // 启动参数只保证 ID 格式合法。沿用详情页的目录缓存，按市场中的原始大小写跳转。
      await router.isReady()
      const origin = router.currentRoute.value
      const plugin = await findInV2StaticCatalog(marketPluginId)
      if (request !== latestRequest || router.currentRoute.value !== origin) return
      if (!plugin || plugin.revoked || plugin.draft || !isPluginVisible(plugin) ||
          !isPluginSupportedOnCurrentPlatform(plugin)) return
      return router.push(routeUtils.toPluginDetails(plugin.id))
    }

    // 悬浮条和托盘只允许打开站内已注册的路由。
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//')) return
    if (router.resolve(route).matched.length === 0) return
    return router.push(route)
  }
}

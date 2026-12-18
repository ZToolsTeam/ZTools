import { resolveSdkText } from '../core/environment.js'

/**
 * Update API - 软件更新
 * 提供应用和插件更新功能
 */
class UpdateAPI {
  constructor(transport) {
    this.transport = transport
    this.updateRevision = 0
  }

  /**
   * 检查更新
   * @param {string} source - 检查来源：startup | manual
   * @returns {Promise<object>}
   */
  async check(source = 'manual') {
    const normalizedSource = source === 'startup' ? 'startup' : 'manual'
    const r = await this.transport.call('update_check', { source: normalizedSource })
    // 严格协议：只接受扁平结构 { success, app, web }
    if (!r || typeof r !== 'object' || !('success' in r)) {
      throw new Error(
        resolveSdkText(
          '更新检查响应无效：缺少 success 字段',
          'Invalid update_check response: missing success'
        )
      )
    }
    return {
      success: r.success === true,
      app: r.app ?? null,
      web: r.web ?? null,
      ...(r.webAction ? { webAction: r.webAction } : {})
    }
  }

  /**
   * 查询前端渲染层热更新状态（当前版本、是否内置、待生效版本、隔离拉黑列表）
   * @returns {Promise<object>}
   */
  async getWebStatus() {
    return (await this.transport.call('update_web_status', {})) || { success: false }
  }

  /**
   * 渲染层挂载完成健康握手，清除主进程 booting 守卫标记
   * @returns {Promise<object>}
   */
  async confirmWebHealth() {
    return (await this.transport.call('update_web_confirm_health', {})) || { success: false }
  }

  /**
   * 立即激活已准备就绪的待生效热更新槽位并重载主窗口
   * @returns {Promise<object>}
   */
  async applyPendingWebUpdate() {
    return (await this.transport.call('update_web_apply_pending', {})) || { success: false }
  }

  /**
   * 重置前端界面资源为安装包内置兜底版本并重载主窗口
   * @returns {Promise<object>}
   */
  async resetWebToBundled() {
    return (await this.transport.call('update_web_reset_bundled', {})) || { success: false }
  }

  /**
   * 下载并安装应用更新。
   * 下载完成后再把已校验的包交给外部安装器，避免把“下载成功”误报为“已安装”。
   * @param {object} info - 更新信息 { version, downloadUrl, checksum }
   * @returns {Promise<object>}
   */
  async downloadAndInstall(info) {
    const revision = ++this.updateRevision
    const packageInfo = {
      type: 'app',
      version: info.version,
      downloadUrl: info.downloadUrl,
      checksum: info.checksum,
      fileSize: info.fileSize || 0
    }
    const downloaded = await this.transport.call('update_download_start', packageInfo, { timeout: Infinity })
    if (revision !== this.updateRevision) {
      throw Object.assign(new Error(resolveSdkText('更新已取消', 'Update cancelled')), { code: 'CANCELLED' })
    }
    if (!downloaded || downloaded.success !== true) return downloaded || { success: false }
    const installed = await this.transport.call('update_install_start', packageInfo, { timeout: Infinity })
    return installed || { success: false }
  }

  /**
   * 取消尚未交给安装器的更新下载。
   * @returns {Promise<object>}
   */
  async cancel() {
    this.updateRevision += 1
    return (await this.transport.call('update_cancel', {})) || { success: false }
  }

  /**
   * 下载应用更新
   * @param {object} info - 更新信息
   * @returns {Promise<boolean>}
   */
  async downloadApp(info) {
    const r = await this.transport.call('update_download_start', {
      type: 'app',
      ...info
    }, { timeout: Infinity })
    return r && r.success === true
  }

  /**
   * 下载插件更新
   * @param {string} id - 插件ID
   * @param {object} info - 更新信息（来自 batchCheckPlugins / checkPluginUpdate）
   * @returns {Promise<boolean>}
   */
  async downloadPlugin(id, info) {
    // 后端返回 download_url，Delphi 端读取 url，需要做字段映射
    const url = info.download_url || info.downloadUrl || info.url || ''
    const minAppVersion = typeof info?.minAppVersion === 'string' ? info.minAppVersion.trim() : ''
    const r = await this.transport.call('plugin_update', {
      pluginId: id,
      url,
      version: info.version || '',
      checksum: info.checksum || '',
      fileSize: info.fileSize || info.file_size || 0,
      ...(minAppVersion ? { minAppVersion } : {})
    })
    return r && r.success === true
  }
}

export default UpdateAPI

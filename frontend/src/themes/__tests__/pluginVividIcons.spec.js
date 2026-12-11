import fs from 'node:fs'
import path from 'node:path'
import { ref } from 'vue'
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import {
  COMMAND_GLYPHS,
  GLYPHS,
  OFFICIAL_PLUGIN_GLYPHS,
  isGlyph,
  resolvePluginGlyph
} from '@/utils/brandIcons'
import {
  PLUGIN_VIVID_IDENTITY,
  VIVID_ICON_TONES,
  hashVividTone,
  isVividTone,
  resolvePluginVividIdentity
} from '@/themes/pluginVividIcons'
import { usePluginIcon } from '@/composables/usePluginIcon'
import RcSquircle from '@/components/base/RcSquircle.vue'
import BrandGlyph from '@/components/base/BrandGlyph.vue'

const REPO_ROOT = path.resolve(__dirname, '../../../..')

/** 实时读取指定目录下全部插件清单 ID */
function collectManifestPluginIds(relativeDir) {
  const dirPath = path.join(REPO_ROOT, relativeDir)
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  const ids = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifestPath = path.join(dirPath, entry.name, 'plugin.json')
    if (!fs.existsSync(manifestPath)) continue
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const id = String(manifest.id || entry.name).trim().toLowerCase()
    if (id) ids.push(id)
  }
  return ids.sort()
}

describe('高对比度 1:1 鲜亮图标注册表全量覆盖与一致性', () => {
  const declarativeIds = collectManifestPluginIds('plugins')
  const dllIds = collectManifestPluginIds('DLLPlugins')
  const commandIds = Object.keys(COMMAND_GLYPHS)
  const officialAliasIds = Object.keys(OFFICIAL_PLUGIN_GLYPHS)

  it('100% 覆盖磁盘全部 plugins/*、DLLPlugins/*、内置命令与官方历史别名', () => {
    expect(declarativeIds.length).toBeGreaterThanOrEqual(108)
    expect(dllIds.length).toBeGreaterThanOrEqual(34)
    expect(commandIds.length).toBe(5)

    const allRequired = [...new Set([...declarativeIds, ...dllIds, ...commandIds, ...officialAliasIds])]
    const missingVivid = allRequired.filter((id) => !Object.hasOwn(PLUGIN_VIVID_IDENTITY, id))
    expect(missingVivid).toEqual([])

    // 纯色方案也同样能 100% 识别所有官方与 DLL 插件
    const allDiskPlugins = [...new Set([...declarativeIds, ...dllIds])]
    const missingSolid = allDiskPlugins.filter((id) => !resolvePluginGlyph(id))
    expect(missingSolid).toEqual([])
  })

  it('每条注册项引用的 glyph 均存在于 GLYPHS，tone 均合法存在于 18 档色板', () => {
    expect(VIVID_ICON_TONES).toHaveLength(18)

    for (const [pluginId, identity] of Object.entries(PLUGIN_VIVID_IDENTITY)) {
      expect(isGlyph(identity.glyph), `${pluginId} glyph=${identity.glyph}`).toBe(true)
      expect(Object.hasOwn(GLYPHS, identity.glyph), `${pluginId} glyph=${identity.glyph}`).toBe(true)
      expect(isVividTone(identity.tone), `${pluginId} tone=${identity.tone}`).toBe(true)
    }
  })

  it('18 档鲜亮色板在注册表中均衡覆盖（至少 16 档不同色调）', () => {
    const usedTones = new Set(Object.values(PLUGIN_VIVID_IDENTITY).map((entry) => entry.tone))
    expect(usedTones.size).toBeGreaterThanOrEqual(16)
  })
})

describe('hashVividTone 与 resolvePluginVividIdentity 确定性及对抗输入', () => {
  it('hashVividTone 确定性稳定且始终返回合法 18 档鲜亮色板', () => {
    const first = hashVividTone('community-weather-widget')
    const second = hashVividTone('  COMMUNITY-WEATHER-WIDGET  ')
    expect(first).toBe(second)
    expect(isVividTone(first)).toBe(true)

    for (const seed of ['', '   ', null, undefined, 0, 123, {}, '__proto__', 'constructor']) {
      expect(isVividTone(hashVividTone(seed))).toBe(true)
    }
  })

  it('resolvePluginVividIdentity 区分专属注册、回退图形与空值，防御原型链键名', () => {
    const docker = resolvePluginVividIdentity('  DOCKER-MANAGER ')
    expect(docker).toEqual({
      glyph: 'docker',
      tone: 'azure',
      isDedicated: true
    })

    const fallback = resolvePluginVividIdentity('community-unknown', 'folder')
    expect(fallback).toEqual({
      glyph: 'folder',
      tone: hashVividTone('community-unknown'),
      isDedicated: false
    })

    expect(resolvePluginVividIdentity('community-unknown', '')).toBeNull()
    expect(resolvePluginVividIdentity('__proto__', '__proto__')).toBeNull()
    expect(resolvePluginVividIdentity('constructor', 'toString')).toBeNull()
  })

  it('usePluginIcon 返回规范化 pluginId 供组件直接透传', () => {
    const pluginRef = ref({ pluginId: '  docker-manager ', name: 'Docker' })
    const { pluginId, pluginGlyph } = usePluginIcon(pluginRef)
    expect(pluginId.value).toBe('docker-manager')
    expect(pluginGlyph.value).toBe('package')

    const fallbackId = usePluginIcon(() => ({ id: 'json-format' }))
    expect(fallbackId.pluginId.value).toBe('json-format')
  })
})

describe('RcSquircle 纯色与高对比度双方案图标渲染隔离', () => {
  it('纯色方案（solid）保持原大地色 --rc-h-* 与原 glyph，零回归', () => {
    const wrapper = mount(RcSquircle, {
      props: {
        pluginId: 'docker-manager',
        glyph: 'package',
        size: 38
      },
      global: {
        provide: {
          themeScheme: 'solid'
        }
      }
    })

    expect(wrapper.findComponent(BrandGlyph).props('kind')).toBe('package')
    const style = wrapper.attributes('style')
    expect(style).toContain('var(--rc-h-ochre-bg)')
    expect(style).toContain('var(--rc-h-ochre-fg)')
    expect(style).not.toContain('--rc-v-')
  })

  it('高对比度方案（high-contrast）切换为专属 glyph + --rc-v-* 鲜亮渐变徽章', () => {
    const wrapper = mount(RcSquircle, {
      props: {
        pluginId: 'docker-manager',
        glyph: 'package',
        size: 38
      },
      global: {
        provide: {
          themeScheme: 'high-contrast'
        }
      }
    })

    expect(wrapper.findComponent(BrandGlyph).props('kind')).toBe('docker')
    const style = wrapper.attributes('style')
    expect(style).toContain('var(--rc-v-azure-bg)')
    expect(style).toContain('var(--rc-v-azure-fg)')
    expect(style).toContain('var(--rc-v-azure-border)')
    expect(style).toContain('var(--rc-v-azure-shadow)')
    expect(wrapper.classes()).not.toContain('is-vivid-image')
  })

  it('高对比度方案下显式传入合法 vividTone 时优先生效，非法值安全回退', () => {
    const overrideWrapper = mount(RcSquircle, {
      props: {
        pluginId: 'docker-manager',
        glyph: 'package',
        vividTone: 'crimson'
      },
      global: {
        provide: { themeScheme: 'high-contrast' }
      }
    })
    expect(overrideWrapper.attributes('style')).toContain('var(--rc-v-crimson-bg)')

    const invalidWrapper = mount(RcSquircle, {
      props: {
        pluginId: 'docker-manager',
        glyph: 'package',
        vividTone: 'not-a-tone'
      },
      global: {
        provide: { themeScheme: 'high-contrast' }
      }
    })
    expect(invalidWrapper.attributes('style')).toContain('var(--rc-v-azure-bg)')
  })

  it('高对比度方案下第三方带图插件保留原图与高对比承托，断图后回退鲜亮哈希徽章', async () => {
    const wrapper = mount(RcSquircle, {
      props: {
        pluginId: 'third-party-custom-app',
        src: 'https://example.com/icon.png',
        fallbackGlyph: 'note',
        size: 36
      },
      global: {
        provide: { themeScheme: 'high-contrast' }
      }
    })

    expect(wrapper.find('img').exists()).toBe(true)
    expect(wrapper.classes()).toContain('is-vivid-image')
    expect(wrapper.attributes('style')).not.toContain('--rc-v-')

    await wrapper.find('img').trigger('error')
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.classes()).not.toContain('is-vivid-image')
    expect(wrapper.findComponent(BrandGlyph).props('kind')).toBe('note')

    const expectedTone = hashVividTone('third-party-custom-app')
    expect(wrapper.attributes('style')).toContain(`var(--rc-v-${expectedTone}-bg)`)
  })
})

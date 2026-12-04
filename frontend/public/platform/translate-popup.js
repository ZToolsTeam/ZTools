(() => {
  'use strict'

  const api = window.__ztoolsTranslatePopup
  const titleEl = document.getElementById('title')
  const engineEl = document.getElementById('engine')
  const sourceEl = document.getElementById('source')
  const resultEl = document.getElementById('result')
  const copyBtn = document.getElementById('copyBtn')
  const openFullBtn = document.getElementById('openFull')

  if (!api) return

  let currentOriginal = ''
  let currentTranslated = ''

  const formatEngine = engine => {
    if (engine === 'ai') return 'AI 翻译'
    if (engine === 'web') return '在线翻译'
    if (engine === 'offline') return '离线词库'
    return engine || '翻译'
  }

  api.onUpdate(payload => {
    if (!payload) return
    currentOriginal = typeof payload.originalText === 'string' ? payload.originalText : ''
    currentTranslated = typeof payload.translatedText === 'string' ? payload.translatedText : ''

    sourceEl.textContent = currentOriginal
    if (payload.status === 'loading') {
      engineEl.textContent = '翻译中'
      resultEl.className = 'result'
      resultEl.textContent = currentOriginal ? '正在翻译选中内容…' : '正在抓取选中文本…'
      copyBtn.disabled = true
      return
    }

    if (payload.status === 'error') {
      engineEl.textContent = '未完成'
      resultEl.className = 'error'
      resultEl.textContent = payload.error || '翻译失败'
      copyBtn.disabled = true
      return
    }

    const pair = payload.sourceLanguage && payload.targetLanguage
      ? `${payload.sourceLanguage} → ${payload.targetLanguage}`
      : '划词翻译'
    titleEl.textContent = pair
    engineEl.textContent = formatEngine(payload.engine)
    resultEl.className = 'result'
    resultEl.textContent = currentTranslated
    copyBtn.disabled = !currentTranslated
  })

  copyBtn.addEventListener('click', () => {
    if (currentTranslated) api.copy(currentTranslated)
  })

  openFullBtn.addEventListener('click', () => {
    api.openFull(currentOriginal)
  })

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      api.close()
    } else if (event.key === 'Enter' && !event.isComposing && currentTranslated) {
      event.preventDefault()
      api.copy(currentTranslated)
    }
  })

  api.ready()
})()

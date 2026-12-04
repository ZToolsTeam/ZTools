(() => {
  'use strict'
  const pill = document.getElementById('pill')
  const api = window.__ztoolsHudOverlay
  if (!pill || !api || typeof api.onMessage !== 'function') return
  api.onMessage(payload => {
    if (payload && typeof payload.message === 'string') {
      pill.textContent = payload.message
    }
  })
})()

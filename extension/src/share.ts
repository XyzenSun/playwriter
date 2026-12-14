import {
  isRegistrationKey,
  parseRelayHost,
  RELAY_HOST_KEY,
  RELAY_KEY_STORAGE,
  SHARE_PORT,
  shareLabels,
  type ShareReply,
  type ShareRequest,
} from './share-common'

const host = document.querySelector<HTMLInputElement>('#host')!
const key = document.querySelector<HTMLInputElement>('#key')!
const save = document.querySelector<HTMLButtonElement>('#save')!
const start = document.querySelector<HTMLButtonElement>('#start')!
const stop = document.querySelector<HTMLButtonElement>('#stop')!
const copy = document.querySelector<HTMLButtonElement>('#copy')!
const status = document.querySelector<HTMLElement>('#status')!
const notice = document.querySelector<HTMLElement>('#notice')!
const detail = document.querySelector<HTMLElement>('#detail')!
const target = document.querySelector<HTMLElement>('#target')!
const anchor = document.querySelector<HTMLElement>('#anchor')!
const port = chrome.runtime.connect({ name: SHARE_PORT })
let connected = true
let active = false
let copying = false
let savedHost = ''
let pendingKey = ''

function updateTarget(): void {
  const value = parseRelayHost(host.value)
  target.textContent = value ? `wss://${value}/register` : '请输入有效的域名，不能包含协议、路径或查询参数。'
  save.disabled = active || !connected || !value || value === savedHost
  start.disabled = active || !connected || !value || value !== savedHost || !isRegistrationKey(key.value)
  if (!active && value && savedHost !== value) notice.textContent = '请先保存并核对中继域名。'
  if (!active && key.value && !isRegistrationKey(key.value)) notice.textContent = '密钥必须为 64 位小写十六进制字符。'
}

function disconnected(): void {
  connected = false
  copying = false
  key.value = ''
  host.disabled = key.disabled = start.disabled = save.disabled = true
  stop.hidden = copy.hidden = true
  status.dataset.state = 'ended'
  status.textContent = shareLabels.ended
  detail.textContent = '授权页面已失效。请回到要共享的网页，从 Playwriter 菜单或工具条重新打开。'
  notice.textContent = ''
  clearInterval(keepAlive)
}

function send(message: ShareRequest): void {
  try {
    port.postMessage(message)
  } catch {
    disconnected()
  }
}

// 仅维持本页和后台的授权上下文，不重建端口或隧道。
const keepAlive = setInterval(() => send({ action: 'alive' }), 20_000)
port.onDisconnect.addListener(disconnected)
window.addEventListener('pagehide', () => {
  port.disconnect()
  disconnected()
})

port.onMessage.addListener((message: ShareReply) => {
  if (!connected) return
  if (message.type === 'copy') {
    if (!active || !copying) return
    copying = false
    void navigator.clipboard.writeText(message.url).then(
      () => {
        if (active && connected) notice.textContent = '已复制完整连接地址。'
      },
      () => {
        if (active && connected) notice.textContent = '复制失败，请保持本页在前台并重试。'
      },
    )
    return
  }
  status.dataset.state = message.status
  status.textContent = shareLabels[message.status]
  detail.textContent = message.detail
  anchor.textContent = message.anchor
  notice.textContent = ''
  if (message.host !== undefined) host.value = savedHost = message.host
  if (message.key !== undefined) key.value = message.key
  active = ['connecting', 'waiting', 'connected'].includes(message.status)
  if (!active) copying = false
  if (message.status === 'waiting' || message.status === 'connected') {
    if (isRegistrationKey(pendingKey)) {
      const keyToSave = pendingKey
      pendingKey = ''
      void chrome.storage.local.set({ [RELAY_KEY_STORAGE]: keyToSave }).catch(() => {})
    }
  } else if (message.status === 'error' || message.status === 'ended') {
    pendingKey = ''
  }
  host.disabled = key.disabled = active
  start.hidden = active
  stop.hidden = !active
  copy.hidden = message.status !== 'waiting' && message.status !== 'connected'
  updateTarget()
})

host.addEventListener('input', () => {
  pendingKey = ''
  key.value = ''
  notice.textContent = ''
  updateTarget()
})
key.addEventListener('input', () => {
  notice.textContent = ''
  updateTarget()
})

function confirmed(event: MouseEvent): boolean {
  return connected && event.isTrusted && navigator.userActivation.isActive && document.hasFocus()
}

save.addEventListener('click', async (event) => {
  const value = parseRelayHost(host.value)
  if (!confirmed(event) || active || !value) return
  save.disabled = host.disabled = start.disabled = true
  try {
    const previousHost = savedHost
    await chrome.storage.local.set({ [RELAY_HOST_KEY]: value })
    if (value !== previousHost) await chrome.storage.local.remove(RELAY_KEY_STORAGE)
    host.value = savedHost = value
    notice.textContent = '已保存域名。'
  } catch {
    notice.textContent = '保存失败，请重试。'
  } finally {
    host.disabled = !connected || active
    updateTarget()
  }
})

start.addEventListener('click', (event) => {
  const value = parseRelayHost(host.value)
  if (!confirmed(event) || active || !value || savedHost !== value || !isRegistrationKey(key.value)) return
  active = true
  pendingKey = key.value
  host.disabled = key.disabled = start.disabled = save.disabled = true
  send({ action: 'start', host: value, key: key.value })
})
stop.addEventListener('click', (event) => {
  if (event.isTrusted && active) send({ action: 'stop' })
})
copy.addEventListener('click', (event) => {
  if (!confirmed(event) || !active || copy.hidden || copying) return
  copying = true
  send({ action: 'copy' })
})

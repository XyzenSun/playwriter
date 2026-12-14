import {
  isRegistrationKey,
  parseRelayHost,
  RELAY_HOST_KEY,
  RELAY_KEY_STORAGE,
  SHARE_PATH,
  SHARE_PORT,
  type ShareReply,
  type ShareRequest,
  type ShareStatus,
} from './share-common'

const pageUrl = chrome.runtime.getURL(SHARE_PATH)

export function isSharePage(url: string | undefined): boolean {
  return Boolean(url?.startsWith(pageUrl))
}

export function anchorOrigin(tab: chrome.tabs.Tab): string | null {
  if (!tab.url || !/^https?:\/\//.test(tab.url)) return null
  return new URL(tab.url).origin
}

type SharePage = {
  tabId: number
  anchorTabId: number
  anchor: string
  port?: chrome.runtime.Port
}

type Actions = {
  active(): boolean
  start(anchorTabId: number, anchor: string, host: string, key: string): void
  stop(): void
  address(): string | null
}

// 仅后台创建的单个标签可以接收共享消息。页面地址不携带参数或令牌。
export function createShareController(actions: Actions) {
  let page: SharePage | undefined
  let opening: Promise<void> | undefined

  function invalidate(): void {
    const old = page
    page = undefined
    actions.stop()
    old?.port?.disconnect()
  }

  function reply(message: ShareReply): void {
    try {
      page?.port?.postMessage(message)
    } catch {
      invalidate()
    }
  }

  function show(status: ShareStatus, detail: string, host?: string, key?: string): void {
    if (page) reply({ type: 'state', status, detail, anchor: page.anchor, host, key })
  }

  async function openPage(anchorTabId: number): Promise<void> {
    const existing = page
    const anchorTab = await chrome.tabs.get(anchorTabId)
    const anchor = anchorOrigin(anchorTab)
    if (page !== existing) return
    const sameAnchor = existing?.anchorTabId === anchorTabId && existing.anchor === anchor
    if (existing && (actions.active() || sameAnchor || existing.tabId === anchorTabId)) {
      const tab = await chrome.tabs.get(existing.tabId).catch(() => undefined)
      if (tab && (existing.port || tab.url === pageUrl || tab.pendingUrl === pageUrl)) {
        await chrome.tabs.update(existing.tabId, { active: true })
        await chrome.windows.update(tab.windowId, { focused: true })
        return
      }
    }
    if (page !== existing) return
    if (!anchor) throw new Error('请从普通网页打开共享设置。')
    if (existing) invalidate()
    const tab = await chrome.tabs.create({ url: pageUrl, windowId: anchorTab.windowId, active: true })
    if (tab.id === undefined) throw new Error('无法打开共享设置。')
    page = { tabId: tab.id, anchorTabId, anchor }
  }

  function open(anchorTabId: number): Promise<void> {
    if (!opening) {
      opening = openPage(anchorTabId).finally(() => {
        opening = undefined
      })
    }
    return opening
  }

  async function bind(port: chrome.runtime.Port): Promise<void> {
    const sender = port.sender
    if (
      sender?.id !== chrome.runtime.id ||
      sender.frameId !== 0 ||
      sender.url !== pageUrl ||
      sender.origin !== `chrome-extension://${chrome.runtime.id}` ||
      !sender.tab?.id
    ) {
      port.disconnect()
      return
    }
    let closed = false
    port.onDisconnect.addListener(() => {
      closed = true
      if (page?.port === port) invalidate()
    })
    // 页面可能在 tabs.create 的返回值到达前就连上后台。
    await opening
    const current = page
    if (closed || !current || current.tabId !== sender.tab.id || current.port) {
      port.disconnect()
      return
    }
    current.port = port
    const config = await chrome.storage.local.get([RELAY_HOST_KEY, RELAY_KEY_STORAGE])
    if (page !== current) return
    const savedKey = isRegistrationKey(config[RELAY_KEY_STORAGE]) ? config[RELAY_KEY_STORAGE] : undefined
    show('idle', '确认后才会连接自建中继。', parseRelayHost(config[RELAY_HOST_KEY]) ?? '', savedKey)
    port.onMessage.addListener((request: ShareRequest) => {
      if (!request || page !== current || current.port !== port) return
      switch (request.action) {
        case 'start': {
          if (actions.active()) return
          const host = parseRelayHost(request.host)
          if (!host || !isRegistrationKey(request.key)) {
            show('error', '域名或注册密钥格式错误。')
            return
          }
          actions.start(current.anchorTabId, current.anchor, host, request.key)
          return
        }
        case 'copy': {
          const url = actions.address()
          if (url) reply({ type: 'copy', url })
          return
        }
        case 'stop':
          actions.stop()
          return
      }
    })
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== SHARE_PORT) return
    void bind(port).catch(() => {
      if (page?.port === port) invalidate()
      else port.disconnect()
    })
  })
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (page?.tabId === tabId || page?.anchorTabId === tabId) invalidate()
  })
  chrome.tabs.onReplaced.addListener((_, removed) => {
    if (page?.tabId === removed || page?.anchorTabId === removed) invalidate()
  })
  return { open, show, owns: (tabId: number) => page?.tabId === tabId }
}

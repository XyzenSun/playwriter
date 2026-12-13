import {
  shouldDropRemoteTunnelFrame,
  type TraforoDownstreamMessage,
  type TraforoUpstreamMessage,
  type TraforoWsOpenMessage,
} from 'playwriter/src/remote-control'
import { isRegistrationKey, parseRelayHost } from './share-common'

type TunnelConnectionHandlers = {
  onMessage(data: string): void
  onClose(): void
}

type RemoteTunnelOptions = {
  host: string
  onConnectionOpen(connection: {
    id: string
    send(data: string): void
    canSendScreencastFrame(): boolean
  }): TunnelConnectionHandlers | null
  onStatusChange(status: 'waiting' | 'connected' | 'error' | 'ended', detail?: string): void
}

// 注册响应比上游多一个服务端生成的 ID，仅在扩展内解析。
type UpstreamMessage = TraforoUpstreamMessage | { method: 'ping' | 'pong' }
const PING_INTERVAL_MS = 20_000
const REGISTER_TIMEOUT_MS = 15_000

function closeDetail(code: number): string {
  switch (code) {
    case 4401: return '注册未授权，请检查注册密钥。'
    case 4409: return '中继正忙，已有共享会话。'
    case 4408: return '本次授权已到期。'
    case 4429: return '请求过于频繁，已被中继限流。'
    case 1000: return '连接已正常结束。'
    default: return '安全连接失败或中断，请检查网络、域名和 TLS 证书。'
  }
}

// 每个实例只允许一次注册和一个 Agent。任何终止路径都先撤销凭证和回调。
export class RemoteTunnel {
  private ws: WebSocket | null = null
  private closed = false
  private tunnelId: string | null = null
  private timer?: ReturnType<typeof setInterval>
  private timeout?: ReturnType<typeof setTimeout>
  private awaitingPong = false
  private connection?: { id: string; handlers: TunnelConnectionHandlers }

  constructor(private readonly options: RemoteTunnelOptions) {}

  get shareUrl(): string | null {
    return this.tunnelId && this.ws?.readyState === WebSocket.OPEN
      ? `wss://${this.options.host}/tunnel/${this.tunnelId}/extension`
      : null
  }

  start(key: string): void {
    if (this.closed || this.ws) return
    const host = parseRelayHost(this.options.host)
    if (!host || !isRegistrationKey(key)) {
      this.fail('中继域名或注册密钥格式错误。')
      return
    }
    let socket: WebSocket
    try {
      socket = new WebSocket(`wss://${host}/register`)
    } catch {
      this.fail(closeDetail(1006))
      return
    }
    this.ws = socket
    this.timeout = setTimeout(() => this.fail('连接或注册超时，请检查中继和 TLS 证书。'), REGISTER_TIMEOUT_MS)
    socket.onopen = () => {
      if (this.ws !== socket) return
      socket.onopen = null
      this.send({ type: 'register', key })
      key = ''
    }
    socket.onmessage = (event) => {
      if (this.ws !== socket) return
      try {
        if (typeof event.data !== 'string') throw new Error()
        const msg: UpstreamMessage = JSON.parse(event.data)
        if (!msg || typeof msg !== 'object') throw new Error()
        if (!this.tunnelId) {
          if (!('type' in msg) || msg.type !== 'upstream_accepted') throw new Error()
          const id = Reflect.get(msg, 'tunnelId')
          if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new Error()
          this.tunnelId = id
          clearTimeout(this.timeout)
          this.startPing()
          this.options.onStatusChange('waiting')
          return
        }
        this.handleMessage(msg)
      } catch {
        this.fail('中继响应格式错误，已中止共享。')
      }
    }
    // 浏览器在错误后触发 close，等关闭码到达后再显示原因，不展示服务端原文。
    socket.onclose = (event) => {
      if (this.ws === socket) this.finish(event.code)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    clearTimeout(this.timeout)
    this.tunnelId = null
    const socket = this.ws
    this.ws = null
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null
      try { socket.close(1000) } catch {}
    }
    this.connection?.handlers.onClose()
    this.connection = undefined
  }

  private finish(code: number): void {
    if (this.closed) return
    this.close()
    this.options.onStatusChange(code === 1000 ? 'ended' : 'error', closeDetail(code))
  }

  private fail(detail: string): void {
    if (this.closed) return
    this.close()
    this.options.onStatusChange('error', detail)
  }

  private startPing(): void {
    this.timer = setInterval(() => {
      if (this.awaitingPong) {
        this.fail('中继心跳超时，共享已断开。')
        return
      }
      this.awaitingPong = true
      this.send({ method: 'ping' })
    }, PING_INTERVAL_MS)
  }

  private send(msg: TraforoDownstreamMessage | { method: 'pong' } | { type: 'register'; key: string }): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    try {
      this.ws.send(JSON.stringify(msg))
    } catch {
      this.fail('发送失败，共享已断开。')
    }
  }

  private handleMessage(msg: UpstreamMessage): void {
    if (!('type' in msg)) {
      if (msg.method === 'pong') this.awaitingPong = false
      if (msg.method === 'ping') this.send({ method: 'pong' })
      return
    }
    switch (msg.type) {
      case 'upstream_accepted':
        this.fail('中继重复确认注册，已中止共享。')
        return
      case 'http_request': {
        const isRoot = msg.path === '/' || msg.path.startsWith('/?')
        this.send({
          type: 'http_response', id: msg.id, status: isRoot ? 200 : 404,
          headers: { 'content-type': 'text/plain' }, body: isRoot ? btoa('playwriter remote control tunnel') : null,
        })
        return
      }
      case 'ws_open':
        this.handleWsOpen(msg)
        return
      case 'ws_frame':
        if (this.connection && this.connection.id === msg.connId && !msg.binary && typeof msg.data === 'string') {
          this.connection.handlers.onMessage(msg.data)
        }
        return
      case 'ws_close':
        if (this.connection && this.connection.id === msg.connId) this.finish(msg.code)
        return
    }
  }

  private handleWsOpen(msg: TraforoWsOpenMessage): void {
    const connId = msg.connId
    if (typeof connId !== 'string' || !connId || connId === this.connection?.id) {
      this.fail('中继连接标识无效或重复。')
      return
    }
    if (msg.path.split('?')[0] !== '/extension' || this.connection) {
      this.send({ type: 'ws_error', connId, error: 'Connection rejected' })
      return
    }
    const handlers = this.options.onConnectionOpen({
      id: connId,
      send: (data) => this.send({ type: 'ws_frame', connId, data, binary: false }),
      canSendScreencastFrame: () => Boolean(this.ws && !shouldDropRemoteTunnelFrame({
        bufferedAmount: this.ws.bufferedAmount, isScreencastFrame: true,
      })),
    })
    if (!handlers) {
      this.send({ type: 'ws_error', connId, error: 'Connection rejected' })
      return
    }
    this.connection = { id: connId, handlers }
    this.send({ type: 'ws_opened', connId })
    if (!this.closed) this.options.onStatusChange('connected')
  }
}

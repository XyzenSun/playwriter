// 配置页和后台使用同一套校验。只接受明确的 DNS 域名和可选十进制端口，
// 不让 URL 解析器替用户补全协议、移除空白或转换非标准 IP 地址。
export function parseRelayHost(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 259 || /[^a-zA-Z0-9.:-]/.test(value)) return null
  const [name, port, extra] = value.toLowerCase().split(':')
  if (extra !== undefined || !name || name.length > 253) return null
  if (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)) return null
  const labels = name.split('.')
  if (labels.length < 2 || !/^[a-z]/.test(labels[labels.length - 1])) return null
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null
  try {
    if (new URL(`wss://${name}/`).hostname !== name) return null
  } catch {
    return null
  }
  return port ? `${name}:${port}` : name
}

export function isRegistrationKey(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export const SHARE_PORT = 'playwriter-share'
export const SHARE_PATH = 'src/share.html'
export const RELAY_HOST_KEY = 'playwriterRelayHost'
export const RELAY_KEY_STORAGE = 'playwriterRelayKey'

export const shareLabels = {
  idle: '未共享',
  connecting: '连接中',
  waiting: '等待 Agent',
  connected: 'Agent 已连接',
  error: '共享异常',
  ended: '共享已结束',
} as const
export type ShareStatus = keyof typeof shareLabels

export type ShareRequest =
  | { action: 'start'; host: string; key: string }
  | { action: 'alive' }
  | { action: 'copy' }
  | { action: 'stop' }

export type ShareReply =
  | { type: 'state'; status: ShareStatus; detail: string; anchor: string; host?: string; key?: string }
  | { type: 'copy'; url: string }

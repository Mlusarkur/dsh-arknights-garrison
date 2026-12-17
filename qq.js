// qq.js — 从会话里取 QQ 发言人身份，以及 OneBot（SnowLuma）连接与发消息
//
// 发消息/发图走 QQ 账号自己的 OneBot HTTP 服务：用机器人账号（accountId）
// 去找对应的 SnowLuma 配置，找到后 POST send_private_msg / send_group_msg。
// 指令入口需要 WS 地址，所以这里同时解析同一份配置里的 wsServers。
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from './logger.js'

const SEND_TIMEOUT_MS = 15_000
const PROBE_TIMEOUT_MS = 4_000

function eventsOf(session) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events
  return Array.isArray(events) ? events : []
}

/** 最近一条真实用户消息如果是 QQ 来的，返回它的 identity；网页来的返回 null。 */
export function qqIdentityOf(session) {
  const events = eventsOf(session)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event || event.type !== 'user/message') continue
    const source = event.data?.source
    const identity = source?.identity
    if (identity && identity.channel === 'qq') return identity
    if (source?.kind === 'user') return null
  }
  return null
}

/** 工具 execute(args, exec) 里的当前 QQ 会话信息；不是 QQ 会话返回 null。 */
export function currentQqFromExec(exec) {
  const session = exec?.agent?.session ?? exec?.session
  const identity = qqIdentityOf(session)
  if (!identity) return null
  const speakerId = String(identity.speakerId ?? '')
  let qq = speakerId.startsWith('qq:') ? speakerId.slice(3).trim() : ''
  if (!qq && identity.conversationType === 'private') qq = String(identity.conversationId ?? '').trim()
  return {
    qq,
    identity,
    accountId: String(identity.accountId ?? ''),
    conversationId: String(identity.conversationId ?? ''),
    conversationType: identity.conversationType === 'group' ? 'group' : 'private',
    conversationName: identity.conversationName ? String(identity.conversationName) : '',
    speakerName: identity.speakerName ? String(identity.speakerName) : '',
  }
}

function candidateConfigs(explicitPath) {
  const list = []
  if (explicitPath) list.push(explicitPath)
  if (process.env.DSH_QQ_ONEBOT_CONFIG) list.push(process.env.DSH_QQ_ONEBOT_CONFIG)
  try {
    for (const entry of readdirSync(homedir(), { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^snowluma/i.test(entry.name)) continue
      for (const name of ['onebot.json']) {
        list.push(join(homedir(), entry.name, 'data', 'config', name))
      }
    }
  } catch {
    /* 列目录失败就算了 */
  }
  return [...new Set(list)]
}

function readEndpoint(file) {
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  const http = raw?.networks?.httpServers?.find((item) => item?.port) ?? raw?.networks?.httpServers?.[0]
  const ws = raw?.networks?.wsServers?.find((item) => item?.port) ?? raw?.networks?.wsServers?.[0]
  if (!http?.port && !ws?.port) return null
  return {
    configPath: file,
    http: http?.port
      ? {
          port: Number(http.port),
          accessToken: http.accessToken ? String(http.accessToken) : '',
        }
      : null,
    ws: ws?.port
      ? {
          port: Number(ws.port),
          path: ws.path ? String(ws.path) : '/',
          accessToken: ws.accessToken ? String(ws.accessToken) : '',
        }
      : null,
  }
}

async function probeAccount(http, fetchImpl) {
  const response = await fetchImpl(`http://127.0.0.1:${http.port}/get_login_info`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(http.accessToken ? { authorization: `Bearer ${http.accessToken}` } : {}),
    },
    body: '{}',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok || (data?.retcode ?? 0) !== 0) return ''
  return String(data?.data?.user_id ?? '')
}

const endpointCache = new Map()

/**
 * 按机器人 QQ 找对应的 OneBot 配置（含 HTTP 与 WS 信息）。
 * 找不到返回 null。
 */
export async function findOneBotEndpoint(accountId, { configPath = '', fetchImpl = globalThis.fetch, logger } = {}) {
  const key = String(accountId ?? '').trim()
  if (!key) return null
  if (endpointCache.has(key)) return endpointCache.get(key)
  const log = logger || noopLogger()
  const files = candidateConfigs(configPath)
  log.debug('开始探测 OneBot 端点', { accountId: key, candidates: files.length })
  for (const file of files) {
    const endpoint = readEndpoint(file)
    if (!endpoint?.http) continue
    try {
      const owner = await probeAccount(endpoint.http, fetchImpl)
      if (owner === key) {
        endpointCache.set(key, endpoint)
        log.info('匹配到 OneBot 端点', {
          accountId: key,
          configPath: file,
          httpPort: endpoint.http.port,
          wsPort: endpoint.ws?.port,
        })
        return endpoint
      }
    } catch {
      /* 这个配置的端口没开或不对，试下一个 */
    }
  }
  log.warn('未探测到匹配的 OneBot 端点', { accountId: key, candidates: files.length })
  return null
}

/** 兼容旧名字：只返回 HTTP 部分 + configPath。 */
export async function findOneBotServer(accountId, options = {}) {
  const endpoint = await findOneBotEndpoint(accountId, options)
  if (!endpoint?.http) return null
  return { ...endpoint.http, configPath: endpoint.configPath }
}

/** 通过 OneBot HTTP 给当前会话发消息段（文字/图片等）。 */
export async function sendOneBotMessage({
  accountId,
  identity,
  segments,
  configPath = '',
  fetchImpl = globalThis.fetch,
  logger,
}) {
  const log = logger || noopLogger()
  if (!Array.isArray(segments) || !segments.length) throw new Error('没有可发送的消息内容')
  const endpoint = await findOneBotEndpoint(accountId, { configPath, fetchImpl, logger: log })
  if (!endpoint?.http) throw new Error('没找到这个 QQ 账号的 OneBot HTTP 配置（发不了消息）')
  const group = identity?.conversationType === 'group'
  const conversationId = String(identity?.conversationId ?? '')
  if (!conversationId) throw new Error('QQ 身份里没有会话号')
  const action = group ? 'send_group_msg' : 'send_private_msg'
  const target = Number.isFinite(Number(conversationId)) && String(Number(conversationId)) === conversationId
    ? Number(conversationId)
    : conversationId
  const body = {
    message: segments,
    ...(group ? { group_id: target } : { user_id: target }),
  }
  const headers = { 'content-type': 'application/json' }
  if (endpoint.http.accessToken) headers.authorization = `Bearer ${endpoint.http.accessToken}`
  const t0 = Date.now()
  let response
  try {
    response = await fetchImpl(`http://127.0.0.1:${endpoint.http.port}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
  } catch (error) {
    log.error('OneBot HTTP 发送连接失败', {
      action,
      port: endpoint.http.port,
      durationMs: Date.now() - t0,
      error,
    })
    throw new Error(`连不上 OneBot HTTP（${endpoint.http.port}）：${String(error?.message || error)}`)
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || data?.status === 'failed' || (data?.retcode ?? 0) !== 0) {
    log.warn('OneBot HTTP 拒绝消息', {
      action,
      port: endpoint.http.port,
      status: response.status,
      retcode: data?.retcode,
      durationMs: Date.now() - t0,
    })
    throw new Error(`OneBot 拒了这条：${JSON.stringify(data ?? {}).slice(0, 160)}`)
  }
  const messageId = String(data?.data?.message_id ?? '')
  log.info('OneBot HTTP 发送成功', {
    action,
    target: conversationId,
    messageId,
    durationMs: Date.now() - t0,
  })
  return { messageId, server: endpoint.http.port }
}

/** 把图片直接发到当前 QQ 会话（私聊或群）。 */
export async function pushImageToOneBot({
  accountId,
  identity,
  imageUrl,
  configPath = '',
  fetchImpl = globalThis.fetch,
  logger,
}) {
  const url = String(imageUrl ?? '')
  if (!/^https?:\/\//i.test(url)) throw new Error('缺少能被 QQ 访问的图片地址')
  return sendOneBotMessage({
    accountId,
    identity,
    segments: [{ type: 'image', data: { file: url } }],
    configPath,
    fetchImpl,
    logger,
  })
}

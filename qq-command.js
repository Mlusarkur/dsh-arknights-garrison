// qq-command.js — QQ 指令直连入口
//
// 监听 OneBot 的私聊消息，以及群里 @ 机器人的消息：去掉 @ 和空白后整条文本等于「查询战绩」时，
// 直接调用 arknights_garrison 的 execute（不带会话身份，不会走模型），
// 再把结果（二维码 / 战绩图 / 错误）通过 OneBot HTTP 发回发送者（群里会 @ 发送者）。
// 这样凯尔希的 QQ 只响应这个插件命令，不走她的人格和生活线。
import { readFileSync } from 'node:fs'

import { findOneBotEndpoint, sendOneBotMessage } from './qq.js'

const RECONNECT_MIN_MS = 3_000
const RECONNECT_MAX_MS = 30_000
const DEFAULT_COMMAND = '查询战绩'

function normalizeText(value) {
  return String(value ?? '')
    .replace(/[\s\u200b-\u200d\ufeff]+/g, '')
    .replace(/^[/／]+/, '')
    .replace(/[。.!！?？,，、/／]+$/g, '')
}

function stripCQ(value) {
  return String(value ?? '').replace(/\[CQ:[^\]]*\]/g, '')
}

function messageText(message) {
  if (typeof message === 'string') return stripCQ(message)
  if (!Array.isArray(message)) return ''
  const parts = []
  for (const segment of message) {
    if (segment?.type === 'text' && segment.data && typeof segment.data.text === 'string') {
      parts.push(segment.data.text)
    }
  }
  return parts.join('')
}

function botWasMentioned(event, accountId) {
  const target = String(accountId ?? '').trim()
  if (!target) return false
  if (Array.isArray(event.message)) {
    for (const segment of event.message) {
      if (segment?.type === 'at' && String(segment?.data?.qq ?? '').trim() === target) return true
    }
  }
  const sources = []
  if (typeof event.message === 'string') sources.push(event.message)
  if (typeof event.raw_message === 'string') sources.push(event.raw_message)
  for (const source of sources) {
    for (const match of source.matchAll(/\[CQ:at,[^\]]*\]/g)) {
      const hit = /(?:^|,)\s*qq\s*=\s*([^,\]]+)/.exec(match[0])
      if (hit && hit[1].trim() === target) return true
    }
  }
  return false
}

function safeError(error) {
  return String(error?.message || error || '未知错误').replace(
    /(access_token=)[^&\s"']+/gi,
    '$1***',
  )
}

/**
 * 判断一条 OneBot 事件是不是「查询战绩」指令。
 * 私聊直接识别；群聊必须 @ 机器人并附带该文本。
 * 命中返回 { qq, accountId, messageId, speakerName, conversationType, conversationId }，否则 null。
 */
export function commandFromEvent(event, { accountId = '', command = DEFAULT_COMMAND } = {}) {
  if (!event || event.post_type !== 'message') return null
  const messageType = event.message_type
  if (messageType !== 'private' && messageType !== 'group') return null
  if (!event.user_id) return null
  if (accountId && event.self_id && String(event.self_id) !== String(accountId)) return null
  if (event.self_id && String(event.user_id) === String(event.self_id)) return null
  const isGroup = messageType === 'group'
  if (isGroup) {
    if (!event.group_id) return null
    if (!botWasMentioned(event, String(accountId || event.self_id || ''))) return null
  }
  const rawText =
    messageText(event.message) ||
    (typeof event.raw_message === 'string' ? stripCQ(event.raw_message) : '')
  const wanted = normalizeText(command)
  const got = normalizeText(rawText)
  if (!wanted || got !== wanted) return null
  return {
    qq: String(event.user_id),
    accountId: String(event.self_id || accountId || ''),
    messageId: event.message_id != null ? String(event.message_id) : '',
    speakerName: event.sender?.nickname ? String(event.sender.nickname) : '',
    conversationType: isGroup ? 'group' : 'private',
    conversationId: isGroup ? String(event.group_id) : String(event.user_id),
  }
}

/** 兼容旧调用：只判断私聊指令。 */
export function privateCommandFromEvent(event, options = {}) {
  const cmd = commandFromEvent(event, options)
  return cmd && cmd.conversationType === 'private' ? cmd : null
}

function identityOfCommand(cmd) {
  const group = cmd.conversationType === 'group'
  return {
    channel: 'qq',
    accountId: cmd.accountId,
    speakerId: `qq:${cmd.qq}`,
    conversationId: group ? cmd.conversationId : cmd.qq,
    conversationType: group ? 'group' : 'private',
    ...(cmd.speakerName ? { speakerName: cmd.speakerName } : {}),
    ...(cmd.messageId ? { platformMessageId: cmd.messageId } : {}),
  }
}

function reportCaption(value) {
  const parts = []
  parts.push(`${value?.nickName ? String(value.nickName) : '卫戍协议战绩'}${value?.uid ? `（UID ${value.uid}）` : ''}`)
  if (value?.season) parts.push(String(value.season))
  if (Number.isFinite(Number(value?.shownCount))) {
    const wins = Number(value.wins)
    const losses = Number(value.losses)
    parts.push(
      `最近 ${Number(value.shownCount)} 场 ${Number.isFinite(wins) ? wins : 0} 胜 ${Number.isFinite(losses) ? losses : 0} 负`,
    )
  }
  return parts.join(' · ')
}

function bindingText(value, { group = false } = {}) {
  const lines = []
  lines.push(
    value?.bindingReason === 'expired'
      ? '森空岛登录凭证过期了，需要重新扫码绑定。'
      : '还没有绑定森空岛账号。',
  )
  if (value?.bindingNote) lines.push(String(value.bindingNote))
  lines.push(
    group
      ? '请用森空岛 App 扫上面的二维码，在手机上确认后在群里 @ 我 再发一次「查询战绩」。如果二维码超时了，同样 @ 我再发一次，会自动换一张新的。'
      : '请用森空岛 App 扫上面的二维码，在手机上确认后再发一次「查询战绩」。如果二维码超时了，再发一次「查询战绩」会自动换一张新的。',
  )
  if (value?.qrUrl) lines.push(`二维码链接：${value.qrUrl}`)
  return lines.join('\n')
}

function readBase64(filePath) {
  if (!filePath) return ''
  try {
    return readFileSync(filePath).toString('base64')
  } catch {
    return ''
  }
}

async function sendReply({ cfg, cmd, result, logger }) {
  const identity = identityOfCommand(cmd)
  const group = cmd.conversationType === 'group'
  const prefix = group
    ? [{ type: 'at', data: { qq: cmd.qq } }, { type: 'text', data: { text: ' ' } }]
    : []
  const text = result?.ok
    ? result.needBinding
      ? bindingText(result, { group })
      : reportCaption(result)
    : `查询战绩失败：${result?.error || '未知错误'}`
  const attempts = []

  if (result?.ok && result.needBinding) {
    const imageUrl = String(result.qrUrl || '')
    if (imageUrl) attempts.push({ mode: 'qr-url', segments: [...prefix, { type: 'image', data: { file: imageUrl } }, { type: 'text', data: { text } }] })
    const base64 = readBase64(result.qrPath)
    if (base64) attempts.push({ mode: 'qr-base64', segments: [...prefix, { type: 'image', data: { file: `base64://${base64}` } }, { type: 'text', data: { text } }] })
    attempts.push({ mode: 'qr-text', segments: [...prefix, { type: 'text', data: { text: bindingText({ ...result, qrUrl: undefined }, { group }) } }] })
  } else if (result?.ok) {
    const imageUrl = String(result.imageUrl || '')
    if (imageUrl) attempts.push({ mode: 'img-url', segments: [...prefix, { type: 'image', data: { file: imageUrl } }, { type: 'text', data: { text } }] })
    const base64 = readBase64(result.pngPath)
    if (base64) attempts.push({ mode: 'img-base64', segments: [...prefix, { type: 'image', data: { file: `base64://${base64}` } }, { type: 'text', data: { text } }] })
    attempts.push({ mode: 'text', segments: [...prefix, { type: 'text', data: { text } }] })
  } else {
    attempts.push({ mode: 'error-text', segments: [...prefix, { type: 'text', data: { text } }] })
  }

  let lastError
  for (const attempt of attempts) {
    try {
      const sent = await sendOneBotMessage({
        accountId: cmd.accountId,
        identity,
        segments: attempt.segments,
        configPath: cfg.oneBotConfig,
        fetchImpl: cfg.fetchImpl,
        logger,
      })
      return { ...sent, deliveryMode: attempt.mode }
    } catch (error) {
      lastError = error
      logger?.warn?.('OneBot 尝试发送失败，切换下一种方式', {
        mode: attempt.mode,
        qq: cmd.qq,
        error: safeError(error),
      })
    }
  }
  throw lastError || new Error('回复没有发送出去')
}

function buildWsUrl(endpoint, qcfg) {
  const token = qcfg.accessToken || endpoint.ws?.accessToken || ''
  if (qcfg.wsUrl) {
    const url = new URL(qcfg.wsUrl)
    if (token && !url.searchParams.has('access_token')) url.searchParams.set('access_token', token)
    return url.toString()
  }
  const ws = endpoint.ws
  if (!ws) throw new Error('OneBot 配置里没有 WebSocket 服务')
  const path = ws.path && ws.path !== '/' ? ws.path : '/'
  const url = new URL(`ws://127.0.0.1:${ws.port}${path}`)
  if (token) url.searchParams.set('access_token', token)
  return url.toString()
}

async function eventText(data) {
  if (typeof data === 'string') return data
  if (ArrayBuffer.isView(data)) return Buffer.from(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (typeof data?.text === 'function') return await data.text()
  return String(data)
}

/**
 * 启动 QQ 指令机器人。配置关着时返回一个什么都不做的 stop()。
 * @param {{cfg:any, execute:(args:object)=>Promise<any>, logger?:any}} options
 */
export function startQqCommandBot({ cfg, execute, logger = console }) {
  const qcfg = cfg?.qqCommand
  const inert = { stop() {} }
  if (!qcfg?.enabled) return inert
  if (typeof execute !== 'function') return inert
  const accountId = String(qcfg.accountId || '').trim()
  const isStructured = typeof logger?.child === 'function'
  const log = isStructured ? logger.child('qq.ws') : null
  const info = (text, meta) => {
    try {
      if (log) log.info(text, meta)
      else logger?.info?.(`[arknights-garrison] ${text}`)
    } catch {
      console.info(`[arknights-garrison] ${text}`)
    }
  }
  const warn = (text, meta) => {
    try {
      if (log) log.warn(text, meta)
      else logger?.warn?.(`[arknights-garrison] ${text}`)
    } catch {
      console.warn(`[arknights-garrison] ${text}`)
    }
  }
  if (!accountId) {
    warn('QQ 指令入口缺少 accountId，未启动')
    return inert
  }
  const command = qcfg.command ? String(qcfg.command) : DEFAULT_COMMAND
  info(`QQ 指令入口启动（账号 ${accountId}，指令「${command}」，私聊或群聊 @ 我）`, { accountId, command })
  let stopped = false
  let socket = null
  let connecting = false
  let retryTimer = null
  let retryDelay = RECONNECT_MIN_MS
  let queue = Promise.resolve()

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return
    const wait = retryDelay
    retryDelay = Math.min(Math.round(retryDelay * 1.6), RECONNECT_MAX_MS)
    info(`计划 ${wait}ms 后重连 OneBot WS`, { waitMs: wait })
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, wait)
  }

  async function handleCommand(cmd) {
    let result
    try {
      result = await execute({ qq: cmd.qq })
    } catch (error) {
      result = { ok: false, error: safeError(error) }
    }
    try {
      const sent = await sendReply({ cfg, cmd, result, logger: log || undefined })
      const where =
        cmd.conversationType === 'group'
          ? `群 ${cmd.conversationId} 里的 QQ ${cmd.qq}`
          : `QQ ${cmd.qq}`
      info(
        `已处理 ${where} 的「${command}」指令（${
          result?.ok ? (result.needBinding ? '发送绑定二维码' : '发送战绩') : '发送失败提示'
        }）`,
        {
          qq: cmd.qq,
          conversationType: cmd.conversationType,
          conversationId: cmd.conversationId,
          deliveryMode: sent?.deliveryMode,
          traceId: result?.traceId,
        },
      )
    } catch (error) {
      warn(`指令回复发送失败（QQ ${cmd.qq}）：${safeError(error)}`, { qq: cmd.qq, traceId: result?.traceId })
    }
  }

  async function connect() {
    if (stopped || connecting || socket) return
    connecting = true
    let ws = null
    try {
      const endpoint = await findOneBotEndpoint(accountId, {
        configPath: cfg.oneBotConfig,
        fetchImpl: cfg.fetchImpl,
        logger: log || undefined,
      })
      if (stopped) return
      if (!endpoint?.http) throw new Error('没找到这个 QQ 账号的 OneBot 配置')
      if (typeof globalThis.WebSocket !== 'function') throw new Error('当前 Node 没有 WebSocket')
      const url = buildWsUrl(endpoint, qcfg)
      ws = new globalThis.WebSocket(url)
      socket = ws
      ws.addEventListener('open', () => {
        if (stopped || socket !== ws) return
        retryDelay = RECONNECT_MIN_MS
        info(`QQ 指令监听已连接（账号 ${accountId}）`, { accountId })
      })
      ws.addEventListener('message', (event) => {
        if (stopped || socket !== ws) return
        void (async () => {
          let data
          try {
            data = JSON.parse(await eventText(event.data))
          } catch {
            return
          }
          const cmd = commandFromEvent(data, { accountId, command })
          if (!cmd) return
          queue = queue
            .then(() => handleCommand(cmd))
            .catch((error) => warn(`处理指令出错：${safeError(error)}`))
        })()
      })
      ws.addEventListener('close', () => {
        if (socket !== ws) return
        socket = null
        if (stopped) return
        warn('QQ 指令监听已断开，稍后重连')
        scheduleReconnect()
      })
      ws.addEventListener('error', () => {
        if (socket !== ws) return
        warn('QQ 指令监听 WebSocket 出错')
        socket = null
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        if (!stopped) scheduleReconnect()
      })
    } catch (error) {
      if (socket && socket === ws) {
        socket = null
        try {
          ws?.close()
        } catch {
          /* ignore */
        }
      }
      if (!stopped) {
        warn(`QQ 指令监听连接失败：${safeError(error)}`)
        scheduleReconnect()
      }
    } finally {
      connecting = false
    }
  }

  void connect()
  return {
    stop() {
      stopped = true
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      if (socket) {
        try {
          socket.close()
        } catch {
          /* ignore */
        }
        socket = null
      }
    },
  }
}

// logger.js — 统一日志生成流（宿主日志 + 本地按天轮转日志文件 + 全链路 traceId + 敏感信息脱敏）
//
// 同时兼容 Koishi（ctx.logger）、DSH / Cordis 与独立 Node 运行。
// 任何写盘失败都不会阻塞或中断主业务流程。
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
}

const LEVEL_TAGS = {
  debug: 'DEBUG',
  info: 'INFO ',
  warn: 'WARN ',
  error: 'ERROR',
}

const TZ_OFFSET_MS = 8 * 3600 * 1000
const DEFAULT_RETENTION_DAYS = 14
const LOG_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.log$/

const SENSITIVE_KEY_RE =
  /^(token|cred|signkey|sign|accesstoken|access_token|authorization|scancode|scan_code|password|secret|cookie|set-cookie)$/i

function pad(n, width = 2) {
  return String(n).padStart(width, '0')
}

function beijingNow(ms = Date.now()) {
  const d = new Date(ms + TZ_OFFSET_MS)
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`
  return { date, stamp: `${date} ${time}` }
}

export function normalizeLogLevel(value, fallback = 'info') {
  const key = String(value ?? '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(LEVELS, key) ? key : fallback
}

export function redactText(value) {
  return String(value ?? '')
    .replace(/(access_token=)[^&\s"'`]+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/(github_pat_)[A-Za-z0-9_]+/g, '$1***')
    .replace(/("(?:token|cred|signKey|sign|scanCode|accessToken|authorization)"\s*:\s*")[^"]*"/gi, '$1***"')
}

function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    const clean = redactText(value)
    return clean.length > 500 ? `${clean.slice(0, 500)}…(len=${clean.length})` : clean
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Error) {
    const out = {
      name: value.name || 'Error',
      message: redactText(value.message || ''),
    }
    if (value.code !== undefined) out.code = value.code
    if (value.status !== undefined) out.status = value.status
    if (value.path !== undefined) out.path = value.path
    if (value.stack) {
      const lines = redactText(value.stack).split(/\r?\n/).slice(0, 6)
      out.stack = lines.join(' | ')
    }
    return out
  }
  if (typeof value !== 'object') return redactText(String(value))
  if (seen.has(value)) return '[Circular]'
  if (depth >= 4) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1, seen))
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = v ? '***' : ''
      continue
    }
    out[k] = sanitizeValue(v, depth + 1, seen)
  }
  return out
}

function formatMeta(meta) {
  if (!meta || typeof meta !== 'object') return ''
  const clean = sanitizeValue(meta)
  if (!clean || typeof clean !== 'object' || !Object.keys(clean).length) return ''
  try {
    return ` ${JSON.stringify(clean)}`
  } catch {
    return ''
  }
}

function resolveHostLogger(ctx, fallbackLogger) {
  if (ctx && typeof ctx.logger === 'function') {
    try {
      const l = ctx.logger('arknights-garrison')
      if (l && typeof l.info === 'function') return { logger: l, prefixed: true }
    } catch {
      /* fallback below */
    }
  }
  if (fallbackLogger && typeof fallbackLogger.info === 'function') {
    return { logger: fallbackLogger, prefixed: false }
  }
  return { logger: console, prefixed: false }
}

/**
 * 创建插件级日志实例，支持按天文件轮转、自动清理与请求级 traceId。
 */
export function createPluginLogger({
  ctx,
  dataDir = '',
  level = 'info',
  fileEnabled = true,
  logDir = '',
  retentionDays = DEFAULT_RETENTION_DAYS,
  hostLogger,
} = {}) {
  const minLevel = normalizeLogLevel(level, 'info')
  const minRank = LEVELS[minLevel]
  const resolvedDir = fileEnabled
    ? (logDir && String(logDir).trim()) || (dataDir ? join(dataDir, 'logs') : '')
    : ''
  const keepDays = Math.max(1, Math.min(365, Math.round(Number(retentionDays) || DEFAULT_RETENTION_DAYS)))
  const { logger: sink, prefixed } = resolveHostLogger(ctx, hostLogger)

  let lastCleanupDate = ''
  let writeChain = Promise.resolve()

  async function pruneOldLogs(todayDate) {
    if (!resolvedDir || lastCleanupDate === todayDate) return
    lastCleanupDate = todayDate
    try {
      const entries = await readdir(resolvedDir)
      const cutoff = Date.now() - keepDays * 24 * 3600 * 1000
      for (const name of entries) {
        const match = LOG_FILE_RE.exec(name)
        if (!match) continue
        const ts = Date.parse(`${match[1]}T00:00:00Z`)
        if (Number.isFinite(ts) && ts < cutoff) {
          await unlink(join(resolvedDir, name)).catch(() => {})
        }
      }
    } catch {
      /* 日志目录尚不存在或无权读取，忽略 */
    }
  }

  function enqueueFileWrite(date, line) {
    if (!resolvedDir) return
    writeChain = writeChain
      .then(async () => {
        await mkdir(resolvedDir, { recursive: true })
        await appendFile(join(resolvedDir, `${date}.log`), `${line}\n`, 'utf8')
        await pruneOldLogs(date)
      })
      .catch(() => {
        /* 写日志失败不影响主流程 */
      })
  }

  function emit(lvl, scope, traceId, message, meta) {
    const rank = LEVELS[lvl] ?? LEVELS.info
    if (rank < minRank) return
    const { date, stamp } = beijingNow()
    const cleanMsg = redactText(message)
    const metaStr = formatMeta(meta)
    const tid = traceId || 'system'
    const tag = scope || 'plugin'
    const fileLine = `${stamp} [${LEVEL_TAGS[lvl] || 'INFO '}] [${tid}] [${tag}] ${cleanMsg}${metaStr}`
    enqueueFileWrite(date, fileLine)

    const consoleLine = prefixed
      ? `[${tid}] [${tag}] ${cleanMsg}${metaStr}`
      : `[arknights-garrison] [${tid}] [${tag}] ${cleanMsg}${metaStr}`
    try {
      if (lvl === 'debug') {
        if (typeof sink.debug === 'function') sink.debug(consoleLine)
        else if (typeof sink.info === 'function') sink.info(consoleLine)
      } else if (lvl === 'warn') {
        if (typeof sink.warn === 'function') sink.warn(consoleLine)
        else console.warn(consoleLine)
      } else if (lvl === 'error') {
        if (typeof sink.error === 'function') sink.error(consoleLine)
        else console.error(consoleLine)
      } else {
        if (typeof sink.info === 'function') sink.info(consoleLine)
        else console.log(consoleLine)
      }
    } catch {
      /* ignore sink errors */
    }
  }

  function makeView(scope, traceId) {
    const view = {
      traceId,
      scope,
      level: minLevel,
      logDir: resolvedDir,
      debug(message, meta) {
        emit('debug', scope, traceId, message, meta)
      },
      info(message, meta) {
        emit('info', scope, traceId, message, meta)
      },
      warn(message, meta) {
        emit('warn', scope, traceId, message, meta)
      },
      error(message, meta) {
        emit('error', scope, traceId, message, meta)
      },
      child(nextScope) {
        const merged = nextScope ? (scope && scope !== 'plugin' ? `${scope}.${nextScope}` : nextScope) : scope
        return makeView(merged, traceId)
      },
      startTrace(source = 'req', meta) {
        const nextId = randomBytes(4).toString('hex')
        const traced = makeView(source, nextId)
        traced.info('请求开始', meta)
        return traced
      },
      async step(stepScope, label, fn, extraMeta) {
        const sub = makeView(stepScope, traceId)
        const t0 = Date.now()
        sub.debug(`${label}开始`, extraMeta)
        try {
          const result = await fn(sub)
          sub.info(`${label}完成`, { ...extraMeta, durationMs: Date.now() - t0 })
          return result
        } catch (error) {
          sub.error(`${label}失败`, { ...extraMeta, durationMs: Date.now() - t0, error })
          throw error
        }
      },
      flush() {
        return writeChain
      },
    }
    return view
  }

  return makeView('plugin', 'system')
}

/** 兜底空日志器，方便模块在未传入 logger 时直接运行。 */
export function noopLogger() {
  const noop = () => {}
  const view = {
    traceId: 'system',
    scope: 'noop',
    level: 'silent',
    logDir: '',
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => view,
    startTrace: () => view,
    async step(_scope, _label, fn) {
      return fn(view)
    },
    flush: () => Promise.resolve(),
  }
  return view
}

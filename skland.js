// skland.js — 森空岛登录、请求签名与「卫戍协议」接口
//
// 凭证只在内存里用来换 cred，不写日志、不放进错误信息。
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from './logger.js'

export const SKLAND_UA =
  'Skland/1.32.1 (com.hypergryph.skland; build:103201004; Android 33; ) Okhttp/4.11.0'
export const APP_CODE = '4ca99fa6b56cc2ba'

const ZONAI = 'https://zonai.skland.com'
const GRANT_URL = 'https://as.hypergryph.com/user/oauth2/v2/grant'
const CRED_URL = `${ZONAI}/api/v1/user/auth/generate_cred_by_code`
const BINDING_PATH = '/api/v1/game/player/binding'
const GARRISON_RESOURCE_PATH = '/api/ms/game/arknights/garrison/resource'
const GARRISON_INFO_PATH = '/api/ms/game/arknights/garrison/info'

// 扫码绑定（和森空岛签到插件用同一套）
const SCAN_LOGIN_URL = 'https://as.hypergryph.com/general/v1/gen_scan/login'
const SCAN_STATUS_URL = 'https://as.hypergryph.com/general/v1/scan_status'
const SCAN_TOKEN_URL = 'https://as.hypergryph.com/user/auth/v1/token_by_scan_code'

const DEFAULT_TIMEOUT_MS = 20_000
const CRED_TTL_MS = 8 * 60 * 1000

export class SklandError extends Error {
  constructor(message, detail = {}) {
    super(message)
    this.name = 'SklandError'
    this.code = detail.code
    this.status = detail.status
    this.path = detail.path
  }
}

export function defaultSklandDir() {
  return join(homedir(), '.dsh', 'worlds', 'default', 'skland')
}

/** 从绑定表里抠出 token；token 本身绝不回显。 */
export function loadSklandToken({ sklandDir, qq } = {}) {
  const dir = sklandDir || defaultSklandDir()
  const norm = qq === undefined || qq === null ? '' : String(qq).trim()

  if (norm) {
    const file = join(dir, 'bindings.json')
    let raw
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      throw new SklandError(
        `读不到森空岛绑定表（${file}）：${error?.code === 'ENOENT' ? '文件不存在' : error.message}`,
      )
    }
    const entry =
      raw && typeof raw === 'object'
        ? raw[norm] ?? Object.entries(raw).find(([key]) => String(key) === norm)?.[1]
        : undefined
    const token = typeof entry === 'string' ? entry : entry?.token
    if (!token) {
      throw new SklandError(
        `森空岛绑定表里没有 QQ ${norm} 的登录凭证（${file}）；先到森空岛签到插件里扫码绑定`,
      )
    }
    return { token, qq: norm, file }
  }

  const tokenFile = join(dir, 'token.json')
  try {
    const raw = JSON.parse(readFileSync(tokenFile, 'utf8'))
    const token = typeof raw === 'string' ? raw : raw?.token
    if (token) return { token, qq: '', file: tokenFile }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new SklandError(`读不到森空岛默认凭证（${tokenFile}）：${error.message}`)
    }
  }

  // 没有默认凭证时：绑定表里只有一个账号，就顺手用它
  const bindingsFile = join(dir, 'bindings.json')
  try {
    const raw = JSON.parse(readFileSync(bindingsFile, 'utf8'))
    const entries = Object.entries(raw || {}).filter(([, value]) => {
      const token = typeof value === 'string' ? value : value?.token
      return Boolean(token)
    })
    if (entries.length === 1) {
      const [key, value] = entries[0]
      return { token: typeof value === 'string' ? value : value.token, qq: String(key), file: bindingsFile }
    }
  } catch {
    /* 没有绑定表就继续报下面的错 */
  }
  throw new SklandError(
    `没有森空岛登录凭证：${tokenFile} 不存在或里面没有 token；也可以传 qq 指定绑定表里的账号`,
  )
}

/** 只查有没有绑定、token 是什么；没绑定返回 null，不抛错。 */
export function findSklandToken({ sklandDir, qq } = {}) {
  const dir = sklandDir || defaultSklandDir()
  const key = qq === undefined || qq === null ? '' : String(qq).trim()
  if (!key) return null
  const file = join(dir, 'bindings.json')
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const entry = raw[key] ?? Object.entries(raw).find(([k]) => String(k) === key)?.[1]
  const token = typeof entry === 'string' ? entry : entry?.token
  return token ? { token, qq: key, file } : null
}

function writeBindingsAtomic(dir, file, raw) {
  mkdirSync(dir, { recursive: true })
  if (existsSync(file)) {
    try {
      const bak = `${file}.bak`
      copyFileSync(file, bak)
      try {
        chmodSync(bak, 0o600)
      } catch {
        /* ignore on Windows */
      }
    } catch {
      /* 备份失败不阻塞主写入 */
    }
  }
  const tmp = join(dir, `.bindings.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    /* Windows 或特殊文件系统不支持 chmod 时忽略 */
  }
}

/**
 * 把扫码得到的 token 写进 bindings.json 的对应 QQ（保留其它 QQ，权限 600）。
 * 绑定表和森空岛签到插件共用。
 */
export function saveSklandBinding({ sklandDir, qq, token }) {
  const dir = sklandDir || defaultSklandDir()
  const key = qq === undefined || qq === null ? '' : String(qq).trim()
  if (!key || !token) throw new SklandError('绑定信息不完整')
  const file = join(dir, 'bindings.json')
  let raw = {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new SklandError(`读不到森空岛绑定表（${file}）：${error.message}`)
    }
  }
  raw[key] = { token: String(token), at: new Date().toISOString() }
  try {
    writeBindingsAtomic(dir, file, raw)
  } catch (error) {
    throw new SklandError(`写森空岛绑定表失败（${file}）：${error.message}`)
  }
  return { file, qq: key }
}

/** 从 bindings.json 删除指定账号绑定（保留其他账号）。 */
export function removeSklandBinding({ sklandDir, qq }) {
  const dir = sklandDir || defaultSklandDir()
  const key = qq === undefined || qq === null ? '' : String(qq).trim()
  if (!key) return { removed: false, file: join(dir, 'bindings.json') }
  const file = join(dir, 'bindings.json')
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false, file }
    throw new SklandError(`读不到森空岛绑定表（${file}）：${error.message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { removed: false, file }
  const matchKey = Object.prototype.hasOwnProperty.call(raw, key)
    ? key
    : Object.keys(raw).find((k) => String(k) === key)
  if (!matchKey) return { removed: false, file }
  delete raw[matchKey]
  try {
    writeBindingsAtomic(dir, file, raw)
  } catch (error) {
    throw new SklandError(`更新森空岛绑定表失败（${file}）：${error.message}`)
  }
  return { removed: true, file, qq: key }
}

async function hypergryphJson(url, { method = 'GET', body, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: { 'content-type': 'application/json', 'user-agent': SKLAND_UA, accept: 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new SklandError(`连不上森空岛：${reasonOf(error)}`)
  }
  let text = ''
  try {
    text = await response.text()
  } catch (error) {
    throw new SklandError(`读取森空岛响应失败：${reasonOf(error)}`)
  }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new SklandError(
      `森空岛返回了不是 JSON 的内容（HTTP ${response.status}）：${text.slice(0, 80)}`,
      { status: response.status },
    )
  }
  if (!response.ok) {
    const message = json?.msg || json?.message || text.slice(0, 80)
    throw new SklandError(`森空岛接口 HTTP ${response.status}：${message}`, { status: response.status })
  }
  return json
}

/** 生成森空岛扫码登录二维码（scanId / scanUrl）。 */
export async function createScanLogin({ fetchImpl, logger } = {}) {
  const log = logger || noopLogger()
  const t0 = Date.now()
  const json = await hypergryphJson(SCAN_LOGIN_URL, {
    method: 'POST',
    body: { appCode: APP_CODE },
    fetchImpl,
  })
  const data = json?.data || {}
  if (!data.scanId || !data.scanUrl) {
    log.warn('申请扫码二维码失败', { durationMs: Date.now() - t0, msg: json?.msg || json?.message || '' })
    throw new SklandError(`拿森空岛登录二维码失败：${json?.msg || json?.message || '接口没有返回二维码'}`)
  }
  const scanId = String(data.scanId)
  log.info('申请扫码二维码成功', { durationMs: Date.now() - t0, scanIdPrefix: scanId.slice(0, 8) })
  return { scanId, scanUrl: String(data.scanUrl) }
}

/** 查二维码状态：0 已确认，100 未扫，101 已扫待确认，102 已失效。 */
export async function fetchScanStatus(scanId, { fetchImpl, logger } = {}) {
  const log = logger || noopLogger()
  const t0 = Date.now()
  const url = `${SCAN_STATUS_URL}?scanId=${encodeURIComponent(String(scanId))}`
  const json = await hypergryphJson(url, { fetchImpl })
  const rawStatus = json?.status ?? json?.data?.status
  const status = rawStatus === undefined || rawStatus === null ? -1 : Number(rawStatus)
  const msg = String(json?.msg || json?.message || '')
  log.debug('查询扫码状态', {
    durationMs: Date.now() - t0,
    scanIdPrefix: String(scanId).slice(0, 8),
    status,
    msg: msg || undefined,
  })
  return {
    status,
    scanCode: String(json?.data?.scanCode ?? json?.scanCode ?? ''),
    msg,
  }
}

/** 已确认的二维码换 token。 */
export async function exchangeScanToken(scanCode, { fetchImpl, logger } = {}) {
  const log = logger || noopLogger()
  if (!scanCode) throw new SklandError('森空岛扫码确认了但没有返回 scanCode')
  const t0 = Date.now()
  const json = await hypergryphJson(SCAN_TOKEN_URL, {
    method: 'POST',
    body: { scanCode: String(scanCode) },
    fetchImpl,
  })
  const token = json?.data?.token ?? json?.token
  if (!token) {
    log.warn('扫码换取 token 失败', { durationMs: Date.now() - t0, msg: json?.msg || json?.message || '' })
    throw new SklandError(`森空岛扫码换 token 失败：${json?.msg || json?.message || '没有返回 token'}`)
  }
  log.info('扫码换取 token 成功', { durationMs: Date.now() - t0 })
  return String(token)
}

function reasonOf(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return '请求超时'
  const code = error?.cause?.code || error?.code
  if (code) return `网络错误 ${code}`
  return String(error?.message || error || '未知错误')
}

export class SklandClient {
  constructor(token, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, logger } = {}) {
    if (!token || typeof token !== 'string') throw new SklandError('缺少森空岛 token')
    this.token = token.trim()
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.logger = logger || noopLogger()
    this.cred = ''
    this.signKey = ''
    this.userId = ''
    this.credAt = 0
  }

  async requestJson(url, init = {}) {
    let response
    try {
      response = await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new SklandError(`连不上森空岛：${reasonOf(error)}`)
    }
    let text = ''
    try {
      text = await response.text()
    } catch (error) {
      throw new SklandError(`读取森空岛响应失败：${reasonOf(error)}`)
    }
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new SklandError(
        `森空岛返回了不是 JSON 的内容（HTTP ${response.status}）：${text.slice(0, 80)}`,
        { status: response.status },
      )
    }
    if (!response.ok && (json?.code == null || json.code === 0)) {
      throw new SklandError(
        `森空岛接口 HTTP ${response.status}：${json?.message || text.slice(0, 80)}`,
        { status: response.status },
      )
    }
    return json
  }

  async login() {
    const authLog = this.logger.child ? this.logger.child('skland.auth') : this.logger
    const t0 = Date.now()
    const grant = await this.requestJson(GRANT_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': SKLAND_UA,
      },
      body: JSON.stringify({ appCode: APP_CODE, token: this.token, type: 0 }),
    })
    // 这个接口没有顶层 code，成功与否只看 data.code
    const code = grant?.data?.code
    if (!code) {
      authLog.warn('鹰角通行证换取 grant code 失败', {
        durationMs: Date.now() - t0,
        message: grant?.message || grant?.msg || '',
      })
      throw new SklandError(
        `鹰角通行证登录失败：${grant?.message || '没有返回 grant code'}（凭证可能过期了，重新扫码绑定一下）`,
      )
    }
    const cred = await this.requestJson(CRED_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': SKLAND_UA,
      },
      body: JSON.stringify({ code, kind: 1 }),
    })
    const data = cred?.data
    if (!data?.cred || !data?.token) {
      authLog.warn('换取森空岛 cred 失败', {
        durationMs: Date.now() - t0,
        message: cred?.message || cred?.msg || '',
      })
      throw new SklandError(`换取森空岛 cred 失败：${cred?.message || '没有返回 cred'}`)
    }
    this.cred = data.cred
    this.signKey = data.token
    this.userId = String(data.userId ?? '')
    this.credAt = Date.now()
    authLog.info('森空岛登录鉴权成功', { durationMs: Date.now() - t0, userId: this.userId })
  }

  async ensureAuth(force = false) {
    if (force || !this.cred || !this.signKey || Date.now() - this.credAt > CRED_TTL_MS) {
      await this.login()
    }
  }

  signHeaders(path, queryString) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signHeader = { platform: '3', timestamp, dId: '', vName: '1.0.0' }
    const message = `${path}${queryString}${timestamp}${JSON.stringify(signHeader)}`
    const hmacHex = createHmac('sha256', this.signKey).update(message).digest('hex')
    const sign = createHash('md5').update(hmacHex).digest('hex')
    return {
      cred: this.cred,
      platform: signHeader.platform,
      timestamp,
      dId: '',
      vName: signHeader.vName,
      sign,
    }
  }

  async get(path, query = {}) {
    const apiLog = this.logger.child ? this.logger.child('skland.api') : this.logger
    const pairs = Array.isArray(query) ? query : Object.entries(query || {})
    const queryString = pairs
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join('&')

    const once = async () => {
      await this.ensureAuth()
      const headers = {
        ...this.signHeaders(path, queryString),
        'user-agent': SKLAND_UA,
        accept: 'application/json',
      }
      const url = `${ZONAI}${path}${queryString ? `?${queryString}` : ''}`
      return this.requestJson(url, { headers })
    }

    const t0 = Date.now()
    let retried = false
    let json = await once()
    if (json?.code !== 0) {
      // cred 可能失效，换一次 cred 再试；还不行就把错误原文抛出去
      retried = true
      apiLog.warn('森空岛接口返回非 0，尝试刷新 cred 重试', {
        path,
        code: json?.code,
        message: json?.message || '',
      })
      await this.ensureAuth(true)
      json = await once()
    }
    if (json?.code !== 0) {
      apiLog.error('森空岛接口调用失败', {
        path,
        durationMs: Date.now() - t0,
        retried,
        code: json?.code,
        message: json?.message || '未知错误',
      })
      throw new SklandError(
        `森空岛接口返回错误${json?.code != null ? `（code ${json.code}）` : ''}：${json?.message || '未知错误'}`,
        { code: json?.code, path },
      )
    }
    apiLog.debug('森空岛接口请求成功', { path, durationMs: Date.now() - t0, retried })
    return json.data
  }

  async getArknightsBinding() {
    const data = await this.get(BINDING_PATH)
    const list = Array.isArray(data?.list) ? data.list : []
    const app = list.find((item) => item?.appCode === 'arknights')
    const binding = app?.bindingList?.[0]
    if (!binding?.uid) throw new SklandError('这个森空岛账号还没有绑定明日方舟角色')
    return {
      uid: String(binding.uid),
      nickName: binding.nickName || '',
      level: binding.level,
      channel: binding.channel,
      isOfficial: binding.isOfficial,
    }
  }

  async getGarrisonResource() {
    const data = await this.get(GARRISON_RESOURCE_PATH)
    const resources = Array.isArray(data?.resources) ? data.resources : []
    if (!resources.length) throw new SklandError('卫戍协议资源接口没有返回任何活动')
    return resources
  }

  async getGarrisonInfo(uid, activityId) {
    return this.get(GARRISON_INFO_PATH, { uid, activityId })
  }
}

/** 选出活动：指定 activityId 就找它，否则用资源列表里最新的那个。 */
export function pickActivity(resources, activityId) {
  if (activityId) {
    const found = resources.find(
      (item) =>
        String(item?.versionInfo?.activityId) === String(activityId) ||
        String(item?.versionInfo?.versionId) === String(activityId),
    )
    if (!found) {
      const known = resources
        .map((item) => item?.versionInfo?.activityId || '?')
        .filter((value, index, all) => all.indexOf(value) === index)
        .join('、')
      throw new SklandError(`没有找到活动「${activityId}」的卫戍配置（可用：${known}）`)
    }
    return found
  }
  return resources[0]
}

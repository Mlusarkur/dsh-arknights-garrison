// index.js — 明日方舟「卫戍协议」战绩查询插件（Koishi + DSH 双端兼容）
//
// - Koishi 宿主：自动注册指令（默认「查询战绩」，支持单人/联机/场次/文字版/绑定/解绑），
//   优先复用 Koishi 的 puppeteer 服务，未安装时自动回退本机 Chrome/Edge/Chromium 截图。
// - DSH 宿主：注册 arknights_garrison 模型工具、HTTP 图片路由、系统提示词与可选 qqCommand 直连。
// - 统一日志生成流：输出到宿主 logger（Koishi ctx.logger / console）并按天写入 <dataDir>/logs/YYYY-MM-DD.log。
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'

import { createPluginLogger, normalizeLogLevel } from './logger.js'
import {
  SklandClient,
  SklandError,
  createScanLogin,
  defaultSklandDir,
  exchangeScanToken,
  fetchScanStatus,
  findSklandToken,
  loadSklandToken,
  pickActivity,
  removeSklandBinding,
  saveSklandBinding,
} from './skland.js'
import {
  buildGarrisonModel,
  formatGarrisonSummary,
  renderGarrisonPng,
} from './render.js'
import { writeQrGif } from './qr.js'
import { currentQqFromExec, pushImageToOneBot } from './qq.js'
import { startQqCommandBot } from './qq-command.js'

const require = createRequire(import.meta.url)

function tryRequire(id) {
  try {
    return require(id)
  } catch {
    return null
  }
}

const koishiMod = tryRequire('koishi')
const satoriElementMod = koishiMod || tryRequire('@satorijs/element')

export const name = 'arknights-garrison'
export const inject = {
  optional: ['tools', 'systemPrompt', 'webServer', 'attachments', 'puppeteer'],
}

export const usage = `
## 明日方舟 · 卫戍协议战绩插件

支持 **Koishi** 与 **DSH** 双端运行，自动拉取森空岛「卫戍协议」战绩并渲染带干员头像的 1200px 战绩长图。

### 常用指令（Koishi）
- \`查询战绩\`（别名：\`卫戍战绩\` / \`garrison\`）— 查询最近 6 场战绩并出图
- \`查询战绩 单人\` / \`查询战绩 联机\` — 按模式筛选
- \`查询战绩 -l 10 -t -r\` — 自定义场次（1–10）、纯文字（\`-t\`）、刷新资源缓存（\`-r\`）
- \`查询战绩.绑定\`（别名：\`绑定森空岛\`）— 获取或刷新森空岛扫码绑定二维码（加 \`-f\` 强制重绑）
- \`查询战绩.解绑\`（别名：\`解绑森空岛\`）— 移除当前账号的本地绑定

### 渲染与日志
- 在 Koishi 中检测到 \`puppeteer\` 服务时会**优先使用 Puppeteer** 渲染；未安装或失败时自动回退本机 Chrome / Edge / Chromium。
- 全链路日志（含 \`traceId\` 与各阶段耗时）同步输出至 Koishi 控制台并按天写入 \`<dataDir>/logs/YYYY-MM-DD.log\`（敏感凭证已自动脱敏）。

### 交流与反馈
- 欢迎提pr和is 企鹅群：1038464118
- 项目地址：https://github.com/Mlusarkur/dsh-arknights-garrison
`.trim()

function buildKoishiConfig(Schema) {
  return Schema.intersect([
    Schema.object({
      commandName: Schema.string().default('查询战绩').description('Koishi 主查询指令名称'),
      commandAliases: Schema.array(Schema.string())
        .default(['卫戍战绩', 'garrison'])
        .description('主指令别名列表'),
      defaultLimit: Schema.number()
        .min(1)
        .max(10)
        .step(1)
        .default(6)
        .description('默认展示最近战绩场次（1–10）'),
      preferPuppeteer: Schema.boolean()
        .default(true)
        .description('在 Koishi 中检测到 puppeteer 服务时优先使用它渲染（失败自动回退本地浏览器）'),
      showTraceOnError: Schema.boolean()
        .default(true)
        .description('查询失败时在回复末尾附带 traceId，方便对照日志文件排查'),
    }).description('Koishi 指令与渲染'),
    Schema.object({
      dataDir: Schema.string()
        .default('')
        .description('缓存、二维码、战绩图与日志目录；留空时 Koishi 默认用 <baseDir>/data/arknights-garrison'),
      sklandDir: Schema.string()
        .default('')
        .description('森空岛 bindings.json 所在目录；留空时优先沿用 ~/.dsh/worlds/default/skland，否则放在 <dataDir>/skland'),
      chromePath: Schema.string()
        .default('')
        .description('本地 Chrome / Edge / Chromium 可执行文件路径；留空时自动探测'),
    }).description('目录与浏览器'),
    Schema.object({
      log: Schema.object({
        level: Schema.union(['debug', 'info', 'warn', 'error', 'silent'])
          .default('info')
          .description('日志输出级别（排查问题建议设为 debug）'),
        fileEnabled: Schema.boolean()
          .default(true)
          .description('是否按天写入本地日志文件（<dataDir>/logs/YYYY-MM-DD.log）'),
        dir: Schema.string()
          .default('')
          .description('自定义日志文件目录；留空默认使用 <dataDir>/logs'),
        retentionDays: Schema.number()
          .min(1)
          .max(365)
          .step(1)
          .default(14)
          .description('本地日志文件保留天数，超期自动清理'),
      }).description('日志生成流配置'),
    }),
    Schema.object({
      publicBaseUrl: Schema.string()
        .default('')
        .description('DSH 模式下拼接图片 HTTP 链接的公网地址（Koishi 无需填写）'),
      oneBotConfig: Schema.string()
        .default('')
        .description('DSH 模式下指定 OneBot 配置文件路径（Koishi 无需填写）'),
      qqCommand: Schema.object({
        enabled: Schema.boolean().default(false).description('开启 DSH 独立 OneBot WS 直连监听（Koishi 请保持关闭）'),
        accountId: Schema.string().default('').description('DSH 直连机器人 QQ 号'),
        command: Schema.string().default('查询战绩').description('DSH 直连触发指令'),
        wsUrl: Schema.string().default('').description('可选：覆盖 OneBot WS 地址'),
        accessToken: Schema.string().role('secret').default('').description('可选：覆盖 OneBot WS 令牌'),
      }).description('DSH / OneBot 直连（仅 DSH 使用）'),
    }).description('DSH 兼容选项'),
  ])
}

export const Config = koishiMod?.Schema ? buildKoishiConfig(koishiMod.Schema) : undefined

const RESOURCE_TTL_MS = 6 * 3600 * 1000
const PENDING_TTL_MS = 15 * 60 * 1000
// 实测 scan_status 到生成后约 3 分钟才返回 102（已失效），但二维码在 App 里
// 更早就不能扫了；超过 100 秒还没扫的旧码，再次申请时直接换新，避免发回已经
// 离过期只剩一两分钟的二维码。
const QR_REFRESH_MS = 100 * 1000
const IMAGE_ROUTE_PREFIX = '/api/arknights-garrison/file'

const SYSTEM_PROMPT = `## 明日方舟 · 卫戍协议战绩（arknights_garrison）

- 有人发来指令「查询战绩」（只发这几个字、或说「查一下战绩」），以及问明日方舟「卫戍协议」战绩、最近打得怎么样、某个人战绩怎么样时，直接调用 \`arknights_garrison\`。
- 在 QQ 里收到「查询战绩」时：不要先问 QQ 号或 UID，把参数留空直接调用。工具会从当前 QQ 对话自动认出是谁在发消息，按这个 QQ 去查森空岛绑定；\`qq\` 参数只用于网页里指定账号，QQ 对话里会被忽略。
- 如果工具说「还没绑定」：它会在结果里给二维码和说明（或者已经直接发到 QQ 了）。照它说的把二维码和扫码步骤告诉用户：用森空岛 App 扫、在手机上确认，然后在同一个 QQ 再发一次「查询战绩」。
- 如果工具出好了战绩图：QQ 里如果图片已经由工具直接发到当前会话，就只回文字总结；如果工具结果给了 \`[[img:...]]\`，就把那一行原样放进你的回复末尾。网页里图片会直接显示，不用写标记。
- 用工具结果里的数字和名字回答，不要编造图里没有的信息，也不要把 token、凭证内容说出去。
- \`uid\` 可指定游戏角色；不传就用该账号绑定列表里的大号。\`limit\` 控制展示最近几场（1–10，默认 6），\`mode\` 可按 single / multi 筛选，\`render: false\` 只返回文字摘要。`

function isKoishiContext(ctx) {
  return Boolean(ctx && typeof ctx.command === 'function')
}

function hasSklandCredFiles(dir) {
  return existsSync(join(dir, 'bindings.json')) || existsSync(join(dir, 'token.json'))
}

function resolveDefaultDirs(ctx, c) {
  const isKoishi = isKoishiContext(ctx)
  const koishiBase = typeof ctx?.baseDir === 'string' && ctx.baseDir ? ctx.baseDir : ''
  const dataDir =
    typeof c.dataDir === 'string' && c.dataDir.trim()
      ? c.dataDir.trim()
      : isKoishi && koishiBase
        ? join(koishiBase, 'data', 'arknights-garrison')
        : join(homedir(), '.dsh', 'arknights-garrison')

  let sklandDir
  if (typeof c.sklandDir === 'string' && c.sklandDir.trim()) {
    sklandDir = c.sklandDir.trim()
  } else if (!isKoishi) {
    sklandDir = defaultSklandDir()
  } else {
    const koishiSklandDir = join(dataDir, 'skland')
    const sharedDsh = defaultSklandDir()
    // 若 Koishi 持久化目录里已有绑定文件，始终优先固定使用它，避免后续安装 DSH 时目录漂移
    if (hasSklandCredFiles(koishiSklandDir)) sklandDir = koishiSklandDir
    else if (hasSklandCredFiles(sharedDsh)) sklandDir = sharedDsh
    else sklandDir = koishiSklandDir
  }
  return { dataDir, sklandDir }
}

function resolveConfig(ctx, config) {
  const c = config && typeof config === 'object' ? config : {}
  const { dataDir, sklandDir } = resolveDefaultDirs(ctx, c)
  const publicBaseUrl =
    typeof c.publicBaseUrl === 'string' ? c.publicBaseUrl.trim().replace(/\/+$/, '') : ''
  const commandConfig =
    c.qqCommand && typeof c.qqCommand === 'object' && !Array.isArray(c.qqCommand) ? c.qqCommand : {}
  const logConfig =
    c.log && typeof c.log === 'object' && !Array.isArray(c.log) ? c.log : {}
  const aliases = Array.isArray(c.commandAliases)
    ? c.commandAliases.map((s) => String(s ?? '').trim()).filter(Boolean)
    : ['卫戍战绩', 'garrison']

  return {
    sklandDir,
    dataDir,
    chromePath: typeof c.chromePath === 'string' ? c.chromePath.trim() : '',
    publicBaseUrl,
    oneBotConfig: typeof c.oneBotConfig === 'string' ? c.oneBotConfig.trim() : '',
    commandName:
      typeof c.commandName === 'string' && c.commandName.trim() ? c.commandName.trim() : '查询战绩',
    commandAliases: aliases,
    defaultLimit: normalizeLimit(c.defaultLimit ?? 6),
    preferPuppeteer: !isFalse(c.preferPuppeteer),
    showTraceOnError: !isFalse(c.showTraceOnError),
    log: {
      level: normalizeLogLevel(logConfig.level ?? c.logLevel, 'info'),
      fileEnabled: !isFalse(logConfig.fileEnabled),
      dir: typeof logConfig.dir === 'string' ? logConfig.dir.trim() : '',
      retentionDays: Math.max(1, Math.min(365, Math.round(Number(logConfig.retentionDays) || 14))),
    },
    qqCommand: {
      enabled: isTrue(commandConfig.enabled),
      accountId: commandConfig.accountId == null ? '' : String(commandConfig.accountId).trim(),
      wsUrl: typeof commandConfig.wsUrl === 'string' ? commandConfig.wsUrl.trim() : '',
      accessToken: typeof commandConfig.accessToken === 'string' ? commandConfig.accessToken : '',
      command: typeof commandConfig.command === 'string' ? commandConfig.command.trim() : '',
    },
    fetchImpl: typeof c.fetchImpl === 'function' ? c.fetchImpl : globalThis.fetch,
  }
}

function normalizeMode(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (['single', 's', '单人', '单人模式'].includes(text)) return 'single'
  if (['multi', 'm', '多人', '联机', '联机模式', '多人模式'].includes(text)) return 'multi'
  return 'all'
}

function normalizeLimit(value, fallback = 6) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(10, Math.round(n)))
}

function isFalse(value) {
  return value === false || value === 'false' || value === 0 || value === '0'
}

function isTrue(value) {
  return value === true || value === 'true' || value === 1 || value === '1'
}

function isExpiredTokenError(error) {
  return error instanceof SklandError && /鹰角通行证登录失败|凭证可能过期/.test(error.message)
}

async function loadResourceList(client, { dataDir, refresh, logger }) {
  const file = join(dataDir, 'cache', 'garrison-resource.json')
  if (!refresh) {
    try {
      const cached = JSON.parse(await readFile(file, 'utf8'))
      if (
        Array.isArray(cached?.resources) &&
        cached.resources.length &&
        Date.now() - Number(cached.at || 0) < RESOURCE_TTL_MS
      ) {
        logger?.debug?.('命中卫戍协议资源本地缓存', {
          activities: cached.resources.length,
          ageSec: Math.round((Date.now() - Number(cached.at || 0)) / 1000),
        })
        return cached.resources
      }
    } catch {
      /* 没有缓存或缓存坏了，下面重新拉 */
    }
  }
  const resources = await client.getGarrisonResource()
  logger?.info?.('拉取最新卫戍协议资源成功', { activities: resources.length, refresh: Boolean(refresh) })
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ at: Date.now(), resources }))
  } catch (error) {
    logger?.warn?.('写入资源缓存失败（不影响本次查询）', { error })
  }
  return resources
}

function toolError(error) {
  if (error instanceof SklandError) return error.message
  return String(error?.message || error || '未知错误')
}

function pendingFile(dataDir) {
  return join(dataDir, 'pending-skland.json')
}

async function readPending(dataDir) {
  try {
    const raw = JSON.parse(await readFile(pendingFile(dataDir), 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

async function writePending(dataDir, map) {
  const file = pendingFile(dataDir)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`
  await writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 })
  await rename(tmp, file)
}

function siteOrigin(ctx, cfg) {
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl
  try {
    const origin = typeof ctx?.webServer?.getOrigin === 'function' ? ctx.webServer.getOrigin() : ''
    if (origin) return String(origin).replace(/\/+$/, '')
  } catch {
    /* 还没 listen 或拿不到就返回空 */
  }
  return ''
}

function fileUrl(origin, fileName) {
  if (!origin || !fileName) return ''
  return `${origin}${IMAGE_ROUTE_PREFIX}/${encodeURIComponent(fileName)}`
}

/**
 * 把扫码结果写进 bindings.json[qq] 或发二维码让用户扫。
 * @returns {Promise<{kind:'bound', token:string} | {kind:'guide', value:object}>}
 */
async function handleBinding({
  cfg,
  ctx,
  qq,
  qqSession,
  origin,
  reason = 'none',
  forceNew = false,
  skipAttachments = false,
  commandLabel = '查询战绩',
  logger,
}) {
  const log = logger?.child ? logger.child('binding') : logger
  const { dataDir, sklandDir } = cfg
  const store = await readPending(dataDir)
  const now = Date.now()
  let entry = forceNew ? undefined : store[qq]
  if (entry && (!entry.scanId || !entry.scanUrl)) entry = undefined
  if (entry && now - Number(entry.createdAt || 0) > PENDING_TTL_MS) {
    log?.info?.('旧扫码会话超过 15 分钟有效期，已清理', { userKey: qq })
    delete store[qq]
    await writePending(dataDir, store)
    entry = undefined
  }

  const staleQr = entry ? now - Number(entry.createdAt || 0) > QR_REFRESH_MS : false
  const dropEntry = async () => {
    delete store[qq]
    await writePending(dataDir, store)
    entry = undefined
  }

  let note = ''
  if (entry?.scanId) {
    let status = null
    try {
      status = await fetchScanStatus(entry.scanId, { fetchImpl: cfg.fetchImpl, logger: log })
    } catch (error) {
      log?.warn?.('查询鹰角扫码状态失败', { userKey: qq, error })
      status = null
    }
    if (!status) {
      if (staleQr) {
        await dropEntry()
        note = '刚才查扫码状态没连上，旧二维码也超时了，已换一张新的。'
      } else {
        note = `刚才查扫码状态没连上，先用这张二维码；确认后再发「${commandLabel}」。`
      }
    } else if (status.status === 0) {
      const token = await exchangeScanToken(status.scanCode, { fetchImpl: cfg.fetchImpl, logger: log })
      saveSklandBinding({ sklandDir, qq, token })
      delete store[qq]
      await writePending(dataDir, store)
      log?.info?.('扫码绑定完成并写入 bindings.json', { userKey: qq, sklandDir })
      return { kind: 'bound', token }
    } else if (status.status === 102) {
      await dropEntry()
      note = '上一张二维码失效了，已换一张新的。'
    } else if (status.status === 101) {
      note = `二维码已经扫到了，等手机上点确认；确认后再发「${commandLabel}」。`
    } else if (status.status === 100) {
      if (staleQr) {
        await dropEntry()
        note = '上一张二维码超时了，已换一张新的。'
      } else {
        note = `二维码还没扫，直接扫这张就行；扫完在手机上确认后再发「${commandLabel}」。`
      }
    } else if (staleQr) {
      await dropEntry()
      note = `扫码状态没拿到（${status.msg || `状态 ${status.status}`}），旧二维码也超时了，已换一张新的。`
    } else {
      note = `扫码状态没拿到（${status.msg || `状态 ${status.status}`}）；先扫这张，确认后再发「${commandLabel}」。`
    }
  }

  if (!entry?.scanId) {
    const scan = await createScanLogin({ fetchImpl: cfg.fetchImpl, logger: log })
    const qr = await writeQrGif(scan.scanUrl, join(dataDir, 'qr'), { cellSize: 10, margin: 4 })
    entry = {
      scanId: scan.scanId,
      scanUrl: scan.scanUrl,
      createdAt: Date.now(),
      qrName: qr.name,
    }
    store[qq] = entry
    await writePending(dataDir, store)
    log?.info?.('生成新扫码绑定二维码', { userKey: qq, qrName: qr.name, reason })
  } else {
    const current = join(dataDir, 'qr', entry.qrName || '')
    if (!entry.qrName || !existsSync(current)) {
      const qr = await writeQrGif(entry.scanUrl, join(dataDir, 'qr'), { cellSize: 10, margin: 4 })
      entry.qrName = qr.name
      store[qq] = entry
      await writePending(dataDir, store)
      log?.info?.('补生成本地二维码图片文件', { userKey: qq, qrName: qr.name })
    }
  }

  const qrPath = join(dataDir, 'qr', entry.qrName)
  const qrUrl = fileUrl(origin, entry.qrName)
  const lines = [
    `账号 ${qq} ${reason === 'expired' ? '的森空岛登录凭证过期了，需要重新扫码绑定' : '还没有绑定森空岛账号'}。${note ? `\n${note}` : ''}`,
    '',
    '扫码步骤：',
    '1. 用森空岛 App 的「扫一扫」扫下面的二维码；',
    '2. 在手机上确认登录；',
    `3. 确认后，再发一次「${commandLabel}」，就会自动完成绑定并查最新战绩。`,
    `二维码如果超时了，再发一次「${commandLabel}」会自动换一张新码。`,
    '',
  ]
  if (qrUrl) lines.push(`二维码链接：${qrUrl}`)

  let qqPush = null
  if (qqSession) {
    if (!qrUrl) {
      lines.push('图片没有生成可访问的地址，先把扫码步骤告诉对方，稍后再试。')
    } else {
      try {
        const pushed = await pushImageToOneBot({
          accountId: qqSession.accountId,
          identity: qqSession.identity,
          imageUrl: qrUrl,
          configPath: cfg.oneBotConfig,
          fetchImpl: cfg.fetchImpl,
          logger: log,
        })
        qqPush = { ok: true, ...pushed }
        lines.push('二维码已经由工具直接发到当前 QQ。回复文字说明扫码步骤就行，不要重复写 [[img:...]]。')
      } catch (error) {
        qqPush = { ok: false, error: String(error?.message || error) }
        log?.warn?.('通过 OneBot 推送绑定二维码失败，降级为 [[img:...]]', { userKey: qq, error })
        lines.push(`工具没直接把二维码发到 QQ（${qqPush.error}）；请在回复里原样带上这一行：`)
        lines.push(`[[img:${qrUrl}]]`)
      }
    }
  } else {
    lines.push('（如果当前会话已展示二维码图片，直接扫码即可。）')
  }

  const attachments = skipAttachments ? { ok: false, skipped: true } : await saveImageFile(ctx, qrPath)
  const value = {
    ok: true,
    needBinding: true,
    qq,
    bindingReason: reason,
    bindingNote: note || undefined,
    qrUrl: qrUrl || undefined,
    qrPath,
    traceId: logger?.traceId,
    summary: lines.join('\n'),
  }
  if (attachments.ok) value.attachments = attachments.refs
  if (qqPush) value.qqPush = qqPush
  return { kind: 'guide', value }
}

function createImageHandler(getDataDir, logger) {
  const httpLog = logger?.child ? logger.child('http.file') : logger
  return (req, res) => {
    const sendText = (status, text) => {
      const body = Buffer.from(text, 'utf8')
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(body.length),
      })
      res.end(body)
    }
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        httpLog?.warn?.('拒绝非 GET/HEAD 图片请求', { method: req.method })
        return sendText(405, 'Method Not Allowed')
      }
      const pathname = new URL(req.url || '/', 'http://localhost').pathname
      if (!pathname.startsWith(`${IMAGE_ROUTE_PREFIX}/`)) return sendText(404, 'Not Found')
      let fileName = ''
      try {
        fileName = decodeURIComponent(pathname.slice(IMAGE_ROUTE_PREFIX.length + 1))
      } catch {
        return sendText(404, 'Not Found')
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(fileName)) return sendText(404, 'Not Found')
      const mime =
        { '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }[
          extname(fileName).toLowerCase()
        ]
      if (!mime) return sendText(404, 'Not Found')
      for (const sub of ['out', 'qr']) {
        const file = join(getDataDir(), sub, fileName)
        let stat
        try {
          stat = statSync(file)
        } catch {
          continue
        }
        if (!stat.isFile()) continue
        const data = readFileSync(file)
        res.writeHead(200, {
          'content-type': mime,
          'content-length': String(data.length),
          'cache-control': 'no-store',
        })
        if (req.method === 'HEAD') res.end()
        else res.end(data)
        httpLog?.debug?.('响应静态图片请求', { fileName, sub, bytes: data.length })
        return
      }
      httpLog?.debug?.('图片文件不存在', { fileName })
      return sendText(404, 'Not Found')
    } catch (error) {
      httpLog?.error?.('静态图片路由异常', { error })
      try {
        return sendText(500, 'Internal Server Error')
      } catch {
        /* 响应已经坏了 */
      }
    }
  }
}

export const TOOL_PARAMETERS = {
  qq: {
    type: 'string',
    description:
      '网页里指定要查哪个 QQ 的森空岛绑定（对应森空岛签到插件的 bindings.json）；在 QQ 里不用传，会自动用发消息的 QQ。',
  },
  uid: {
    type: 'string',
    description: '要查的明日方舟角色 UID；不传就用该凭证绑定列表里的第一个角色。',
  },
  limit: {
    type: 'number',
    description: '图里展示最近多少场（1–10），默认 6。',
  },
  mode: {
    type: 'string',
    description: '按对局类型筛选：all（默认）、single（单人）、multi（多人/联机）。',
  },
  activityId: {
    type: 'string',
    description: '卫戍协议活动 ID 或版本 ID；不传就用资源列表里最新的活动。',
  },
  render: {
    type: 'boolean',
    description: '是否渲染图片，默认 true；传 false 只返回文字摘要。',
  },
  refresh: {
    type: 'boolean',
    description: '忽略本地缓存，重新拉取卫戍协议资源（默认缓存 6 小时）。',
  },
}

function buildSatoriImage(filePath, mime) {
  const data = readFileSync(filePath)
  const h = satoriElementMod?.h || satoriElementMod?.default
  if (h && typeof h.image === 'function') {
    return h.image(data, mime)
  }
  return `<img src="data:${mime};base64,${data.toString('base64')}"/>`
}

function koishiUserKey(session) {
  const uid = String(session?.userId ?? '').trim()
  if (!uid) return ''
  const platform = String(session?.platform ?? '').trim().toLowerCase()
  if (!platform || ['onebot', 'qq', 'red', 'chronocat', 'sandbox'].includes(platform)) {
    return uid
  }
  return `${platform}:${uid}`
}

function formatKoishiCaption(result) {
  const parts = []
  parts.push(
    `${result.nickName || '卫戍协议战绩'}${result.uid ? `（UID ${result.uid}）` : ''}`,
  )
  if (result.season) parts.push(String(result.season))
  if (Number.isFinite(Number(result.shownCount))) {
    parts.push(`最近 ${result.shownCount} 场 ${result.wins ?? 0} 胜 ${result.losses ?? 0} 负`)
  }
  return parts.join(' · ')
}

function formatKoishiBindingMessage(result, commandName) {
  const lines = [
    result.bindingReason === 'expired'
      ? '森空岛登录凭证已过期，请重新扫码绑定。'
      : '你还没有绑定森空岛账号，请先扫码绑定。',
  ]
  if (result.bindingNote) lines.push(String(result.bindingNote))
  lines.push(
    `1. 用森空岛 App「扫一扫」扫描上方二维码并在手机上确认；`,
    `2. 确认后再发送「${commandName}」，即会自动绑定并查询战绩（超时重发会自动换新码）。`,
  )
  return lines.join('\n')
}

async function loadDefineTool() {
  const syncMod = tryRequire('@deepseek-ai/dsh-tools')
  if (typeof syncMod?.defineTool === 'function') return syncMod.defineTool
  try {
    const asyncMod = await import('@deepseek-ai/dsh-tools')
    if (typeof asyncMod?.defineTool === 'function') return asyncMod.defineTool
  } catch {
    /* 非 DSH 宿主 */
  }
  return null
}

/** @param {any} ctx @param {any} config */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(ctx, config)
  const logger = createPluginLogger({
    ctx,
    dataDir: cfg.dataDir,
    level: cfg.log.level,
    fileEnabled: cfg.log.fileEnabled,
    logDir: cfg.log.dir,
    retentionDays: cfg.log.retentionDays,
  })

  const koishiHost = isKoishiContext(ctx)
  const dshHost = Boolean(ctx?.tools || ctx?.webServer || ctx?.systemPrompt)
  logger.info('插件初始化完成', {
    host: koishiHost && dshHost ? 'koishi+dsh' : koishiHost ? 'koishi' : dshHost ? 'dsh' : 'standalone',
    puppeteerAvailable: Boolean(ctx?.puppeteer && typeof ctx.puppeteer.page === 'function'),
    preferPuppeteer: cfg.preferPuppeteer,
    dataDir: cfg.dataDir,
    sklandDir: cfg.sklandDir,
    logDir: logger.logDir || '(disabled)',
    logLevel: logger.level,
  })

  async function runQuery(args = {}, runtime = {}) {
    const source = runtime.source || 'query'
    const exec = runtime.exec
    const qqSession = exec ? currentQqFromExec(exec) : null
    const trace = logger.startTrace(source, {
      userKey: qqSession?.qq || (args?.qq ? String(args.qq) : undefined),
      uid: args?.uid ? String(args.uid) : undefined,
      mode: args?.mode || 'all',
      limit: args?.limit,
      render: !isFalse(args?.render),
      refresh: isTrue(args?.refresh),
    })
    const tStart = Date.now()
    try {
      const sklandDir = cfg.sklandDir
      const dataDir = cfg.dataDir
      if (qqSession && !qqSession.qq) {
        throw new SklandError('没识别出发消息人的 QQ 号，稍后再试一次')
      }
      const qqArg = args?.qq == null ? '' : String(args.qq).trim()
      const uidArg = args?.uid == null ? '' : String(args.uid).trim()
      const activityArg = args?.activityId == null ? '' : String(args.activityId).trim()
      const mode = normalizeMode(args?.mode)
      const limit = normalizeLimit(args?.limit, cfg.defaultLimit)
      const withImage = !isFalse(args?.render)
      const refresh = isTrue(args?.refresh)
      const skipAttachments = Boolean(runtime.skipAttachments)
      const commandLabel = runtime.commandLabel || cfg.commandName || '查询战绩'

      // QQ 会话内以发言人 QQ 为准；其它场合才用参数里的 qq / 默认凭证。
      const chosenQq = qqSession ? qqSession.qq : qqArg
      let token
      if (chosenQq) {
        const stored = findSklandToken({ sklandDir, qq: chosenQq })
        if (stored) {
          token = stored
          trace.debug('命中本地森空岛绑定凭证', { userKey: chosenQq })
        } else {
          trace.info('账号尚未绑定森空岛，进入扫码绑定流程', { userKey: chosenQq })
          const outcome = await handleBinding({
            cfg,
            ctx,
            qq: chosenQq,
            qqSession,
            origin: siteOrigin(ctx, cfg),
            skipAttachments,
            commandLabel,
            logger: trace,
          })
          if (outcome.kind === 'guide') {
            trace.info('返回扫码绑定引导', { durationMs: Date.now() - tStart, userKey: chosenQq })
            return outcome.value
          }
          token = {
            token: outcome.token,
            qq: chosenQq,
            file: join(sklandDir, 'bindings.json'),
          }
        }
      } else {
        token = loadSklandToken({ sklandDir })
      }

      let activeToken = token
      let client = new SklandClient(activeToken.token, { fetchImpl: cfg.fetchImpl, logger: trace })
      if (chosenQq) {
        try {
          // 先验证一遍通行证 token；过期了就走重新扫码绑定。
          await client.ensureAuth()
        } catch (error) {
          if (!isExpiredTokenError(error)) throw error
          trace.warn('森空岛通行证已过期，触发重新扫码绑定', { userKey: chosenQq })
          const outcome = await handleBinding({
            cfg,
            ctx,
            qq: chosenQq,
            qqSession,
            origin: siteOrigin(ctx, cfg),
            reason: 'expired',
            skipAttachments,
            commandLabel,
            logger: trace,
          })
          if (outcome.kind === 'guide') {
            trace.info('返回过期重绑二维码引导', { durationMs: Date.now() - tStart, userKey: chosenQq })
            return outcome.value
          }
          activeToken = {
            token: outcome.token,
            qq: chosenQq,
            file: join(sklandDir, 'bindings.json'),
          }
          client = new SklandClient(activeToken.token, { fetchImpl: cfg.fetchImpl, logger: trace })
        }
      }
      const displayQQ = chosenQq || activeToken.qq || ''

      let uid = uidArg
      let bindingOfficial
      if (!uid) {
        const binding = await trace.step('skland.binding', '获取明日方舟角色绑定', () =>
          client.getArknightsBinding(),
        )
        uid = binding.uid
        bindingOfficial = binding.isOfficial
      }

      const resources = await loadResourceList(client, { dataDir, refresh, logger: trace })
      const apiActivity = pickActivity(resources, activityArg || undefined)
      const apiActivityId = String(apiActivity?.versionInfo?.activityId || '')
      if (!apiActivityId) {
        throw new SklandError('卫戍协议资源里没有可用的活动 ID')
      }

      const info = await trace.step(
        'skland.garrison',
        '拉取卫戍协议战绩数据',
        () => client.getGarrisonInfo(uid, apiActivityId),
        { uid, activityId: apiActivityId },
      )
      const model = buildGarrisonModel({
        info,
        resources,
        activityId: activityArg || undefined,
        limit,
        mode,
        qq: displayQQ,
        uid,
        isOfficial: bindingOfficial,
      })

      const lines = []
      if (withImage) {
        const puppeteerSvc = cfg.preferPuppeteer && ctx?.puppeteer ? ctx.puppeteer : null
        const rendered = await renderGarrisonPng({
          model,
          dataDir,
          chromePath: cfg.chromePath || undefined,
          puppeteer: puppeteerSvc,
          fetchImpl: cfg.fetchImpl,
          logger: trace,
        })

        const attachments = skipAttachments
          ? { ok: false, skipped: true }
          : await saveImageFile(ctx, rendered.pngPath)
        const origin = siteOrigin(ctx, cfg)
        const imageUrl = fileUrl(origin, basename(rendered.pngPath))

        let qqPush = null
        if (qqSession) {
          if (imageUrl) {
            try {
              qqPush = {
                ok: true,
                ...(await pushImageToOneBot({
                  accountId: qqSession.accountId,
                  identity: qqSession.identity,
                  imageUrl,
                  configPath: cfg.oneBotConfig,
                  fetchImpl: cfg.fetchImpl,
                  logger: trace,
                })),
              }
            } catch (error) {
              qqPush = { ok: false, error: String(error?.message || error) }
              trace.warn('OneBot 主动推图失败，改用 [[img:...]] 兜底', { error })
            }
          } else {
            qqPush = { ok: false, error: '没有生成可访问的图片地址' }
          }
        }

        lines.push(
          `${model.player.name} 的卫戍协议战绩图已生成（UID ${model.player.uid || uid}，${model.season.name}）。`,
          `图片文件：${rendered.pngPath}`,
        )
        if (qqSession) {
          if (qqPush?.ok) {
            lines.push('图已经由工具直接发到当前 QQ 会话；回复文字总结就行，不用再写图片标记。')
          } else if (imageUrl) {
            lines.push(`工具没直接把图发到 QQ（${qqPush?.error || '未知原因'}）；请在回复末尾原样带上这一行：`)
            lines.push(`[[img:${imageUrl}]]`)
          } else {
            lines.push('没有生成可访问的图片地址，图发不出去。')
          }
        } else {
          lines.push('图片已作为附件显示在对话里，直接给用户看就行。')
        }
        if (!attachments.ok && !attachments.skipped) {
          lines.push(`（图片附件没有送进对话：${attachments.error}；本地文件仍在 ${rendered.pngPath}）`)
        }
        lines.push('')
        lines.push(formatGarrisonSummary(model))
        lines.push('')
        lines.push('按图里的数据回答；不要提 token 或凭证内容。')

        const value = {
          ok: true,
          traceId: trace.traceId,
          renderEngine: rendered.engine,
          qq: displayQQ || undefined,
          uid: model.player.uid || uid,
          nickName: model.player.name,
          activityId: model.season.activityId,
          season: model.season.name,
          shownCount: model.shownCount,
          wins: model.shownWins,
          losses: model.shownLosses,
          pngPath: rendered.pngPath,
          htmlPath: rendered.htmlPath,
          width: rendered.width,
          height: rendered.height,
          summary: lines.join('\n'),
        }
        if (imageUrl) value.imageUrl = imageUrl
        if (attachments.ok) value.attachments = attachments.refs
        if (qqPush) value.qqPush = qqPush
        trace.info('战绩查询与出图完成', {
          durationMs: Date.now() - tStart,
          uid: value.uid,
          nickName: value.nickName,
          shownCount: value.shownCount,
          engine: rendered.engine,
        })
        return value
      }

      lines.push(
        `${model.player.name} 的卫戍协议战绩（UID ${model.player.uid || uid}，${model.season.name}，文字版）：`,
        '',
        formatGarrisonSummary(model),
      )
      trace.info('文字版战绩查询完成', {
        durationMs: Date.now() - tStart,
        uid: model.player.uid || uid,
        shownCount: model.shownCount,
      })
      return {
        ok: true,
        traceId: trace.traceId,
        qq: displayQQ || undefined,
        uid: model.player.uid || uid,
        nickName: model.player.name,
        activityId: model.season.activityId,
        season: model.season.name,
        shownCount: model.shownCount,
        wins: model.shownWins,
        losses: model.shownLosses,
        summary: lines.join('\n'),
      }
    } catch (error) {
      trace.error('战绩查询流程失败', { durationMs: Date.now() - tStart, error })
      return { ok: false, traceId: trace.traceId, error: toolError(error) }
    }
  }

  // ---------- Koishi 宿主接入 ----------
  if (koishiHost) {
    const inFlight = new Set()
    const cmdName = cfg.commandName
    const mainCmd = ctx
      .command(`${cmdName} [mode:string]`, '查询明日方舟「卫戍协议」战绩并生成长图')
      .option('limit', '-l <count:number> 展示最近几场（1-10）')
      .option('mode', '-m <mode:string> 筛选模式：all / single / multi（或 单人 / 联机）')
      .option('uid', '-u <uid:string> 指定明日方舟 UID')
      .option('activityId', '-a <id:string> 指定卫戍协议活动或版本 ID')
      .option('text', '-t 仅返回文字摘要（不渲染图片）')
      .option('refresh', '-r 忽略资源缓存重新拉取')

    for (const alias of cfg.commandAliases) {
      if (alias && alias !== cmdName) mainCmd.alias(alias)
    }

    mainCmd.action(async ({ session, options }, modePositional) => {
      const userKey = koishiUserKey(session)
      if (!userKey) return '未能识别当前用户身份，请稍后再试。'
      if (inFlight.has(userKey)) {
        logger.debug('跳过并发重复查询', { userKey, platform: session?.platform })
        return '正在为你查询卫戍协议战绩，请稍候片刻…'
      }
      inFlight.add(userKey)
      try {
        const result = await runQuery(
          {
            qq: userKey,
            uid: options?.uid,
            limit: options?.limit,
            mode: options?.mode || modePositional || 'all',
            activityId: options?.activityId,
            render: !options?.text,
            refresh: Boolean(options?.refresh),
          },
          {
            source: `koishi.${session?.platform || 'cmd'}`,
            skipAttachments: true,
            commandLabel: cmdName,
          },
        )
        if (!result.ok) {
          const suffix = cfg.showTraceOnError && result.traceId ? `\n（排查编号：${result.traceId}）` : ''
          return `卫戍协议战绩查询失败：${result.error || '未知错误'}${suffix}`
        }
        if (result.needBinding) {
          const text = formatKoishiBindingMessage(result, cmdName)
          if (result.qrPath && existsSync(result.qrPath)) {
            return [buildSatoriImage(result.qrPath, 'image/gif'), '\n', text]
          }
          return text
        }
        if (result.pngPath && existsSync(result.pngPath)) {
          return [buildSatoriImage(result.pngPath, 'image/png'), '\n', formatKoishiCaption(result)]
        }
        return result.summary || formatKoishiCaption(result)
      } catch (error) {
        logger.error('Koishi 主指令执行未捕获异常', { userKey, error })
        return `查询战绩时出现异常：${toolError(error)}`
      } finally {
        inFlight.delete(userKey)
      }
    })

    ctx
      .command(`${cmdName}.绑定`, '绑定或重新扫码绑定森空岛账号')
      .alias('绑定森空岛')
      .option('force', '-f 强制刷新二维码重新绑定')
      .action(async ({ session, options }) => {
        const userKey = koishiUserKey(session)
        if (!userKey) return '未能识别当前用户身份，请稍后再试。'
        const trace = logger.startTrace('koishi.bind', { userKey, force: Boolean(options?.force) })
        try {
          if (!options?.force && findSklandToken({ sklandDir: cfg.sklandDir, qq: userKey })) {
            trace.info('账号已存在绑定凭证', { userKey })
            return `你的账号已绑定森空岛，直接发送「${cmdName}」即可查战绩；如需换绑请发送「绑定森空岛 -f」。`
          }
          const outcome = await handleBinding({
            cfg,
            ctx,
            qq: userKey,
            qqSession: null,
            origin: '',
            forceNew: Boolean(options?.force),
            skipAttachments: true,
            commandLabel: cmdName,
            logger: trace,
          })
          if (outcome.kind === 'bound') {
            return `森空岛绑定成功！现在发送「${cmdName}」即可查看卫戍协议战绩。`
          }
          const res = outcome.value
          const text = formatKoishiBindingMessage(res, cmdName)
          if (res.qrPath && existsSync(res.qrPath)) {
            return [buildSatoriImage(res.qrPath, 'image/gif'), '\n', text]
          }
          return text
        } catch (error) {
          trace.error('Koishi 绑定指令失败', { userKey, error })
          const suffix = cfg.showTraceOnError ? `\n（排查编号：${trace.traceId}）` : ''
          return `森空岛绑定失败：${toolError(error)}${suffix}`
        }
      })

    ctx
      .command(`${cmdName}.解绑`, '解除当前账号的森空岛本地绑定')
      .alias('解绑森空岛')
      .action(async ({ session }) => {
        const userKey = koishiUserKey(session)
        if (!userKey) return '未能识别当前用户身份，请稍后再试。'
        const trace = logger.startTrace('koishi.unbind', { userKey })
        try {
          const { removed } = removeSklandBinding({ sklandDir: cfg.sklandDir, qq: userKey })
          const pending = await readPending(cfg.dataDir)
          if (pending[userKey]) {
            delete pending[userKey]
            await writePending(cfg.dataDir, pending)
          }
          trace.info('执行解绑操作', { userKey, removed })
          return removed ? '已解除当前账号的森空岛绑定。' : '当前账号还没有绑定森空岛。'
        } catch (error) {
          trace.error('Koishi 解绑指令失败', { userKey, error })
          const suffix = cfg.showTraceOnError ? `\n（排查编号：${trace.traceId}）` : ''
          return `解绑失败：${toolError(error)}${suffix}`
        }
      })

    logger.info('Koishi 指令注册完成', {
      command: cmdName,
      aliases: cfg.commandAliases,
    })
  }

  // ---------- DSH 宿主接入 ----------
  const toolSpec = {
    name: 'arknights_garrison',
    description:
      '查询明日方舟「卫戍协议」战绩（森空岛数据）并渲染成一张战绩长图。收到指令「查询战绩」或问卫戍协议战绩时用；在 QQ 私聊或群里 @ 机器人时，会自动按发消息的 QQ 查绑定（没绑会返回扫码二维码，由工具直接发到 QQ 或给出 [[img:...]] 标记）。',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const v = value && typeof value === 'object' ? value : {}
        if (!v.ok) return [{ type: 'text', text: `卫戍协议战绩查询失败：${v.error || '未知错误'}` }]
        const blocks = [{ type: 'text', text: String(v.summary || '') }]
        for (const attachment of Array.isArray(v.attachments) ? v.attachments : []) {
          blocks.push({ type: 'image', attachment })
        }
        return blocks
      },
    },
    execute(args = {}, exec) {
      return runQuery(args, { source: 'dsh.tool', exec })
    },
  }

  const registerEffect = (fn, label) => {
    if (typeof ctx?.effect === 'function') return ctx.effect(fn, label)
    const dispose = fn()
    if (typeof dispose === 'function' && typeof ctx?.on === 'function') {
      ctx.on('dispose', dispose)
    }
    return dispose
  }

  if (ctx?.tools && typeof ctx.tools.register === 'function') {
    registerEffect(() => {
      let disposed = false
      let unregister = null
      const syncMod = tryRequire('@deepseek-ai/dsh-tools')
      if (typeof syncMod?.defineTool === 'function') {
        unregister = ctx.tools.register(syncMod.defineTool(toolSpec))
        logger.info('DSH 工具注册完成（同步）', { tool: toolSpec.name })
      } else {
        void loadDefineTool().then((defineTool) => {
          if (disposed) return
          const tool = defineTool ? defineTool(toolSpec) : toolSpec
          unregister = ctx.tools.register(tool)
          logger.info('DSH 工具注册完成（异步）', { tool: toolSpec.name, usedDefineTool: Boolean(defineTool) })
        })
      }
      return () => {
        disposed = true
        if (typeof unregister === 'function') unregister()
      }
    }, 'arknights-garrison/tools')
  }

  if (ctx?.webServer && typeof ctx.webServer.register === 'function') {
    registerEffect(
      () =>
        ctx.webServer.register({
          kind: 'prefix',
          path: IMAGE_ROUTE_PREFIX,
          handler: createImageHandler(() => cfg.dataDir, logger),
        }),
      'arknights-garrison/http',
    )
  }

  if (cfg.qqCommand.enabled) {
    registerEffect(() => {
      const bot = startQqCommandBot({
        cfg,
        execute: (args) =>
          runQuery(args, {
            source: 'dsh.qqCommand',
            skipAttachments: true,
            commandLabel: cfg.qqCommand.command || cfg.commandName,
          }),
        logger,
      })
      return () => bot.stop()
    }, 'arknights-garrison/qq-command')
  }

  if (ctx?.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'dsh-arknights-garrison',
      order: 10360,
      text: SYSTEM_PROMPT,
    })
  }
}

async function saveImageFile(ctx, filePath) {
  try {
    const attachments = typeof ctx?.get === 'function' ? ctx.get('attachments') : undefined
    if (!attachments || typeof attachments.saveImages !== 'function') {
      return { ok: false, error: '宿主没有提供附件服务' }
    }
    const lower = String(filePath).toLowerCase()
    const mediaType =
      lower.endsWith('.gif')
        ? 'image/gif'
        : lower.endsWith('.jpg') || lower.endsWith('.jpeg')
          ? 'image/jpeg'
          : 'image/png'
    const refs = await attachments.saveImages([
      {
        data: readFileSync(filePath),
        mediaType,
        name: basename(filePath),
      },
    ])
    return { ok: true, refs: JSON.parse(JSON.stringify(refs)) }
  } catch (error) {
    return { ok: false, error: String(error?.message || error || '未知错误') }
  }
}

// dsh-arknights-garrison —— 明日方舟「卫戍协议」战绩查询
//
//   arknights_garrison  模型调用：读森空岛签到插件的凭证 → 查卫戍战绩 → 渲染 PNG 长图
//   QQ 私聊或群里 @ 机器人收到「查询战绩」时，按发消息的 QQ 找森空岛绑定；没绑定就发二维码引导扫码。
//
// 只 import node: 内置模块与同目录文件（本地 link 安装时裸包名解析不到宿主依赖）。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'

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

export const name = 'arknights-garrison'
export const inject = ['tools', 'systemPrompt', 'webServer']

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

/**
 * @param {any} config
 */
function resolveConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  const publicBaseUrl =
    typeof c.publicBaseUrl === 'string' ? c.publicBaseUrl.trim().replace(/\/+$/, '') : ''
  const commandConfig =
    c.qqCommand && typeof c.qqCommand === 'object' && !Array.isArray(c.qqCommand) ? c.qqCommand : {}
  return {
    sklandDir: typeof c.sklandDir === 'string' && c.sklandDir ? c.sklandDir : defaultSklandDir(),
    dataDir:
      typeof c.dataDir === 'string' && c.dataDir
        ? c.dataDir
        : join(homedir(), '.dsh', 'arknights-garrison'),
    chromePath: typeof c.chromePath === 'string' ? c.chromePath : '',
    publicBaseUrl,
    oneBotConfig: typeof c.oneBotConfig === 'string' ? c.oneBotConfig : '',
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
  if (['single', '单人', '单人模式'].includes(text)) return 'single'
  if (['multi', '多人', '联机', '联机模式', '多人模式'].includes(text)) return 'multi'
  return 'all'
}

function normalizeLimit(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 6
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

async function loadResourceList(client, { dataDir, refresh }) {
  const file = join(dataDir, 'cache', 'garrison-resource.json')
  if (!refresh) {
    try {
      const cached = JSON.parse(await readFile(file, 'utf8'))
      if (
        Array.isArray(cached?.resources) &&
        cached.resources.length &&
        Date.now() - Number(cached.at || 0) < RESOURCE_TTL_MS
      ) {
        return cached.resources
      }
    } catch {
      /* 没有缓存或缓存坏了，下面重新拉 */
    }
  }
  const resources = await client.getGarrisonResource()
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ at: Date.now(), resources }))
  } catch {
    /* 缓存写不进去不影响这次查询 */
  }
  return resources
}

function toolError(error) {
  if (error instanceof SklandError) return error.message
  const message = String(error?.message || error || '未知错误')
  return message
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
async function handleBinding({ cfg, ctx, qq, qqSession, origin, reason = 'none' }) {
  const { dataDir, sklandDir } = cfg
  const store = await readPending(dataDir)
  const now = Date.now()
  let entry = store[qq]
  if (entry && (!entry.scanId || !entry.scanUrl)) entry = undefined
  if (entry && now - Number(entry.createdAt || 0) > PENDING_TTL_MS) {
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
      status = await fetchScanStatus(entry.scanId, { fetchImpl: cfg.fetchImpl })
    } catch {
      status = null
    }
    if (!status) {
      if (staleQr) {
        await dropEntry()
        note = '刚才查扫码状态没连上，旧二维码也超时了，已换一张新的。'
      } else {
        note = '刚才查扫码状态没连上，先用这张二维码；确认后再发「查询战绩」。'
      }
    } else if (status.status === 0) {
      const token = await exchangeScanToken(status.scanCode, { fetchImpl: cfg.fetchImpl })
      saveSklandBinding({ sklandDir, qq, token })
      delete store[qq]
      await writePending(dataDir, store)
      return { kind: 'bound', token }
    } else if (status.status === 102) {
      await dropEntry()
      note = '上一张二维码失效了，已换一张新的。'
    } else if (status.status === 101) {
      note = '二维码已经扫到了，等手机上点确认；确认后再发「查询战绩」。'
    } else if (status.status === 100) {
      if (staleQr) {
        await dropEntry()
        note = '上一张二维码超时了，已换一张新的。'
      } else {
        note = '二维码还没扫，直接扫这张就行；扫完在手机上确认后再发「查询战绩」。'
      }
    } else if (staleQr) {
      await dropEntry()
      note = `扫码状态没拿到（${status.msg || `状态 ${status.status}`}），旧二维码也超时了，已换一张新的。`
    } else {
      note = `扫码状态没拿到（${status.msg || `状态 ${status.status}`}）；先扫这张，确认后再发「查询战绩」。`
    }
  }

  if (!entry?.scanId) {
    const scan = await createScanLogin({ fetchImpl: cfg.fetchImpl })
    const qr = await writeQrGif(scan.scanUrl, join(dataDir, 'qr'), { cellSize: 10, margin: 4 })
    entry = {
      scanId: scan.scanId,
      scanUrl: scan.scanUrl,
      createdAt: Date.now(),
      qrName: qr.name,
    }
    store[qq] = entry
    await writePending(dataDir, store)
  } else {
    const current = join(dataDir, 'qr', entry.qrName || '')
    if (!entry.qrName || !existsSync(current)) {
      const qr = await writeQrGif(entry.scanUrl, join(dataDir, 'qr'), { cellSize: 10, margin: 4 })
      entry.qrName = qr.name
      store[qq] = entry
      await writePending(dataDir, store)
    }
  }

  const qrPath = join(dataDir, 'qr', entry.qrName)
  const qrUrl = fileUrl(origin, entry.qrName)
  const lines = [
    `QQ ${qq} ${reason === 'expired' ? '的森空岛登录凭证过期了，需要重新扫码绑定' : '还没有绑定森空岛账号'}。${note ? `\n${note}` : ''}`,
    '',
    '扫码步骤：',
    '1. 用森空岛 App 的「扫一扫」扫下面的二维码；',
    '2. 在手机上确认登录；',
    '3. 确认后，在同一个 QQ 再发一次「查询战绩」，就会自动完成绑定并查最新战绩。',
    '二维码如果超时了，再发一次「查询战绩」会自动换一张新码。',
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
        })
        qqPush = { ok: true, ...pushed }
        lines.push('二维码已经由工具直接发到当前 QQ。回复文字说明扫码步骤就行，不要重复写 [[img:...]]。')
      } catch (error) {
        qqPush = { ok: false, error: String(error?.message || error) }
        lines.push(`工具没直接把二维码发到 QQ（${qqPush.error}）；请在回复里原样带上这一行：`)
        lines.push(`[[img:${qrUrl}]]`)
      }
    }
  } else {
    lines.push('（网页里图片会显示在上方预览里，直接扫码也行。）')
  }

  const attachments = await saveImageFile(ctx, qrPath)
  const value = {
    ok: true,
    needBinding: true,
    qq,
    bindingReason: reason,
    bindingNote: note || undefined,
    qrUrl: qrUrl || undefined,
    qrPath,
    summary: lines.join('\n'),
  }
  if (attachments.ok) value.attachments = attachments.refs
  if (qqPush) value.qqPush = qqPush
  return { kind: 'guide', value }
}

function createImageHandler(getDataDir) {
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
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(405, 'Method Not Allowed')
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
        return
      }
      return sendText(404, 'Not Found')
    } catch {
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

/** @param {any} ctx @param {any} config */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)

  const tool = defineTool({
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
    async execute(args = {}, exec) {
      try {
        const sklandDir = cfg.sklandDir
        const dataDir = cfg.dataDir
        const qqSession = currentQqFromExec(exec)
        if (qqSession && !qqSession.qq) {
          throw new SklandError('没识别出发消息人的 QQ 号，稍后再试一次')
        }
        const qqArg = args?.qq == null ? '' : String(args.qq).trim()
        const uidArg = args?.uid == null ? '' : String(args.uid).trim()
        const activityArg = args?.activityId == null ? '' : String(args.activityId).trim()
        const mode = normalizeMode(args?.mode)
        const limit = normalizeLimit(args?.limit)
        const withImage = !isFalse(args?.render)
        const refresh = isTrue(args?.refresh)

        // QQ 对话里以发言人 QQ 为准；其它场合才用参数里的 qq / 默认凭证。
        const chosenQq = qqSession ? qqSession.qq : qqArg
        let token
        if (chosenQq) {
          const stored = findSklandToken({ sklandDir, qq: chosenQq })
          if (stored) {
            token = stored
          } else {
            const outcome = await handleBinding({
              cfg,
              ctx,
              qq: chosenQq,
              qqSession,
              origin: siteOrigin(ctx, cfg),
            })
            if (outcome.kind === 'guide') return outcome.value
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
        let client = new SklandClient(activeToken.token, { fetchImpl: cfg.fetchImpl })
        if (chosenQq) {
          try {
            // 先验证一遍通行证 token；过期了就走重新扫码绑定。
            await client.ensureAuth()
          } catch (error) {
            if (!isExpiredTokenError(error)) throw error
            const outcome = await handleBinding({
              cfg,
              ctx,
              qq: chosenQq,
              qqSession,
              origin: siteOrigin(ctx, cfg),
              reason: 'expired',
            })
            if (outcome.kind === 'guide') return outcome.value
            activeToken = {
              token: outcome.token,
              qq: chosenQq,
              file: join(sklandDir, 'bindings.json'),
            }
            client = new SklandClient(activeToken.token, { fetchImpl: cfg.fetchImpl })
          }
        }
        const displayQQ = chosenQq || activeToken.qq || ''

        let uid = uidArg
        if (!uid) {
          const binding = await client.getArknightsBinding()
          uid = binding.uid
        }

        const resources = await loadResourceList(client, { dataDir, refresh })
        const apiActivity = pickActivity(resources, activityArg || undefined)
        const apiActivityId = String(apiActivity?.versionInfo?.activityId || '')
        if (!apiActivityId) {
          throw new SklandError('卫戍协议资源里没有可用的活动 ID')
        }

        const info = await client.getGarrisonInfo(uid, apiActivityId)
        const model = buildGarrisonModel({
          info,
          resources,
          activityId: activityArg || undefined,
          limit,
          mode,
          qq: displayQQ,
          uid,
        })

        const lines = []
        if (withImage) {
          const rendered = await renderGarrisonPng({
            info,
            resources,
            activityId: activityArg || undefined,
            limit,
            mode,
            qq: displayQQ,
            uid,
            dataDir,
            chromePath: cfg.chromePath || undefined,
            fetchImpl: cfg.fetchImpl,
          })

          const attachments = await saveImageFile(ctx, rendered.pngPath)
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
                  })),
                }
              } catch (error) {
                qqPush = { ok: false, error: String(error?.message || error) }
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
          if (!attachments.ok) {
            lines.push(`（图片附件没有送进对话：${attachments.error}；本地文件仍在 ${rendered.pngPath}）`)
          }
          lines.push('')
          lines.push(formatGarrisonSummary(model))
          lines.push('')
          lines.push('按图里的数据回答；不要提 token 或凭证内容。')

          const value = {
            ok: true,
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
          return value
        }

        lines.push(
          `${model.player.name} 的卫戍协议战绩（UID ${model.player.uid || uid}，${model.season.name}，文字版）：`,
          '',
          formatGarrisonSummary(model),
        )
        return {
          ok: true,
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
        return { ok: false, error: toolError(error) }
      }
    },
  })

  ctx.effect(() => ctx.tools.register(tool), 'arknights-garrison/tools')
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: IMAGE_ROUTE_PREFIX,
        handler: createImageHandler(() => cfg.dataDir),
      }),
    'arknights-garrison/http',
  )
  ctx.effect(() => {
    const bot = startQqCommandBot({
      cfg,
      execute: (args) => tool.execute(args, undefined),
      logger: console,
    })
    return () => bot.stop()
  }, 'arknights-garrison/qq-command')
  ctx.systemPrompt.section({
    name: 'dsh-arknights-garrison',
    order: 10360,
    text: SYSTEM_PROMPT,
  })
}

async function saveImageFile(ctx, filePath) {
  try {
    const attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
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

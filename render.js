// render.js — 把「卫戍协议」数据拼成战绩模板，用 Chromium 截成 PNG
//
// 只用 Node 内置模块：插件是以本地链接装进 profile 的，裸包解析不到宿主那层的依赖。
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants, existsSync, statSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { pickActivity } from './skland.js'
import { noopLogger } from './logger.js'

const execFileAsync = promisify(execFile)

export const CARD_WIDTH = 1200
const TZ_OFFSET_MS = 8 * 3600 * 1000
const IMAGE_TTL_MS = 30 * 24 * 3600 * 1000

const PROFESSION_LABELS = {
  PIONEER: '先锋', VANGUARD: '先锋',
  WARRIOR: '近卫', GUARD: '近卫',
  SNIPER: '狙击',
  CASTER: '术师',
  MEDIC: '医疗',
  SUPPORT: '辅助',
  TANK: '重装',
  SPECIAL: '特种', SPECIALIST: '特种',
}
const PROFESSION_CLASSES = {
  PIONEER: 'vanguard', VANGUARD: 'vanguard',
  WARRIOR: 'guard', GUARD: 'guard',
  SNIPER: 'sniper',
  CASTER: 'caster',
  MEDIC: 'medic',
  SUPPORT: 'support',
  TANK: 'tank',
  SPECIAL: 'specialist', SPECIALIST: 'specialist',
}

const SIDE_LABELS = { SINGLE: '单人', MULTI: '联机' }

// ---------- 小工具 ----------

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ))

const pad = (value) => String(value).padStart(2, '0')

function shanghaiParts(ms) {
  const date = new Date(ms + TZ_OFFSET_MS)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
  }
}

/** 秒级时间戳（或毫秒）→ 北京时间文本 */
export function formatDateTime(value, { withYear = false } = {}) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return '时间未知'
  const ms = num < 1e12 ? num * 1000 : num
  const p = shanghaiParts(ms)
  const year = withYear ? `${p.year}-` : ''
  return `${year}${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

export function formatNow() {
  return formatDateTime(Date.now(), { withYear: true })
}

const percent = (win, total) => (total > 0 ? Math.round((win / total) * 1000) / 10 : 0)
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)

// ---------- 数据 → 视图模型 ----------

const mapsByResource = new WeakMap()

// 资源字典有时是数组、有时是以 id 为键的对象，两种都吃。
function entriesOf(value) {
  if (Array.isArray(value)) {
    return value.map((item) => [String(item?.id), item]).filter(([id]) => Boolean(id))
  }
  if (value && typeof value === 'object') return Object.entries(value)
  return []
}

function resourceMaps(resource) {
  if (!resource || typeof resource !== 'object') return { bands: new Map(), bonds: new Map(), equips: new Map() }
  if (mapsByResource.has(resource)) return mapsByResource.get(resource)
  const toMap = (value) => new Map(entriesOf(value).map(([id, item]) => [String(item?.id || id), item]))
  const maps = {
    bands: toMap(resource.bandInfo),
    bonds: toMap(resource.bondInfo),
    equips: toMap(resource.equipInfo),
    chess: toMap(resource.chessInfo),
  }
  mapsByResource.set(resource, maps)
  return maps
}

const CHAR_AVATAR_BASE = 'https://web.hycdn.cn/arknights/game/assets/char_skin/avatar'
const PRTS_MEDIA_BASE = 'https://media.prts.wiki'

function prtsAvatarUrl(charName, suffix = '') {
  const clean = String(charName || '').trim().replace(/\s+/g, '_')
  if (!clean || clean === '?') return ''
  const fileName = `头像_${clean}${suffix}.png`
  const md5 = createHash('md5').update(fileName).digest('hex')
  return `${PRTS_MEDIA_BASE}/${md5[0]}/${md5.slice(0, 2)}/${encodeURIComponent(fileName)}`
}

function charAvatarUrls(charId, charName, evolvePhase) {
  const urls = []
  const id = String(charId || '').trim()
  if (id) {
    const phases = evolvePhase >= 2 ? ['#2', '#1'] : ['#1', '#2']
    for (const suffix of phases) {
      urls.push(`${CHAR_AVATAR_BASE}/${encodeURIComponent(`${id}${suffix}`)}.png`)
    }
  }
  const prtsSuffixes = evolvePhase >= 2 ? ['_2', ''] : ['', '_2']
  for (const suffix of prtsSuffixes) {
    const url = prtsAvatarUrl(charName, suffix)
    if (url) urls.push(url)
  }
  return urls
}

function mapSquadEntry(entry, maps) {
  const info = entry?.chessInfo || {}
  const profession = String(info.charProfession || '').toUpperCase()
  const equipId = entry?.equips?.[0]?.equipId
  const equip = equipId ? maps.equips.get(String(equipId)) : null
  const charId = String(entry?.charId || info.charId || '').trim()
  const charName = String(info.charName || entry?.charName || charId || '?')
  const evolvePhase = num(info.evolvePhase)
  return {
    charId,
    name: charName,
    profession,
    professionLabel: PROFESSION_LABELS[profession] || (profession ? profession : '未知'),
    professionClass: `p-${PROFESSION_CLASSES[profession] || 'unknown'}`,
    level: num(info.chessLevel),
    elite: num(entry?.mergeLevel) > 0,
    equipIcon: equip?.icon || '',
    avatarUrls: charAvatarUrls(charId, charName, evolvePhase),
  }
}

function mapRecord(record, resource) {
  const maps = resourceMaps(resource)
  const band = maps.bands.get(String(record?.bandId))
  // 记录里的 bondInfo 是 [{bondId, layer, activate}]，也有旧样本是 {id: layer}
  const rawBonds = Array.isArray(record?.bondInfo)
    ? record.bondInfo.map((item) => ({
        id: String(item?.bondId ?? item?.id ?? ''),
        layer: num(item?.layer),
      }))
    : Object.entries(record?.bondInfo || {}).map(([id, layer]) => ({ id, layer: num(layer) }))
  const bonds = rawBonds
    .filter((item) => item.id && item.layer > 0)
    .map((item) => {
      const meta = maps.bonds.get(item.id)
      return {
        id: item.id,
        name: meta?.name || item.id,
        layer: item.layer,
        iconUrl: meta?.icon || '',
      }
    })
    .sort((a, b) => b.layer - a.layer)

  const squad = (Array.isArray(record?.chessSquad) ? record.chessSquad : [])
    .map((entry) => mapSquadEntry(entry, maps))
    .filter((item) => item.name && item.name !== '?')

  const bosses = Array.isArray(record?.acBossInfo) ? record.acBossInfo : []
  const trophyBefore = num(record?.trophyBefore)
  const trophyAfter = num(record?.trophyAfter)
  const modeType = String(record?.modeType || '')
  const modeSide = SIDE_LABELS[modeType] || modeType || '对局'
  const modeName = String(record?.mode || '')

  return {
    id: record?.id || '',
    win: num(record?.completeState) === 1,
    modeType,
    modeLabel: `${modeSide} · ${modeName || '卫戍协议'}`,
    time: formatDateTime(record?.gameEndTs || record?.gameStartTs),
    trophyBefore,
    trophyAfter,
    trophyDelta: trophyAfter - trophyBefore,
    band: {
      name: band?.name || record?.bandId || '未知小队',
      effectName: band?.effectName || '',
      iconUrl: band?.icon || '',
    },
    bonds: bonds.slice(0, 5),
    squad,
    passRound: num(record?.passRound),
    killCnt: num(record?.killCnt),
    coinCost: num(record?.coinCost),
    syncCnt: num(record?.syncCnt),
    bossKilled: bosses.filter((item) => item?.isKilled).length,
    bossTotal: bosses.length,
  }
}

/**
 * @param {{ info: any, resources: any[], activityId?: string, limit?: number, mode?: string, qq?: string }} input
 */
export function buildGarrisonModel({
  info,
  resources,
  activityId,
  limit = 6,
  mode = 'all',
  qq = '',
  uid = '',
  isOfficial,
} = {}) {
  const list = Array.isArray(resources) ? resources : []
  const activity = pickActivity(list, activityId)
  const latest = list[0] || activity
  const data = info?.data || info || {}
  const career = data.career || {}
  const user = data.gameUserInfo || {}

  const safeLimit = Math.max(1, Math.min(10, Math.round(num(limit) || 6)))
  const wantedMode = ['single', 'multi', 'all'].includes(String(mode).toLowerCase())
    ? String(mode).toLowerCase()
    : 'all'

  const allRecords = (Array.isArray(data.history?.records) ? [...data.history.records] : [])
    .sort((a, b) => num(b?.gameEndTs) - num(a?.gameEndTs))
  const filtered = allRecords.filter((record) => {
    if (wantedMode === 'all') return true
    const type = String(record?.modeType || '').toUpperCase()
    return wantedMode === 'single' ? type === 'SINGLE' : type === 'MULTI'
  })
  const picked = filtered.slice(0, safeLimit)
  const recordResource = (record) => {
    const version = String(record?.versionId || '')
    if (version) {
      const matched = list.find((item) => String(item?.versionInfo?.versionId) === version)
      if (matched) return matched
    }
    return activity
  }
  const records = picked.map((record) => mapRecord(record, recordResource(record)))

  const latestMaps = resourceMaps(latest)
  const topBondIds = [
    career.top1ActivateBondId,
    career.top2ActivateBondId,
    career.top3ActivateBondId,
  ].filter(Boolean)
  const topBonds = topBondIds.map((id) => {
    const meta = latestMaps.bonds.get(String(id))
    return { id: String(id), name: meta?.name || String(id), iconUrl: meta?.icon || '' }
  })
  const topBandPairs = [
    [career.top1BandUseId, career.top1BandUseCnt],
    [career.top2BandUseId, career.top2BandUseCnt],
    [career.top3BandUseId, career.top3BandUseCnt],
  ].filter(([id]) => Boolean(id))
  const topBands = topBandPairs.map(([id, count]) => {
    const meta = latestMaps.bands.get(String(id))
    return {
      id: String(id),
      name: meta?.name || String(id),
      effectName: meta?.effectName || '',
      count: num(count),
      iconUrl: meta?.icon || '',
    }
  })

  const single = {
    count: num(career.totalSingleBattleCnt),
    win: num(career.totalSingleBattleWinCnt),
    hardWin: num(career.totalSingleBattleHardWinCnt),
  }
  const multi = {
    count: num(career.totalMultiBattleCnt),
    win: num(career.totalMultiBattleWinCnt),
    hardWin: num(career.totalMultiBattleHardWinCnt),
  }
  const modeText = String(career.mode || '规程等级')
  const rankMatch = modeText.match(/\d+/)
  const rank = rankMatch ? rankMatch[0] : '—'
  const rankLabel = (modeText.replace(/\d+/g, '') || '规程等级').trim() || '规程等级'

  const shownWins = records.filter((item) => item.win).length

  return {
    player: {
      name: String(user.name || '未命名博士'),
      level: num(user.level),
      uid: String(user.uid || user.uidStr || uid || ''),
      isOfficial: Boolean(user.isOfficial ?? isOfficial),
      avatarUrl: user.avatar?.url || '',
      qq: qq ? String(qq) : '',
    },
    season: {
      name: String(activity?.versionInfo?.seasonName || '卫戍协议'),
      versionId: String(activity?.versionInfo?.versionId || ''),
      activityId: String(activity?.versionInfo?.activityId || ''),
    },
    career: {
      rank,
      rankLabel,
      trophy: num(career.totalTrophyCnt),
      beLike: num(career.totalBeLikeCnt),
      medalCurrent: num(career.medal?.current),
      medalCount: num(career.medal?.count),
      bp: num(career.bp?.current),
    },
    stats: {
      single: { ...single, rate: percent(single.win, single.count) },
      multi: { ...multi, rate: percent(multi.win, multi.count) },
      hardWin: single.hardWin + multi.hardWin,
    },
    topBonds,
    topBands,
    records,
    totalRecords: allRecords.length,
    filteredRecords: filtered.length,
    shownCount: records.length,
    shownWins,
    shownLosses: records.length - shownWins,
    mode: wantedMode,
    generatedAt: formatNow(),
  }
}

// ---------- 图片资源（带磁盘缓存） ----------

const sha1 = (value) => createHash('sha1').update(value).digest('hex')

export function createImageLoader({ cacheDir, fetchImpl = globalThis.fetch, ttlMs = IMAGE_TTL_MS, logger } = {}) {
  const mem = new Map()
  const dir = join(cacheDir, 'img')
  const log = logger || noopLogger()
  const metrics = { memHits: 0, diskHits: 0, downloaded: 0, failed: 0 }

  async function loadImage(url) {
    const clean = String(url || '').trim()
    if (!clean || !/^https?:\/\//i.test(clean)) return ''
    if (mem.has(clean)) {
      metrics.memHits++
      return mem.get(clean)
    }

    const pending = (async () => {
      const file = join(dir, sha1(clean) + '.json')
      try {
        const cached = JSON.parse(await readFile(file, 'utf8'))
        if (cached?.data && Date.now() - num(cached.at) < ttlMs) {
          metrics.diskHits++
          return cached.data
        }
      } catch {
        /* 第一次下这张图 */
      }
      try {
        const response = await fetchImpl(clean, {
          signal: AbortSignal.timeout(12_000),
          headers: { 'user-agent': 'Skland/1.32.1 (com.hypergryph.skland; build:103201004; Android 33; )' },
        })
        if (!response.ok) {
          metrics.failed++
          log.debug('资源图片 HTTP 非 200', { status: response.status, url: clean })
          return ''
        }
        const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
        if (!mime.startsWith('image/')) {
          metrics.failed++
          log.debug('资源响应非图片类型', { mime, url: clean })
          return ''
        }
        const buffer = Buffer.from(await response.arrayBuffer())
        if (!buffer.length || buffer.length > 4 * 1024 * 1024) {
          metrics.failed++
          return ''
        }
        const data = `data:${mime};base64,${buffer.toString('base64')}`
        await mkdir(dir, { recursive: true })
        await writeFile(file, JSON.stringify({ at: Date.now(), url: clean, data }), 'utf8')
        metrics.downloaded++
        return data
      } catch (error) {
        metrics.failed++
        log.debug('资源图片下载异常', { url: clean, error: error?.message || String(error) })
        return ''
      }
    })()

    mem.set(clean, pending)
    const result = await pending
    mem.set(clean, result)
    return result
  }

  loadImage.metrics = metrics
  return loadImage
}

function assetUrls(model) {
  const urls = new Set()
  const add = (url) => {
    if (url && /^https?:\/\//i.test(url)) urls.add(url)
  }
  add(model.player.avatarUrl)
  for (const item of model.topBonds) add(item.iconUrl)
  for (const item of model.topBands) add(item.iconUrl)
  for (const record of model.records) {
    add(record.band.iconUrl)
    for (const bond of record.bonds) add(bond.iconUrl)
    for (const member of record.squad) add(member.equipIcon)
  }
  return [...urls]
}

function squadAvatarChains(model) {
  const chains = new Map()
  for (const record of model.records) {
    for (const member of record.squad) {
      if (Array.isArray(member.avatarUrls) && member.avatarUrls.length) {
        const key = member.avatarUrls[0]
        if (!chains.has(key)) chains.set(key, member.avatarUrls)
      }
    }
  }
  return [...chains.entries()]
}

export async function loadAssets(model, loadImage, { logger } = {}) {
  const log = logger || noopLogger()
  const t0 = Date.now()
  const assets = new Map()
  const urls = assetUrls(model)
  const chains = squadAvatarChains(model)
  let prtsFallbacks = 0
  let avatarMissing = 0
  const [values, avatarValues] = await Promise.all([
    Promise.all(urls.map((url) => loadImage(url))),
    Promise.all(
      chains.map(async ([key, candidates]) => {
        for (const url of candidates) {
          const data = await loadImage(url)
          if (data) {
            if (url.startsWith(PRTS_MEDIA_BASE)) prtsFallbacks++
            return [key, data]
          }
        }
        avatarMissing++
        log.debug('干员头像全部候选源加载失败，将降级为文字卡', { primaryUrl: key })
        return [key, '']
      }),
    ),
  ])
  urls.forEach((url, index) => {
    if (values[index]) assets.set(url, values[index])
  })
  for (const [key, data] of avatarValues) {
    if (data) assets.set(key, data)
  }
  log.info('静态图片资源加载完成', {
    durationMs: Date.now() - t0,
    icons: urls.length,
    avatars: chains.length,
    prtsFallbacks,
    avatarMissing,
    ...(loadImage.metrics || {}),
  })
  return assets
}

// ---------- HTML 模板 ----------

const img = (url, assets, className, alt = '') => {
  const data = url ? assets.get(url) : ''
  if (!data) return ''
  return `<img class="${esc(className)}" src="${data}" alt="${esc(alt)}">`
}

function bondChip(bond, assets) {
  const icon = img(bond.iconUrl, assets, 'chip-icon bond-ic', bond.name)
  return `<span class="chip">
    ${icon || '<span class="chip-dot"></span>'}
    <span>${esc(bond.name)}</span>
  </span>`
}

function heroBandChip(band, assets) {
  const icon = img(band.iconUrl, assets, 'chip-icon', band.name)
  const count = band.count ? `<span class="cnt">${esc(band.count)} 次</span>` : ''
  return `<span class="chip">
    ${icon || '<span class="chip-dot"></span>'}
    <span>${esc(band.name)}</span>${count}
  </span>`
}

function textUnits(value) {
  return [...String(value)].reduce(
    (sum, char) => sum + (char.codePointAt(0) >= 0x2e80 ? 1 : 0.58),
    0,
  )
}

function squadCard(member, assets) {
  const stars = member.level > 0 ? '★'.repeat(Math.min(6, member.level)) : ''
  const equip = member.equipIcon
    ? img(member.equipIcon, assets, 'op-equip', '装备')
    : ''
  const avatarKey = member.avatarUrls?.[0] || ''
  const avatarData = avatarKey ? assets.get(avatarKey) : ''
  const units = textUnits(member.name)
  if (avatarData) {
    const captionSize = units <= 4.5 ? 11.5 : units <= 6.2 ? 10 : 9
    return `<div class="op op-has-avatar ${member.professionClass}${member.elite ? ' is-elite' : ''}" title="${esc(member.name)}">
    <div class="op-portrait">
      <img class="op-avatar" src="${avatarData}" alt="${esc(member.name)}">
      <div class="op-portrait-top">
        <span class="op-stars">${stars || '·'}</span>
        ${equip ? `<span class="op-equip-badge">${equip}</span>` : ''}
      </div>
      ${member.elite ? '<span class="op-elite op-portrait-elite">精锐</span>' : ''}
    </div>
    <div class="op-bottom">
      <span class="op-caption" style="font-size:${captionSize}px">${esc(member.name)}</span>
    </div>
  </div>`
  }
  const multi = units > 4.35
  const size = units <= 4.35 ? 16 : units <= 6.3 ? 11.5 : units <= 10.6 ? 12.5 : 11
  const nameClass = multi ? 'op-name multi' : 'op-name'
  return `<div class="op ${member.professionClass}">
    <div class="op-top">
      <span class="op-stars">${stars || '·'}</span>
      ${equip || '<span class="op-equip-fallback"></span>'}
    </div>
    <div class="${nameClass}" title="${esc(member.name)}" style="font-size:${size}px"><span>${esc(member.name)}</span></div>
    <div class="op-bottom">
      <span class="op-prof">${esc(member.professionLabel)}</span>
      ${member.elite ? '<span class="op-elite">精锐</span>' : '<span></span>'}
    </div>
  </div>`
}

function recordCard(record, assets) {
  const outcomeClass = record.win ? 'win' : 'loss'
  const outcomeText = record.win ? '胜利' : '落败'
  const deltaClass = record.trophyDelta > 0 ? 'up' : record.trophyDelta < 0 ? 'down' : 'zero'
  const deltaText = record.trophyDelta > 0 ? `+${record.trophyDelta}` : String(record.trophyDelta)

  const bandIcon = img(record.band.iconUrl, assets, 'run-icon', record.band.name)
  const bandFallback = record.band.iconUrl
    ? ''
    : `<span class="run-icon-fallback">${esc(record.band.name.slice(0, 1))}</span>`

  const bonds = record.bonds.length
    ? record.bonds.map((bond) => {
        const icon = img(bond.iconUrl, assets, 'bond-icon', bond.name)
        return `<span class="bond">
          ${icon || '<span class="bond-dot"></span>'}
          <span class="bond-name">${esc(bond.name)}</span>
          <b>${esc(bond.layer)}</b>
        </span>`
      }).join('')
    : '<span class="bonds-empty">未记录盟约</span>'

  const stats = [
    ['回合', record.passRound],
    ['击杀', record.killCnt],
    ['金币', record.coinCost],
    ['同步', record.syncCnt],
    record.bossTotal > 0 ? ['首领', `${record.bossKilled}/${record.bossTotal}`] : null,
  ].filter(Boolean).map(([key, value]) => `<span>${key}<b>${esc(value)}</b></span>`).join('')

  const squad = record.squad.length
    ? `<div class="squad">${record.squad.map((member) => squadCard(member, assets)).join('')}</div>`
    : '<div class="squad-empty">这把没有记录阵容</div>'

  return `<article class="rec ${outcomeClass}">
    <div class="rec-head">
      <span class="badge ${outcomeClass}">${outcomeText}</span>
      <span class="rec-mode">${esc(record.modeLabel)}</span>
      <span class="rec-time">${esc(record.time)}</span>
      <span class="rec-spacer"></span>
      <span class="trophy">
        <span class="trophy-k">奖杯</span>
        <b>${record.trophyBefore}</b><span class="trophy-arrow">→</span><b>${record.trophyAfter}</b>
        <span class="delta ${deltaClass}">${deltaText}</span>
      </span>
    </div>
    <div class="rec-body">
      ${squad}
      <div class="run">
        <div class="run-head">
          ${bandIcon || bandFallback}
          <span class="run-band" title="${esc(record.band.name)}">${esc(record.band.name)}</span>
          ${record.band.effectName ? `<span class="run-effect">${esc(record.band.effectName)}</span>` : ''}
        </div>
        <div class="run-stats">${stats}</div>
        <div class="bonds">${bonds}</div>
      </div>
    </div>
  </article>`
}

export function layoutHeight(model) {
  const count = model.records.length
  const recordBlock = count
    ? count * 168 + (count - 1) * 10
    : 120
  // 30 上留白 + 56 页眉 + 14 + 182 玩家卡 + 14 + 104 统计 + 20 + 34 标题 + 10
  // + 记录 + 16 + 28 页脚 + 22 下留白
  return 30 + 56 + 14 + 182 + 14 + 104 + 20 + 34 + 10 + recordBlock + 16 + 28 + 22
}

export function buildGarrisonHtml(model, assets = new Map()) {
  const height = layoutHeight(model)
  const { player, career, stats, season } = model

  const avatar =
    img(player.avatarUrl, assets, 'avatar', player.name) ||
    `<div class="avatar avatar-fallback">${esc(player.name.slice(0, 1))}</div>`

  const topBonds = model.topBonds.length
    ? model.topBonds.map((bond) => bondChip(bond, assets)).join('')
    : '<span class="chips-empty">暂无</span>'
  const topBands = model.topBands.length
    ? model.topBands.map((band) => heroBandChip(band, assets)).join('')
    : '<span class="chips-empty">暂无</span>'

  const recordHtml = model.records.length
    ? model.records.map((record) => recordCard(record, assets)).join('')
    : '<div class="empty">最近没有符合条件的战绩</div>'

  const identity = [
    `UID ${player.uid || '未知'}`,
    player.isOfficial ? '官方服' : '',
  ].filter(Boolean).join(' · ')

  const recordsHeading = model.records.length
    ? `显示 ${model.shownCount} 场 · ${model.shownWins} 胜 ${model.shownLosses} 负`
    : ''
  const totalText = model.totalRecords ? `记录库 ${model.totalRecords} 场` : ''

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${esc(player.name)} · 卫戍协议战绩</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #05080f; }
  body {
    width: ${CARD_WIDTH}px;
    color: #e8edf6;
    font-family: 'Noto Sans CJK SC', 'Noto Sans SC', 'Source Han Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif;
    -webkit-font-smoothing: antialiased;
    font-variant-numeric: tabular-nums;
  }
  .page {
    position: relative;
    width: ${CARD_WIDTH}px;
    height: ${height}px;
    padding: 30px 30px 22px;
    overflow: hidden;
    background:
      radial-gradient(880px 400px at 84% -10%, rgba(232,194,122,.11), transparent 62%),
      radial-gradient(760px 520px at -8% 38%, rgba(87,199,255,.09), transparent 60%),
      linear-gradient(180deg, #0a1120 0%, #070c16 55%, #05080f 100%);
  }
  .page::before {
    content: '';
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(rgba(255,255,255,.028) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255,255,255,.028) 1px, transparent 1px);
    background-size: 44px 44px;
    pointer-events: none;
  }
  .page::after {
    content: '';
    position: absolute;
    right: -150px;
    top: -170px;
    width: 540px;
    height: 540px;
    border-radius: 50%;
    background: radial-gradient(circle, rgba(232,194,122,.10), transparent 66%);
    border: 1px solid rgba(232,194,122,.10);
    pointer-events: none;
  }
  .layer { position: relative; z-index: 1; }

  /* 页眉 */
  .masthead { height: 56px; display: flex; align-items: center; justify-content: space-between; }
  .eyebrow { font-size: 11px; letter-spacing: 3.2px; color: #8ea0ba; font-weight: 600; }
  .masthead h1 { margin: 4px 0 0; font-size: 34px; line-height: 1.1; font-weight: 800; letter-spacing: 1px; }
  .masthead h1 span { font-weight: 300; color: #d9c08c; font-size: 25px; letter-spacing: 2px; margin-left: 8px; }
  .mh-right { text-align: right; }
  .season-pill {
    display: inline-flex; align-items: center; gap: 8px;
    border: 1px solid rgba(232,194,122,.35);
    background: rgba(232,194,122,.08);
    color: #ecd39b;
    border-radius: 99px;
    padding: 4px 13px;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 1px;
  }
  .season-pill i { font-style: normal; color: #8ea0ba; font-size: 11px; letter-spacing: .4px; font-weight: 600; }
  .gen-time { margin-top: 6px; font-size: 11px; color: #73849c; letter-spacing: .3px; }

  /* 玩家卡 */
  .hero {
    margin-top: 14px;
    height: 182px;
    padding: 14px 20px 10px;
    border-radius: 14px;
    background: linear-gradient(135deg, rgba(24,35,58,.92), rgba(12,19,34,.92));
    border: 1px solid rgba(140,170,210,.16);
    box-shadow: 0 18px 40px rgba(0,0,0,.35);
    display: flex;
    flex-direction: column;
  }
  .hero-main { display: flex; align-items: center; gap: 16px; height: 106px; }
  .hero-left { display: flex; align-items: center; gap: 16px; flex: 1; min-width: 0; }
  .avatar-wrap { position: relative; width: 84px; height: 84px; flex: none; }
  .avatar {
    width: 84px; height: 84px; border-radius: 50%; object-fit: cover;
    border: 2px solid rgba(232,194,122,.55);
    background: #132033;
  }
  .avatar-fallback {
    display: flex; align-items: center; justify-content: center;
    font-size: 34px; font-weight: 800; color: #e8c27a;
  }
  .lv-chip {
    position: absolute; left: 50%; transform: translateX(-50%); bottom: -7px;
    background: #0b1220; border: 1px solid rgba(232,194,122,.6);
    border-radius: 99px; padding: 1px 8px;
    font-size: 11px; font-weight: 700; color: #eccd92; letter-spacing: .5px;
    white-space: nowrap;
  }
  .who { min-width: 0; }
  .who h2 { margin: 0; font-size: 27px; line-height: 1.2; font-weight: 800; letter-spacing: .5px; white-space: nowrap; }
  .who-id { margin-top: 5px; font-size: 13px; color: #8fa2ba; letter-spacing: .4px; }
  .who-id b { color: #d9c08c; font-weight: 600; }
  .rank {
    width: 124px; height: 84px; flex: none;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    border-left: 1px solid rgba(150,175,210,.14);
    border-right: 1px solid rgba(150,175,210,.14);
  }
  .rank-k { font-size: 12px; color: #93a5bd; letter-spacing: 2px; }
  .rank-v {
    font-size: 52px; line-height: 1; font-weight: 800;
    color: #f0d39a; text-shadow: 0 0 24px rgba(232,194,122,.3);
    margin-top: 3px;
  }
  .hero-stats { display: flex; gap: 26px; padding-left: 4px; flex: none; }
  .hs { min-width: 60px; text-align: center; }
  .hs-v { font-size: 23px; font-weight: 800; color: #f4f7fc; line-height: 1.15; }
  .hs-v small { font-size: 13px; font-weight: 600; color: #8fa2ba; }
  .hs-k { margin-top: 4px; font-size: 11px; color: #8fa2ba; letter-spacing: 1px; }

  .hero-chips {
    margin-top: 8px; padding-top: 8px;
    border-top: 1px solid rgba(150,175,210,.12);
    display: flex; align-items: center; gap: 22px;
    height: 38px;
  }
  .chips-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .chips-k { font-size: 11px; color: #7d90a8; letter-spacing: 1.5px; margin-right: 2px; white-space: nowrap; }
  .chips-empty { font-size: 12px; color: #66788f; }
  .chip {
    display: inline-flex; align-items: center; gap: 5px;
    height: 24px; padding: 0 9px 0 5px;
    background: rgba(255,255,255,.045);
    border: 1px solid rgba(160,185,220,.14);
    border-radius: 99px;
    font-size: 12px; color: #d6dfec; white-space: nowrap;
  }
  .chip-icon { width: 16px; height: 16px; object-fit: contain; display: block; }
  .chip-dot { width: 6px; height: 6px; border-radius: 50%; background: #e8c27a; margin: 0 4px; display: inline-block; }
  .chip .cnt { color: #e8c27a; font-size: 11px; margin-left: 1px; }

  /* 生涯统计 */
  .stats { margin-top: 14px; height: 104px; display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
  .stat {
    position: relative; overflow: hidden;
    border-radius: 12px;
    padding: 11px 14px 10px 17px;
    background: linear-gradient(160deg, rgba(23,34,56,.85), rgba(11,17,30,.85));
    border: 1px solid rgba(140,170,210,.13);
  }
  .stat::before {
    content: ''; position: absolute; left: 0; top: 0; width: 3px; height: 100%;
    background: var(--accent, #57c7ff); opacity: .85;
  }
  .stat-k { font-size: 11px; letter-spacing: 1.6px; color: #8ea0b8; }
  .stat-row { display: flex; align-items: baseline; gap: 7px; margin-top: 3px; }
  .stat-v { font-size: 27px; font-weight: 800; line-height: 1.05; color: #f1f5fb; }
  .stat-v small { font-size: 12px; color: #93a5bd; font-weight: 600; margin-left: 2px; }
  .stat-sub { font-size: 12px; color: #a9b8cc; margin-top: 3px; white-space: nowrap; }
  .stat-sub b { color: #e8c27a; font-weight: 700; }
  .bar { position: absolute; right: 14px; top: 25px; width: 84px; height: 5px; border-radius: 99px; background: rgba(255,255,255,.08); overflow: hidden; }
  .bar i { display: block; height: 100%; border-radius: 99px; background: var(--accent, #57c7ff); }

  /* 战绩标题 */
  .sec-head { margin-top: 20px; height: 34px; display: flex; align-items: center; gap: 12px; }
  .sec-head h3 { margin: 0; font-size: 19px; font-weight: 800; letter-spacing: 1px; }
  .sec-meta { font-size: 12px; color: #8ea0b8; }
  .sec-rule { flex: 1; height: 1px; background: linear-gradient(90deg, rgba(160,185,220,.25), transparent); }
  .sec-total { font-size: 11px; color: #73849c; letter-spacing: .4px; white-space: nowrap; }

  /* 战绩卡片 */
  .records { margin-top: 10px; display: flex; flex-direction: column; gap: 10px; }
  .rec {
    position: relative; height: 168px; overflow: hidden;
    border-radius: 12px;
    padding: 14px 16px 14px 20px;
    background: linear-gradient(135deg, rgba(20,30,50,.88), rgba(10,16,29,.9));
    border: 1px solid rgba(140,170,210,.13);
  }
  .rec.win { border-color: rgba(232,194,122,.22); background: linear-gradient(135deg, rgba(28,33,44,.92), rgba(11,17,30,.92)); }
  .rec::before {
    content: ''; position: absolute; left: 0; top: 0; width: 4px; height: 100%;
    background: #ff6b7a; opacity: .9;
  }
  .rec.win::before { background: linear-gradient(180deg, #e8c27a, #b48c46); }
  .rec-head { height: 30px; display: flex; align-items: center; gap: 10px; }
  .badge {
    display: inline-flex; align-items: center; justify-content: center;
    height: 22px; min-width: 48px; padding: 0 10px;
    border-radius: 5px;
    font-size: 12px; font-weight: 800; letter-spacing: 1px;
    flex: none;
  }
  .badge.win { background: linear-gradient(135deg, #e8c27a, #c49a4c); color: #20160a; }
  .badge.loss { background: rgba(255,107,122,.13); border: 1px solid rgba(255,107,122,.4); color: #ff929d; }
  .rec-mode { font-size: 14px; font-weight: 700; color: #e4eaf3; white-space: nowrap; }
  .rec-time { font-size: 12px; color: #7f91a9; letter-spacing: .3px; white-space: nowrap; }
  .rec-spacer { flex: 1; }
  .trophy { display: flex; align-items: center; gap: 5px; font-size: 12px; color: #8ea0b8; white-space: nowrap; }
  .trophy-k { color: #8ea0b8; margin-right: 2px; }
  .trophy b { font-size: 14px; color: #f0d8a8; font-weight: 700; }
  .trophy-arrow { color: #6f8199; }
  .delta {
    font-size: 11px; font-weight: 700;
    padding: 1px 5px; border-radius: 4px;
    background: rgba(232,194,122,.12); color: #e8c27a;
    margin-left: 2px;
  }
  .delta.zero { background: rgba(160,180,210,.08); color: #8899b0; }
  .delta.down { background: rgba(255,107,122,.12); color: #ff929d; }
  .rec-body { margin-top: 9px; display: flex; gap: 14px; height: 96px; }

  /* 干员卡 */
  .squad { display: flex; gap: 5px; flex: none; }
  .op {
    --pc: #93a5bd; --pc-bg: rgba(147,165,189,.08); --pc-bd: rgba(147,165,189,.26);
    width: 82px; height: 96px; flex: none;
    border-radius: 7px; padding: 6px;
    display: flex; flex-direction: column; justify-content: space-between;
    background: linear-gradient(170deg, var(--pc-bg), rgba(255,255,255,.015));
    border: 1px solid var(--pc-bd);
    border-top: 2px solid var(--pc);
    overflow: hidden;
  }
  .op.p-vanguard { --pc: #58d6ac; --pc-bg: rgba(88,214,172,.10); --pc-bd: rgba(88,214,172,.32); }
  .op.p-guard { --pc: #ffad66; --pc-bg: rgba(255,173,102,.10); --pc-bd: rgba(255,173,102,.32); }
  .op.p-sniper { --pc: #6fb9ff; --pc-bg: rgba(111,185,255,.10); --pc-bd: rgba(111,185,255,.32); }
  .op.p-caster { --pc: #bd93ff; --pc-bg: rgba(189,147,255,.10); --pc-bd: rgba(189,147,255,.32); }
  .op.p-medic { --pc: #ff94b8; --pc-bg: rgba(255,148,184,.10); --pc-bd: rgba(255,148,184,.32); }
  .op.p-support { --pc: #f1d27a; --pc-bg: rgba(241,210,122,.10); --pc-bd: rgba(241,210,122,.32); }
  .op.p-tank { --pc: #8aa7c9; --pc-bg: rgba(138,167,201,.10); --pc-bd: rgba(138,167,201,.32); }
  .op.p-specialist { --pc: #e58fe8; --pc-bg: rgba(229,143,232,.10); --pc-bd: rgba(229,143,232,.32); }
  .op-top { height: 16px; display: flex; align-items: center; justify-content: space-between; }
  .op-stars { font-size: 9px; line-height: 1; letter-spacing: -1px; color: #e8c27a; white-space: nowrap; }
  .op-equip { width: 18px; height: 18px; object-fit: contain; display: block; margin-top: -2px; }
  .op-equip-fallback { width: 18px; height: 18px; display: block; }
  .op-name {
    height: 32px; display: flex; align-items: center; justify-content: center;
    font-weight: 800; color: #eef3fa; letter-spacing: 0;
  }
  .op-name span {
    display: block; max-width: 100%; overflow: hidden;
    white-space: nowrap; text-overflow: ellipsis;
  }
  .op-name.multi span {
    white-space: normal; word-break: break-all; text-align: center;
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
    line-height: 15px;
  }
  .op-bottom { height: 17px; display: flex; align-items: center; justify-content: space-between; }
  .op-prof { font-size: 10px; color: var(--pc); font-weight: 700; letter-spacing: .5px; }
  .op-elite {
    font-size: 9px; line-height: 13px; height: 14px; padding: 0 3px;
    border: 1px solid rgba(232,194,122,.55); border-radius: 3px;
    color: #e8c27a; background: rgba(232,194,122,.08);
  }
  .op.op-has-avatar { padding: 0; background: #0c1424; }
  .op.op-has-avatar.is-elite { border-color: rgba(232,194,122,.52); box-shadow: inset 0 0 0 1px rgba(232,194,122,.18); }
  .op-portrait { position: relative; width: 100%; height: 73px; overflow: hidden; background: #0d1626; }
  .op-avatar { width: 100%; height: 100%; object-fit: cover; object-position: center top; display: block; }
  .op-portrait::before {
    content: ''; position: absolute; inset: 0 0 auto 0; height: 28px;
    background: linear-gradient(180deg, rgba(6,10,18,.78), rgba(6,10,18,0));
    pointer-events: none; z-index: 1;
  }
  .op-portrait-top {
    position: absolute; top: 3px; left: 4px; right: 3px; z-index: 2;
    display: flex; align-items: flex-start; justify-content: space-between;
  }
  .op-portrait-elite {
    position: absolute; right: 3px; bottom: 3px; z-index: 2;
    background: rgba(14,10,4,.84); border-color: rgba(232,194,122,.72); color: #f2d493;
  }
  .op.op-has-avatar .op-stars {
    padding: 1px 4px; border-radius: 4px;
    background: rgba(6,10,18,.68);
    text-shadow: 0 1px 2px rgba(0,0,0,.9);
    line-height: 11px;
  }
  .op-equip-badge {
    width: 20px; height: 20px; border-radius: 4px;
    background: rgba(6,10,18,.76); border: 1px solid rgba(232,194,122,.35);
    display: inline-flex; align-items: center; justify-content: center;
  }
  .op.op-has-avatar .op-equip { width: 16px; height: 16px; margin-top: 0; }
  .op.op-has-avatar .op-bottom {
    height: 20px; padding: 0 3px;
    justify-content: center;
    background: rgba(8,13,24,.95);
    border-top: 1px solid rgba(255,255,255,.08);
  }
  .op-caption {
    display: block; max-width: 100%;
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
    font-weight: 700; color: #e8eef7; letter-spacing: 0; line-height: 1;
    text-align: center;
  }
  .squad-empty {
    width: 691px; height: 96px; flex: none;
    border: 1px dashed rgba(150,175,210,.2); border-radius: 8px;
    display: flex; align-items: center; justify-content: center;
    font-size: 12px; color: #7d90a8;
  }

  /* 小队 / 盟约 */
  .run {
    flex: 1; min-width: 0; height: 96px;
    display: flex; flex-direction: column; justify-content: center;
    border-left: 1px solid rgba(150,175,210,.12);
    padding-left: 14px;
  }
  .run-head { height: 26px; display: flex; align-items: center; gap: 8px; }
  .run-icon { width: 24px; height: 24px; object-fit: contain; flex: none; }
  .run-icon-fallback {
    width: 24px; height: 24px; flex: none;
    border-radius: 5px; background: rgba(232,194,122,.12);
    border: 1px solid rgba(232,194,122,.3);
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 12px; font-weight: 800; color: #e8c27a;
  }
  .run-band { font-size: 16px; font-weight: 800; color: #eef3fa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .run-effect {
    font-size: 11px; color: #d9bc84;
    border: 1px solid rgba(217,188,132,.35); border-radius: 4px;
    padding: 1px 5px; white-space: nowrap; flex: none;
  }
  .run-stats {
    margin-top: 5px; display: flex; flex-wrap: wrap; gap: 0 10px;
    font-size: 11px; color: #92a4bb; line-height: 16px; white-space: nowrap;
  }
  .run-stats b { font-weight: 700; color: #dbe3ee; margin-left: 3px; font-size: 12px; }
  .bonds { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 4px; max-height: 42px; overflow: hidden; }
  .bond {
    display: inline-flex; align-items: center; gap: 3px;
    height: 20px; padding: 0 6px 0 3px;
    border-radius: 99px;
    background: rgba(255,255,255,.04);
    border: 1px solid rgba(150,175,210,.12);
    font-size: 11px; color: #c9d5e5; white-space: nowrap;
  }
  .bond-icon { width: 14px; height: 14px; object-fit: contain; display: block; }
  .bond-dot { width: 5px; height: 5px; border-radius: 50%; background: #8ea0ba; margin: 0 3px; display: inline-block; }
  .bond b { color: #f0d39a; font-weight: 700; margin-left: 1px; }
  .bonds-empty { font-size: 11px; color: #66788f; }

  .empty {
    height: 120px; border-radius: 12px;
    border: 1px dashed rgba(150,175,210,.2);
    display: flex; align-items: center; justify-content: center;
    font-size: 13px; color: #8496ad;
  }

  /* 页脚 */
  .foot {
    margin-top: 16px; height: 28px; padding-top: 10px;
    border-top: 1px solid rgba(150,175,210,.12);
    display: flex; align-items: center; justify-content: space-between;
    font-size: 11px; color: #6f8199; letter-spacing: .3px;
  }
</style>
</head>
<body>
<main class="page">
  <div class="layer">
    <header class="masthead">
      <div>
        <div class="eyebrow">ARKNIGHTS · STRONGHOLD PROTOCOL</div>
        <h1>卫戍协议<span>战绩档案</span></h1>
      </div>
      <div class="mh-right">
        <span class="season-pill">${esc(season.name)}<i>${esc(season.versionId || season.activityId)}</i></span>
        <div class="gen-time">生成于 ${esc(model.generatedAt)}</div>
      </div>
    </header>

    <section class="hero">
      <div class="hero-main">
        <div class="hero-left">
          <div class="avatar-wrap">
            ${avatar}
            <span class="lv-chip">LV.${esc(player.level)}</span>
          </div>
          <div class="who">
            <h2>${esc(player.name)}</h2>
            <div class="who-id">${esc(identity)}</div>
          </div>
        </div>
        <div class="rank">
          <div class="rank-k">${esc(career.rankLabel)}</div>
          <div class="rank-v">${esc(career.rank)}</div>
        </div>
        <div class="hero-stats">
          <div class="hs"><div class="hs-v">${career.trophy}</div><div class="hs-k">奖杯</div></div>
          <div class="hs"><div class="hs-v">${career.medalCurrent}<small>/${career.medalCount}</small></div><div class="hs-k">奖章</div></div>
          <div class="hs"><div class="hs-v">${career.bp}</div><div class="hs-k">规程经验</div></div>
        </div>
      </div>
      <div class="hero-chips">
        <div class="chips-row"><span class="chips-k">常用盟约</span>${topBonds}</div>
        <div class="chips-row"><span class="chips-k">常用小队</span>${topBands}</div>
      </div>
    </section>

    <section class="stats">
      <div class="stat" style="--accent:#57c7ff">
        <div class="stat-k">单人生涯</div>
        <div class="stat-row"><span class="stat-v">${stats.single.count}<small>场</small></span></div>
        <div class="stat-sub"><b>${stats.single.win}</b> 胜 · ${stats.single.rate}%</div>
        <div class="bar"><i style="width:${Math.min(100, stats.single.rate)}%"></i></div>
      </div>
      <div class="stat" style="--accent:#e8c27a">
        <div class="stat-k">联机生涯</div>
        <div class="stat-row"><span class="stat-v">${stats.multi.count}<small>场</small></span></div>
        <div class="stat-sub"><b>${stats.multi.win}</b> 胜 · ${stats.multi.rate}%</div>
        <div class="bar"><i style="width:${Math.min(100, stats.multi.rate)}%"></i></div>
      </div>
      <div class="stat" style="--accent:#ff6b7a">
        <div class="stat-k">高难胜利</div>
        <div class="stat-row"><span class="stat-v">${stats.hardWin}<small>次</small></span></div>
        <div class="stat-sub">单人 ${stats.single.hardWin} · 联机 ${stats.multi.hardWin}</div>
      </div>
      <div class="stat" style="--accent:#bd93ff">
        <div class="stat-k">累计获赞</div>
        <div class="stat-row"><span class="stat-v">${career.beLike}</span></div>
        <div class="stat-sub">来自队友的点赞</div>
      </div>
    </section>

    <div class="sec-head">
      <h3>最近战绩</h3>
      <span class="sec-meta">${esc(recordsHeading)}</span>
      <span class="sec-rule"></span>
      <span class="sec-total">${esc(totalText)}</span>
    </div>

    <div class="records">
      ${recordHtml}
    </div>

    <footer class="foot">
      <span>数据来源：森空岛 · 卫戍协议${season.versionId ? `（${esc(season.activityId)} / ${esc(season.versionId)}）` : ''}</span>
      <span>UID ${esc(player.uid || '—')} · 非官方工具</span>
    </footer>
  </div>
</main>
</body>
</html>`
}

// ---------- Chromium / Puppeteer 截图 ----------

async function collectPlaywrightBrowsers(baseDir, candidates) {
  try {
    const entries = await readdir(baseDir)
    const chromium = entries.filter((name) => name.startsWith('chromium-')).sort().reverse()
    for (const name of chromium) {
      if (process.platform === 'win32') {
        candidates.push(join(baseDir, name, 'chrome-win', 'chrome.exe'))
        candidates.push(join(baseDir, name, 'chrome-win64', 'chrome.exe'))
      } else if (process.platform === 'darwin') {
        candidates.push(join(baseDir, name, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'))
        candidates.push(join(baseDir, name, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'))
      } else {
        candidates.push(join(baseDir, name, 'chrome-linux64', 'chrome'))
        candidates.push(join(baseDir, name, 'chrome-linux', 'chrome'))
      }
    }
    const headless = entries.filter((name) => name.startsWith('chromium_headless_shell-')).sort().reverse()
    for (const name of headless) {
      if (process.platform === 'win32') {
        candidates.push(join(baseDir, name, 'chrome-win', 'headless_shell.exe'))
      } else if (process.platform !== 'darwin') {
        candidates.push(join(baseDir, name, 'chrome-headless-shell-linux64', 'chrome-headless-shell'))
      }
    }
  } catch {
    /* 没有 playwright 缓存目录就忽略 */
  }
}

export async function findChrome(explicit) {
  const candidates = []
  if (explicit) candidates.push(explicit)
  if (process.env.DSH_GARRISON_CHROME) candidates.push(process.env.DSH_GARRISON_CHROME)
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    candidates.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
    await collectPlaywrightBrowsers(join(local, 'ms-playwright'), candidates)
    await collectPlaywrightBrowsers(join(homedir(), '.cache', 'ms-playwright'), candidates)
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
    await collectPlaywrightBrowsers(join(homedir(), 'Library', 'Caches', 'ms-playwright'), candidates)
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    )
    await collectPlaywrightBrowsers(join(homedir(), '.cache', 'ms-playwright'), candidates)
  }
  const accessMode = process.platform === 'win32' ? constants.F_OK : constants.X_OK
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      await access(candidate, accessMode)
      return candidate
    } catch {
      /* 试下一个 */
    }
  }
  throw new Error('找不到 Chromium / Chrome / Edge，没法把战绩模板截成图片（可用 chromePath 配置指定，或在 Koishi 安装 puppeteer 插件）')
}

function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function hasPngEnd(buffer) {
  return buffer.length >= 32 && buffer.subarray(buffer.length - 12).includes(Buffer.from('IEND'))
}

async function waitForPngFile(pngPath, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  let lastSize = -1
  let stableCount = 0
  while (Date.now() < deadline) {
    if (existsSync(pngPath)) {
      try {
        const st = statSync(pngPath)
        if (st.size > 24) {
          const buf = await readFile(pngPath)
          if (pngSize(buf) && hasPngEnd(buf) && st.size === lastSize) {
            stableCount++
            if (stableCount >= 2) return buf
          } else {
            stableCount = 0
          }
          lastSize = st.size
        }
      } catch {
        /* 文件还在写入 */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return null
}

async function renderWithKoishiPuppeteer({ puppeteer, html, height, pngPath, logger }) {
  const log = logger.child ? logger.child('render.puppeteer') : logger
  const t0 = Date.now()
  const page = await puppeteer.page()
  try {
    if (typeof page.setViewport === 'function') {
      await page.setViewport({ width: CARD_WIDTH, height, deviceScaleFactor: 1 })
    }
    await page.setContent(html, { waitUntil: 'load' })
    const raw = await page.screenshot({ path: pngPath, type: 'png', fullPage: false })
    let buffer
    if (existsSync(pngPath)) {
      buffer = await readFile(pngPath)
    } else if (Buffer.isBuffer(raw)) {
      await writeFile(pngPath, raw)
      buffer = raw
    } else {
      throw new Error('Koishi Puppeteer 截图未返回 PNG 数据')
    }
    const size = pngSize(buffer)
    if (!size) throw new Error('Koishi Puppeteer 输出的不是有效 PNG')
    log.info('Koishi Puppeteer 渲染完成', {
      durationMs: Date.now() - t0,
      width: size.width,
      height: size.height,
      bytes: buffer.length,
    })
    return { size, engine: 'koishi-puppeteer' }
  } finally {
    await page.close().catch(() => {})
  }
}

async function renderWithLocalChrome({ chromePath, htmlPath, height, pngPath, logger }) {
  const log = logger.child ? logger.child('render.chrome') : logger
  const t0 = Date.now()
  const chrome = await findChrome(chromePath)
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-garrison-chrome-'))
  let asyncChildPending = false
  try {
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      ...(process.platform === 'win32' ? [] : ['--disable-dev-shm-usage']),
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--force-color-profile=srgb',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profileDir}`,
      `--window-size=${CARD_WIDTH},${height}`,
      '--virtual-time-budget=3000',
      '--run-all-compositor-stages-before-draw',
      `--screenshot=${pngPath}`,
      pathToFileURL(htmlPath).href,
    ]
    log.debug('启动本地 Chromium/Edge 截图', { chrome, width: CARD_WIDTH, height })
    await execFileAsync(chrome, args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })

    let buffer = null
    try {
      const immediate = await readFile(pngPath)
      if (pngSize(immediate)) buffer = immediate
    } catch {
      /* Windows 下 Edge 主进程可能提前退出，子进程仍在写盘 */
    }
    if (!buffer && process.platform === 'win32') {
      asyncChildPending = true
      log.debug('等待 Windows 浏览器子进程完成 PNG 落盘')
      buffer = await waitForPngFile(pngPath, 20_000)
    }
    if (!buffer) throw new Error('Chromium 截图没有生成 PNG 文件')
    const size = pngSize(buffer)
    if (!size) throw new Error('Chromium 输出的不是有效 PNG')
    log.info('本地 Chromium/Edge 渲染完成', {
      chrome,
      durationMs: Date.now() - t0,
      width: size.width,
      height: size.height,
      bytes: buffer.length,
    })
    return { size, engine: 'local-chrome' }
  } finally {
    const cleanup = () => rm(profileDir, { recursive: true, force: true }).catch(() => {})
    if (asyncChildPending) setTimeout(cleanup, 1000)
    else await cleanup()
  }
}

/**
 * 用数据渲染一张完整战绩图。
 * 识别到 Koishi puppeteer 服务时优先使用，失败或未安装时自动回退本地 Chromium/Edge。
 * @returns {Promise<{ pngPath: string, htmlPath: string, width: number, height: number, engine: string, model: any }>}
 */
export async function renderGarrisonPng({
  info,
  resources,
  model: prebuiltModel,
  activityId,
  limit = 6,
  mode = 'all',
  qq = '',
  uid = '',
  isOfficial,
  dataDir,
  chromePath,
  puppeteer,
  fetchImpl,
  outDir,
  logger,
} = {}) {
  if (!dataDir) throw new Error('renderGarrisonPng 需要 dataDir')
  const log = logger || noopLogger()
  const model =
    prebuiltModel ||
    buildGarrisonModel({ info, resources, activityId, limit, mode, qq, uid, isOfficial })
  const assetLog = log.child ? log.child('render.assets') : log
  const loader = createImageLoader({ cacheDir: join(dataDir, 'cache'), fetchImpl, logger: assetLog })
  const assets = await loadAssets(model, loader, { logger: assetLog })
  const html = buildGarrisonHtml(model, assets)
  const height = layoutHeight(model)

  const targetDir = outDir || join(dataDir, 'out')
  await mkdir(targetDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')
  const uidPart = String(model.player.uid || '').replace(/[^0-9A-Za-z_-]/g, '') || 'card'
  const name = `garrison-${uidPart}-${stamp}-${randomBytes(8).toString('hex')}`
  const htmlPath = join(targetDir, `${name}.html`)
  const pngPath = join(targetDir, `${name}.png`)
  await writeFile(htmlPath, html, 'utf8')

  let rendered = null
  if (puppeteer && typeof puppeteer.page === 'function') {
    try {
      rendered = await renderWithKoishiPuppeteer({ puppeteer, html, height, pngPath, logger: log })
    } catch (error) {
      log.warn('Koishi Puppeteer 渲染失败，自动回退本地浏览器截图', { error })
    }
  }
  if (!rendered) {
    rendered = await renderWithLocalChrome({ chromePath, htmlPath, height, pngPath, logger: log })
  }
  return {
    pngPath,
    htmlPath,
    width: rendered.size.width,
    height: rendered.size.height,
    engine: rendered.engine,
    model,
  }
}


// ---------- 文字摘要（给对话模型看） ----------

export function formatGarrisonSummary(model) {
  const { player, career, stats } = model
  const lines = []
  lines.push(
    `${player.name}${player.uid ? `（UID ${player.uid}）` : ''} · LV.${player.level} · ${career.rankLabel} ${career.rank} · 奖杯 ${career.trophy} · 奖章 ${career.medalCurrent}/${career.medalCount} · 规程经验 ${career.bp}`,
  )
  lines.push(
    `单人生涯 ${stats.single.count} 场 ${stats.single.win} 胜（${stats.single.rate}%）；联机生涯 ${stats.multi.count} 场 ${stats.multi.win} 胜（${stats.multi.rate}%）；高难胜利 ${stats.hardWin}（单人 ${stats.single.hardWin} / 联机 ${stats.multi.hardWin}）；累计获赞 ${career.beLike}`,
  )
  if (model.topBonds.length || model.topBands.length) {
    lines.push(
      `常用盟约：${model.topBonds.map((item) => item.name).join('、') || '—'}；常用小队：${model.topBands.map((item) => `${item.name}${item.count ? ` ${item.count} 次` : ''}`).join('、') || '—'}`,
    )
  }
  if (model.totalRecords !== model.filteredRecords) {
    lines.push(`全部记录 ${model.totalRecords} 场，按当前筛选后 ${model.filteredRecords} 场。`)
  }
  if (!model.records.length) {
    lines.push('最近没有符合条件的战绩。')
    return lines.join('\n')
  }
  lines.push(`这里展示最近 ${model.shownCount} 场（${model.shownWins} 胜 ${model.shownLosses} 负，按结束时间倒序）：`)
  for (const record of model.records) {
    const delta = record.trophyDelta > 0 ? `+${record.trophyDelta}` : String(record.trophyDelta)
    const bonds = record.bonds.map((bond) => `${bond.name} ${bond.layer}`).join('、') || '—'
    const squad = record.squad.map((member) => member.name).join('、') || '—'
    const boss = record.bossTotal > 0 ? `，首领 ${record.bossKilled}/${record.bossTotal}` : ''
    lines.push(
      `- ${record.time} ${record.modeLabel} ${record.win ? '胜利' : '落败'}｜回合 ${record.passRound}，击杀 ${record.killCnt}，金币 ${record.coinCost}，同步 ${record.syncCnt}${boss}｜小队 ${record.band.name}${record.band.effectName ? `（${record.band.effectName}）` : ''}｜奖杯 ${record.trophyBefore}→${record.trophyAfter}（${delta}）｜盟约 ${bonds}｜干员 ${squad}`,
    )
  }
  return lines.join('\n')
}

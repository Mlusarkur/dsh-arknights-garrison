// qr.js — 把森空岛扫码登录链接画成二维码 GIF
//
// 用随插件附带的 qrcode-generator（MIT），不依赖系统 qrencode。
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import qrcode from './vendor/qrcode-generator.mjs'

/**
 * @param {string} scanUrl 二维码内容（森空岛登录链接）
 * @param {string} dir 输出目录（通常是 dataDir/qr）
 * @returns {Promise<{ name: string, path: string, mime: string }>}
 */
export async function writeQrGif(scanUrl, dir, { cellSize = 10, margin = 4 } = {}) {
  const qr = qrcode(0, 'M')
  qr.addData(String(scanUrl))
  qr.make()
  const dataUrl = qr.createDataURL(cellSize, margin)
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new Error('二维码生成失败')
  const bytes = Buffer.from(dataUrl.slice(comma + 1), 'base64')
  await mkdir(dir, { recursive: true })
  const name = `qr-${Date.now().toString(36)}-${randomUUID().replaceAll('-', '').slice(0, 16)}.gif`
  const file = join(dir, name)
  await writeFile(file, bytes, { mode: 0o600 })
  return { name, path: file, mime: 'image/gif' }
}

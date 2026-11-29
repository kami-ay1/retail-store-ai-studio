import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { decorateInputSchema, type DecorateInput } from '../shared/contracts.ts'
import { getAsset, saveAsset } from './assets.ts'
import { HttpError } from './errors.ts'

/** SVG 文本需要转义的特殊字符。 */
const escapeXml = (value: string) => value.replace(/[<>&'"]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]!)

/** 估算文本渲染宽度：中日韩字符约等于一个字宽，其余按 0.6 估算。 */
const textWidth = (text: string, fontSize: number) =>
  Array.from(text).reduce((total, char) => total + (/[\u2e80-\u9fff\uff00-\uffef]/.test(char) ? fontSize : fontSize * 0.62), 0)

/** 按目标比例中心裁剪的目标尺寸。 */
function cropSize(size: DecorateInput['size'], width: number, height: number) {
  if (size === 'square') return { width: Math.min(width, height), height: Math.min(width, height) }
  if (size === 'portrait') {
    return width / height > 9 / 16
      ? { width: Math.round(height * 9 / 16), height }
      : { width, height: Math.round(width * 16 / 9) }
  }
  return null
}

/** 从生成结果派生营销图：可选价格标签、店铺水印与社群尺寸导出。 */
export async function decorateAsset(database: DatabaseSync, directory: string, merchantId: string, value: unknown) {
  const input = decorateInputSchema.parse(value)
  if (!input.labelText && !input.watermarkText && input.size === 'original') {
    throw new HttpError(400, '请填写标签或水印文字，或选择导出尺寸')
  }
  const source = getAsset(database, merchantId, input.sourceAssetId)
  if (source.kind !== 'result') throw new HttpError(400, '只能从生成作品制作营销图')
  const bytes = await readFile(resolve(directory, 'uploads', source.filename))
  const metadata = await sharp(bytes).metadata()
  const width = metadata.width ?? 0, height = metadata.height ?? 0
  if (!width || !height) throw new HttpError(500, '生成结果图片缺少尺寸信息')
  // sharp 先缩放再合成，覆盖层必须按缩放后的输出尺寸绘制。
  const target = cropSize(input.size, width, height) ?? { width, height }
  const fontSize = Math.max(20, Math.min(56, Math.round(target.width / 16)))
  const composites: Array<{ input: Buffer }> = []
  if (input.labelText) {
    const text = escapeXml(input.labelText)
    const labelWidth = Math.round(textWidth(input.labelText, fontSize) + fontSize * 1.2)
    const labelHeight = Math.round(fontSize * 1.7)
    const margin = Math.round(target.width / 24)
    const svg = `<svg width="${target.width}" height="${target.height}" xmlns="http://www.w3.org/2000/svg">
      <rect x="${margin}" y="${target.height - labelHeight - margin}" width="${labelWidth}" height="${labelHeight}" rx="${Math.round(labelHeight / 2)}" fill="#1d1d1b" fill-opacity="0.78"/>
      <text x="${margin + labelWidth / 2}" y="${target.height - margin - labelHeight / 2}" font-family="'Microsoft YaHei','PingFang SC',sans-serif" font-size="${fontSize}" fill="#ffffff" text-anchor="middle" dominant-baseline="central">${text}</text>
    </svg>`
    composites.push({ input: Buffer.from(svg) })
  }
  if (input.watermarkText) {
    const text = escapeXml(input.watermarkText)
    const markSize = Math.max(14, Math.min(36, Math.round(target.width / 30)))
    const margin = Math.round(target.width / 24)
    const baseline = Math.round(target.height - margin - (input.labelText ? fontSize * 1.7 + margin / 2 : 0))
    const svg = `<svg width="${target.width}" height="${target.height}" xmlns="http://www.w3.org/2000/svg">
      <text x="${target.width - margin}" y="${baseline}" font-family="'Microsoft YaHei','PingFang SC',sans-serif" font-size="${markSize}" fill="#ffffff" fill-opacity="0.88" stroke="#000000" stroke-opacity="0.30" stroke-width="${Math.max(1, Math.round(markSize / 14))}" paint-order="stroke" text-anchor="end" dominant-baseline="central">${text}</text>
    </svg>`
    composites.push({ input: Buffer.from(svg) })
  }
  let pipeline = sharp(bytes)
  if (target.width !== width || target.height !== height) pipeline = pipeline.resize({ ...target, fit: 'cover', position: 'centre' })
  if (composites.length) pipeline = pipeline.composite(composites)
  const output = await pipeline.jpeg({ quality: 90, mozjpeg: true }).toBuffer()
  return saveAsset(database, directory, merchantId, 'result', `${source.name}-营销版`, output)
}

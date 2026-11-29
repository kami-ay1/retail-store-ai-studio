import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { z } from 'zod'
import { openDatabase } from '../../server/database.ts'
import { saveAsset } from '../../server/assets.ts'
import { decorateAsset } from '../../server/decorate.ts'

const fixture = () => readFileSync(new URL('../fixtures/upload-image.jpg', import.meta.url))

test('营销图带价格标签与水印并按所选尺寸导出', async () => {
  const root = resolve('work/tests/decorate'); mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(resolve(root, 'run-')), database = openDatabase(resolve(directory, 'test.sqlite'))
  const merchantId = randomUUID()
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(merchantId, '营销图验收', new Date().toISOString())
  const source = await saveAsset(database, directory, merchantId, 'result', '搭配图-test00001', fixture())
  const decorated = await decorateAsset(database, directory, merchantId, {
    sourceAssetId: source.id, labelText: '¥199.00', watermarkText: 'DIANDA 门店', size: 'square',
  })
  assert.equal(decorated.kind, 'result')
  assert.equal(decorated.mime, 'image/jpeg')
  assert.equal(decorated.width, Math.min(source.width, source.height), '方形导出按短边中心裁剪')
  assert.equal(decorated.height, decorated.width)
  assert.notEqual(decorated.id, source.id)
  const stored = z.object({ filename: z.string() }).parse(database.prepare('SELECT filename FROM assets WHERE id=?').get(decorated.id))
  const bytes = await sharp(resolve(directory, 'uploads', stored.filename)).raw().toBuffer({ resolveWithObject: true })
  assert.ok(bytes.data.length > 0)
  database.close()
})

test('竖屏导出按 9:16 中心裁剪', async () => {
  const root = resolve('work/tests/decorate'); mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(resolve(root, 'run-')), database = openDatabase(resolve(directory, 'test.sqlite'))
  const merchantId = randomUUID()
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(merchantId, '竖屏导出验收', new Date().toISOString())
  const wide = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#4a6741' } }).jpeg().toBuffer()
  const source = await saveAsset(database, directory, merchantId, 'result', '搭配图-test00002', wide)
  const decorated = await decorateAsset(database, directory, merchantId, { sourceAssetId: source.id, labelText: '', watermarkText: '门店', size: 'portrait' })
  assert.equal(decorated.width, Math.round(600 * 9 / 16))
  assert.equal(decorated.height, 600)
  database.close()
})

test('只能从本店生成结果制作营销图', async () => {
  const root = resolve('work/tests/decorate'); mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(resolve(root, 'run-')), database = openDatabase(resolve(directory, 'test.sqlite'))
  const merchantId = randomUUID(), otherMerchant = randomUUID()
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(merchantId, '归属验收A', new Date().toISOString())
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(otherMerchant, '归属验收B', new Date().toISOString())
  const modelAsset = await saveAsset(database, directory, merchantId, 'model', '模特图.jpg', fixture())
  const source = await saveAsset(database, directory, merchantId, 'result', '搭配图-test00003', fixture())
  await assert.rejects(decorateAsset(database, directory, merchantId, { sourceAssetId: modelAsset.id, labelText: '¥1', size: 'original' }), { status: 400 })
  await assert.rejects(decorateAsset(database, directory, otherMerchant, { sourceAssetId: source.id, labelText: '¥1', size: 'original' }), { status: 404 })
  await assert.rejects(decorateAsset(database, directory, merchantId, { sourceAssetId: source.id, labelText: '', watermarkText: '', size: 'original' }), { status: 400 })
  database.close()
})

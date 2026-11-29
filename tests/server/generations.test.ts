import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase } from '../../server/database.ts'
import { composeImagePrompt, listGenerations } from '../../server/generations.ts'
import { generationInputSchema, type GenerationInput, type Product } from '../../shared/contracts.ts'

const baseInput: GenerationInput = generationInputSchema.parse({
  requestKey: randomUUID(), productId: randomUUID(), productVersion: 1,
  modelAssetId: randomUUID(), productAssetId: randomUUID(),
  scene: '自然光通勤', style: '简洁电商摄影', instructions: '', ratio: '3:4',
})

const product: Product = { id: baseInput.productId, sku: 'PROMPT-1', name: '白色衬衫', category: '上衣', color: '白', material: '棉', priceCents: 10000, stock: 3, description: '通勤款', imageAssetId: null, version: 1, updatedAt: new Date().toISOString() }

test('提示词包含商品快照与所选画幅', () => {
  for (const ratio of ['3:4', '1:1', '9:16', '16:9'] as const) {
    const prompt = composeImagePrompt(product, { ...baseInput, ratio })
    assert.ok(prompt.includes(ratio), `画幅 ${ratio} 应出现在提示词中`)
    assert.ok(prompt.includes('PROMPT-1'), '商品编码应出现在提示词中')
  }
})

test('画幅协议只接受支持的四类，候选数量限制在 1-4', () => {
  assert.throws(() => generationInputSchema.parse({ ...baseInput, ratio: '4:5' }))
  assert.throws(() => generationInputSchema.parse({ ...baseInput, candidates: 0 }))
  assert.throws(() => generationInputSchema.parse({ ...baseInput, candidates: 5 }))
  for (const ratio of ['1:1', '9:16', '16:9'] as const) {
    assert.equal(generationInputSchema.parse({ ...baseInput, ratio }).ratio, ratio)
  }
  assert.equal(generationInputSchema.parse({ ...baseInput, candidates: 3 }).candidates, 3)
})

test('历史任务缺少候选数量时按 1 张解码，不影响列表读取', () => {
  const root = resolve('work/tests/generations'); mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(resolve(root, 'run-')), database = openDatabase(resolve(directory, 'test.sqlite'))
  const merchantId = randomUUID(), taskId = randomUUID(), now = new Date().toISOString()
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(merchantId, '旧任务兼容验收', now)
  // 历史任务没有 candidates 字段
  const legacyInput = { requestKey: randomUUID(), productId: product.id, productVersion: 1, modelAssetId: randomUUID(), productAssetId: randomUUID(), scene: '通勤', style: '自然', instructions: '', ratio: '3:4' }
  database.prepare("INSERT INTO generations(id,merchantId,requestKey,status,input,product,prompt,createdAt,updatedAt) VALUES(?,?,?,'queued',?,?,?,?,?)")
    .run(taskId, merchantId, 'legacy-key', JSON.stringify(legacyInput), JSON.stringify(product), '旧提示词', now, now)
  const rows = listGenerations(database, merchantId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].input.candidates, 1)
  assert.equal(rows[0].input.ratio, '3:4')
  database.close()
})

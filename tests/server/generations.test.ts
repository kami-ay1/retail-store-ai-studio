import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase } from '../../server/database.ts'
import { composeImagePrompt, GenerationWorker, getGeneration, listGenerations } from '../../server/generations.ts'
import { saveAsset } from '../../server/assets.ts'
import type { ImageGenerator } from '../../server/image.ts'
import { HttpError } from '../../server/errors.ts'
import { saveProduct } from '../../server/catalog.ts'
import { generationInputSchema, type GenerationInput, type Product } from '../../shared/contracts.ts'
import { waitFor } from '../support/endpoint.ts'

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

// 以下任务测试向队列注入生图函数，验证领取、逐张生成与失败保存，不代表真实生图模型的表现。
const fixture = () => readFileSync(new URL('../fixtures/upload-image.jpg', import.meta.url))
const root = resolve('work/tests/generations'); mkdirSync(root, { recursive: true })

/** 建立一条排队任务：模特图与商品图各一张，商品有库存。 */
async function queuedTask(candidates: number) {
  const database = openDatabase(resolve(mkdtempSync(resolve(root, 'run-')), 'test.sqlite'))
  const directory = mkdtempSync(resolve(root, 'files-')), merchantId = randomUUID()
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(merchantId, '图片任务验收', new Date().toISOString())
  const model = await saveAsset(database, directory, merchantId, 'model', '模特图.jpg', fixture())
  const productImage = await saveAsset(database, directory, merchantId, 'product', '商品图.jpg', fixture())
  const item = saveProduct(database, merchantId, { sku: 'W-1', name: '白色衬衫', category: '上衣', color: '白色', material: '棉', priceCents: 10000, stock: 3, description: '通勤款', imageAssetId: null })
  const input = generationInputSchema.parse({ requestKey: randomUUID(), productId: item.id, productVersion: item.version, modelAssetId: model.id, productAssetId: productImage.id, scene: '自然光通勤', style: '简洁电商摄影', instructions: '', ratio: '1:1', candidates })
  const id = randomUUID(), now = new Date().toISOString()
  database.prepare("INSERT INTO generations(id,merchantId,requestKey,status,input,product,prompt,createdAt,updatedAt) VALUES(?,?,?,'queued',?,?,?,?,?)")
    .run(id, merchantId, input.requestKey, JSON.stringify(input), JSON.stringify(item), composeImagePrompt(item, input), now, now)
  return { database, directory, merchantId, id, item, input }
}

type ImageResult = Awaited<ReturnType<ImageGenerator>>

/** 记录调用参数的生图函数，由测试决定每次调用的结果。 */
function fakeGenerator(behaviour: (call: number) => ImageResult | Promise<ImageResult>) {
  const calls: Array<Parameters<ImageGenerator>[0]> = []
  const generate: ImageGenerator = async parameters => { calls.push(parameters); return await behaviour(calls.length) }
  return { generate, calls }
}

/** 领取并执行这条任务，等待它离开排队与运行状态。 */
async function executeTask(task: Awaited<ReturnType<typeof queuedTask>>, generate: ImageGenerator) {
  const worker = new GenerationWorker(task.database, task.directory, generate)
  worker.wake()
  const done = await waitFor(() => getGeneration(task.database, task.merchantId, task.id), run => run.status !== 'queued' && run.status !== 'running', '图片任务')
  worker.stop()
  return done
}

test('任务按候选数量逐张调用生图接口，参考图顺序与提示词一致，结果保存为素材', async () => {
  const task = await queuedTask(2)
  const generator = fakeGenerator(async () => ({ bytes: fixture() }))
  const done = await executeTask(task, generator.generate)
  assert.equal(done.status, 'succeeded'); assert.equal(done.resultAssetIds.length, 2)
  assert.equal(generator.calls.length, 2)
  for (const call of generator.calls) {
    assert.equal(call.prompt, composeImagePrompt(task.item, task.input))
    assert.equal(call.ratio, '1:1')
    assert.deepEqual(call.references.map(item => item.mime), ['image/jpeg', 'image/jpeg'])
    assert.ok(call.references.every(item => item.bytes.equals(fixture())))
  }
  const names = task.database.prepare("SELECT name FROM assets WHERE kind='result' ORDER BY name").all().map(row => String(row.name))
  assert.deepEqual(names, [`搭配图-${task.id.slice(0, 8)}-1`, `搭配图-${task.id.slice(0, 8)}-2`])
  assert.equal(getGeneration(task.database, task.merchantId, task.id).product.id, task.item.id)
  task.database.close()
})

test('部分候选失败时保留已完成的结果并记录原因', async () => {
  const task = await queuedTask(3)
  const generator = fakeGenerator(async call => { if (call === 2) throw new HttpError(502, '生图接口调用失败'); return { bytes: fixture() } })
  const done = await executeTask(task, generator.generate)
  assert.equal(done.status, 'succeeded'); assert.equal(done.resultAssetIds.length, 2)
  assert.equal(generator.calls.length, 3, '单张失败后继续生成其余候选')
  const errors = task.database.prepare("SELECT payload FROM events WHERE entityId=? AND kind='error'").all(task.id).map(row => JSON.parse(String(row.payload)) as { text: string })
  assert.equal(errors.length, 1)
  assert.equal(errors[0]?.text, '第 2 张候选生成失败：生图接口调用失败')
  task.database.close()
})

test('第一张候选就失败时任务标记为失败，不产生素材', async () => {
  const task = await queuedTask(3)
  const generator = fakeGenerator(async () => { throw new HttpError(502, '生图接口未能生成图片') })
  const done = await executeTask(task, generator.generate)
  assert.equal(done.status, 'failed'); assert.equal(done.error, '生图接口未能生成图片')
  assert.equal(done.resultAssetIds.length, 0); assert.equal(generator.calls.length, 1)
  assert.equal(task.database.prepare("SELECT COUNT(*) AS count FROM assets WHERE kind='result'").get()?.count, 0)
  task.database.close()
})

test('生图接口只返回非白名单地址时任务失败', async () => {
  const task = await queuedTask(1)
  const done = await executeTask(task, fakeGenerator(async () => ({ url: 'https://example.com/out.png' })).generate)
  assert.equal(done.status, 'failed'); assert.equal(done.error, '图像结果未返回支持的图片地址')
  task.database.close()
})

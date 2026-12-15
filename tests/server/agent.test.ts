import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../server/database.ts'
import { getProduct, saveProduct } from '../../server/catalog.ts'
import { agentSystemPrompt, createAgentModel, executeAgentTool, getAgentRun, startAgentRun } from '../../server/agent.ts'
import { chatCompletion, listenEndpoint, toolCallMessage, waitFor, type RecordedRequest } from '../support/endpoint.ts'

// 以下关于 Agent 对话的测试使用本地假接口返回预设的工具调用，验证的是服务端的调用链路，
// 不代表真实模型的表现，也不计入模型联调结果。
const chatRequestSchema = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.string().nullable(), tool_call_id: z.string().optional() })),
  tools: z.array(z.object({ function: z.object({ name: z.string(), parameters: z.unknown() }) })).nullish(),
})
const plan = (productId: string, productVersion: number) => ({ productId, productVersion, title: '自然光通勤', scene: '城市街道', style: '自然真实', instructions: '保留棉质纹理', rationale: '使用店内有库存的白色棉质衬衫。' })

function openWorkspace(label: string) {
  const root = resolve('work/tests/agent'); mkdirSync(root, { recursive: true })
  const database = openDatabase(resolve(mkdtempSync(resolve(root, 'run-')), 'test.sqlite'))
  const merchantId = randomUUID()
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(merchantId, label, new Date().toISOString())
  const product = saveProduct(database, merchantId, { sku: 'A1', name: '棉质衬衫', category: '衬衫', color: '白色', material: '棉', priceCents: 10000, stock: 5, description: '通勤款', imageAssetId: null })
  return { database, merchantId, product }
}

/** 按顺序返回预设回复的对话接口，超出预设轮数直接报错。 */
async function chatEndpoint(turns: unknown[]) {
  let turn = 0
  return listenEndpoint(() => {
    const next = turns[turn]
    turn += 1
    const failure = z.object({ status: z.number(), body: z.unknown() }).safeParse(next)
    return failure.success ? { status: failure.data.status, body: failure.data.body } : { status: 200, body: chatCompletion(next) }
  })
}

/** 用注入的对话模型发起一次策划，等待它离开运行状态。 */
async function runAgent(database: ReturnType<typeof openWorkspace>['database'], merchantId: string, endpointUrl: string) {
  const started = startAgentRun(database, merchantId, { request: '准备通勤搭配' }, undefined, createAgentModel(`${endpointUrl}/v1`, 'test-key', 'endpoint-model'))
  return waitFor(() => getAgentRun(database, merchantId, started.id), run => run.status !== 'running', 'Agent 运行')
}

const requestData = (request: RecordedRequest) => chatRequestSchema.parse(request.body)

test('工具只能读取本店商品，未知工具被明确拒绝', () => {
  const root = resolve('work/tests/agent'); mkdirSync(root, { recursive: true })
  const database = openDatabase(resolve(mkdtempSync(resolve(root, 'run-')), 'test.sqlite'))
  const owner = randomUUID(), other = randomUUID(), runId = randomUUID()
  for (const id of [owner, other]) database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(id, '工具权限验收', new Date().toISOString())
  database.prepare('INSERT INTO agentRuns VALUES(?,?,?,\'running\',?)').run(runId, owner, '准备通勤搭配', new Date().toISOString())
  const product = saveProduct(database, other, { sku: 'B1', name: '其他商家商品', category: '上衣', color: '蓝色', material: '棉', priceCents: 12000, stock: 2, description: '', imageAssetId: null })
  assert.throws(() => executeAgentTool(database, owner, runId, { id: 'cross-merchant', type: 'function', function: { name: 'get_product', arguments: JSON.stringify({ productId: product.id }) } }), { status: 404 })
  assert.throws(() => executeAgentTool(database, owner, runId, { id: 'unknown', type: 'function', function: { name: 'delete_all_products', arguments: '{}' } }), { status: 422 })
  database.close()
})

test('方案引用真实商品版本，保存方案不会产生图片任务', () => {
  const root = resolve('work/tests/agent'); mkdirSync(root, { recursive: true })
  const database = openDatabase(resolve(mkdtempSync(resolve(root, 'run-')), 'test.sqlite'))
  const merchantId = randomUUID(), runId = randomUUID()
  database.prepare('INSERT INTO merchants VALUES(?,?,?)').run(merchantId, '搭配方案验收', new Date().toISOString())
  database.prepare('INSERT INTO agentRuns VALUES(?,?,?,\'running\',?)').run(runId, merchantId, '准备通勤搭配', new Date().toISOString())
  const product = saveProduct(database, merchantId, { sku: 'A1', name: '棉质衬衫', category: '衬衫', color: '白色', material: '棉', priceCents: 10000, stock: 5, description: '', imageAssetId: null })
  const input = { productId: product.id, productVersion: product.version, title: '自然光通勤', scene: '城市街道', style: '自然真实', instructions: '保留棉质纹理', rationale: '使用店内有库存的白色棉质衬衫。' }
  executeAgentTool(database, merchantId, runId, { id: 'plan-1', type: 'function', function: { name: 'propose_outfit', arguments: JSON.stringify(input) } })
  assert.equal(getAgentRun(database, merchantId, runId).plans.length, 1)
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM generations').get()?.count, 0)
  assert.throws(() => executeAgentTool(database, merchantId, runId, { id: 'plan-2', type: 'function', function: { name: 'propose_outfit', arguments: JSON.stringify({ ...input, productVersion: 99 }) } }), { status: 409 })
  database.close()
})

test('模型依次调用三个工具读取真实商品并保存方案，过程写入事件', async context => {
  const { database, merchantId, product } = openWorkspace('Agent 工具调用验收')
  const endpoint = await chatEndpoint([
    toolCallMessage('call_1', 'search_products', { query: '' }),
    toolCallMessage('call_2', 'get_product', { productId: product.id }),
    toolCallMessage('call_3', 'propose_outfit', plan(product.id, product.version)),
    { role: 'assistant', content: '已为这件衬衫准备好搭配方案。' },
  ])
  context.after(async () => { await endpoint.close(); database.close() })
  const run = await runAgent(database, merchantId, endpoint.url)
  assert.equal(run.status, 'completed')
  assert.equal(run.plans.length, 1)
  assert.equal(run.plans[0]?.productId, product.id); assert.equal(run.plans[0]?.productVersion, product.version)
  assert.deepEqual(run.events.map(event => event.kind), ['status', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'answer', 'status'])
  const listed = run.events.find(event => event.kind === 'tool_result' && event.tool === 'search_products')
  assert.deepEqual(z.object({ products: z.array(z.object({ sku: z.string() })) }).parse(listed?.data).products.map(item => item.sku), ['A1'])

  assert.equal(endpoint.requests.length, 4)
  const first = requestData(endpoint.requests[0]!), second = requestData(endpoint.requests[1]!)
  assert.equal(endpoint.requests[0]?.url, '/v1/chat/completions')
  assert.equal(endpoint.requests[0]?.headers.authorization, 'Bearer test-key')
  assert.equal(first.model, 'endpoint-model')
  assert.equal(first.messages[0]?.role, 'system'); assert.equal(first.messages[0]?.content, agentSystemPrompt)
  assert.equal(first.messages[1]?.role, 'user'); assert.equal(first.messages[1]?.content, '准备通勤搭配')
  assert.deepEqual(first.tools?.map(item => item.function.name), ['search_products', 'get_product', 'propose_outfit'])
  assert.ok(!endpoint.requests[0]?.raw.includes(merchantId), '商家身份不出现在发给模型的请求中')
  // 模型拿到的工具结果是数据库中的真实商品，而不是商家自行提供的资料。
  const returned = second.messages.at(-1)
  assert.equal(returned?.role, 'tool'); assert.equal(returned?.tool_call_id, 'call_1')
  assert.equal(JSON.parse(returned?.content ?? '').products[0].id, product.id)
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM generations').get()?.count, 0)
})

test('业务校验失败交还给模型，模型修正参数后完成策划', async context => {
  const { database, merchantId, product } = openWorkspace('Agent 业务纠错验收')
  const endpoint = await chatEndpoint([
    toolCallMessage('call_1', 'propose_outfit', plan(product.id, 99)),
    toolCallMessage('call_2', 'get_product', { productId: product.id }),
    toolCallMessage('call_3', 'propose_outfit', plan(product.id, product.version)),
    { role: 'assistant', content: '已按最新商品版本保存方案。' },
  ])
  context.after(async () => { await endpoint.close(); database.close() })
  const run = await runAgent(database, merchantId, endpoint.url)
  assert.equal(run.status, 'completed', run.events.at(-1)?.text)
  assert.equal(run.plans.length, 1); assert.equal(run.plans[0]?.productVersion, product.version)
  const rejected = run.events.find(event => event.kind === 'tool_result' && event.tool === 'propose_outfit')
  assert.deepEqual(rejected?.data, { error: '方案中的商品已变化或暂不可售，请重新读取商品' })
  assert.equal(JSON.parse(requestData(endpoint.requests[1]!).messages.at(-1)?.content ?? '').error, '方案中的商品已变化或暂不可售，请重新读取商品')
})

test('模型请求未注册的工具时不会执行，并留下可检查的记录', async context => {
  const { database, merchantId, product } = openWorkspace('Agent 工具边界验收')
  const endpoint = await chatEndpoint([toolCallMessage('call_1', 'delete_all_products', { sure: true }), { role: 'assistant', content: '没有可用的删除工具。' }])
  context.after(async () => { await endpoint.close(); database.close() })
  const run = await runAgent(database, merchantId, endpoint.url)
  assert.equal(run.status, 'completed')
  const rejected = run.events.find(event => event.kind === 'error')
  assert.equal(rejected?.tool, 'delete_all_products'); assert.ok(rejected?.text.includes('未执行'))
  assert.equal(run.events.filter(event => event.kind === 'tool_call').length, 0)
  assert.equal(getProduct(database, merchantId, product.id).name, '棉质衬衫', '商品未被改动')
  assert.ok(requestData(endpoint.requests[1]!).messages.at(-1)?.content?.includes('delete_all_products'))
})

test('接口鉴权失败时运行标记为失败并给出排查提示', async context => {
  const { database, merchantId } = openWorkspace('Agent 接口失败验收')
  const endpoint = await chatEndpoint([{ status: 401, body: { error: { message: 'Invalid API key provided', code: 'invalid_api_key' } } }])
  context.after(async () => { await endpoint.close(); database.close() })
  const run = await runAgent(database, merchantId, endpoint.url)
  assert.equal(run.status, 'failed')
  assert.equal(endpoint.requests.length, 1)
  assert.ok(run.events.at(-1)?.text.includes('模型接口未通过鉴权'))
  assert.ok(run.events.at(-1)?.text.includes('Invalid API key provided'))
})

test('超过轮次或工具调用上限时明确失败，不无限循环', async context => {
  const { database, merchantId, product } = openWorkspace('Agent 上限验收')
  let turn = 0
  const endpoint = await listenEndpoint(() => {
    turn += 1
    // 每轮同时发起三个工具调用，第五轮后累计超过 16 次上限。
    return { status: 200, body: chatCompletion({ role: 'assistant', content: null, tool_calls: [1, 2, 3].map(index => ({ id: `call_${turn}_${index}`, type: 'function', function: { name: 'get_product', arguments: JSON.stringify({ productId: product.id }) } })) }) }
  })
  context.after(async () => { await endpoint.close(); database.close() })
  const model = createAgentModel(`${endpoint.url}/v1`, 'test-key', 'endpoint-model')
  const overflowing = startAgentRun(database, merchantId, { request: '重复读取商品' }, undefined, model)
  const first = await waitFor(() => getAgentRun(database, merchantId, overflowing.id), run => run.status !== 'running', 'Agent 运行')
  assert.equal(first.status, 'failed'); assert.ok(first.events.at(-1)?.text.includes('超过单次工具调用上限'))
  assert.equal(endpoint.requests.length, 6, '第六轮达到上限后不再请求模型')

  let single = 0
  const looping = await listenEndpoint(() => ({ status: 200, body: chatCompletion(toolCallMessage(`call_loop_${single++}`, 'get_product', { productId: product.id })) }))
  context.after(async () => { await looping.close() })
  const endless = startAgentRun(database, merchantId, { request: '继续读取商品' }, undefined, createAgentModel(`${looping.url}/v1`, 'test-key', 'endpoint-model'))
  const second = await waitFor(() => getAgentRun(database, merchantId, endless.id), run => run.status !== 'running', 'Agent 运行')
  assert.equal(second.status, 'failed'); assert.equal(second.events.at(-1)?.text, 'Agent 未在限定轮次内完成策划')
  assert.equal(looping.requests.length, 8, '模型推理轮数不超过 8 轮')
})

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { APICallError, generateText, stepCountIs, tool } from 'ai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { z } from 'zod'
import { agentRunSchema, getProductSchema, planInputSchema, planSchema, searchProductsSchema } from '../shared/contracts.ts'
import { appendEvent } from './database.ts'
import { getProduct, searchProducts } from './catalog.ts'
import { config, integrationStatus } from './config.ts'
import { HttpError } from './errors.ts'
import { ProductSearch } from './product-search.ts'

/** Agent 的工作要求，随代码一起维护，作为对话的系统提示词。 */
export const agentSystemPrompt = readFileSync(new URL('./agent-prompt.md', import.meta.url), 'utf8')

/** 模型发出的工具调用：工具名与 JSON 字符串参数。 */
export type AgentToolCall = { id?: string; type?: string; function: { name: string; arguments: string } }

/** 一次策划允许的模型推理轮数与工具调用次数上限。 */
const stepLimit = 8, toolCallLimit = 16

/** 按工具名称分发已解析的参数，未知工具明确拒绝。 */
function dispatchTool(database: DatabaseSync, merchantId: string, runId: string, name: string, argumentsValue: unknown, productSearch: ProductSearch) {
  if (name === 'search_products') {
    const input = searchProductsSchema.parse(argumentsValue)
    // 空查询明确表示列出本店商品；有自然语言要求时执行真实向量检索。
    if (!input.query) return { products: searchProducts(database, merchantId, input) }
    return productSearch.search(merchantId, input).then(result => ({ products: result.results.map(item => item.product) }))
  }
  if (name === 'get_product') return { product: getProduct(database, merchantId, getProductSchema.parse(argumentsValue).productId) }
  if (name === 'propose_outfit') {
    const input = planInputSchema.parse(argumentsValue)
    const product = getProduct(database, merchantId, input.productId)
    if (product.version !== input.productVersion || product.stock < 1) throw new HttpError(409, '方案中的商品已变化或暂不可售，请重新读取商品')
    const plan = planSchema.parse({ ...input, id: randomUUID(), createdAt: new Date().toISOString() })
    database.prepare('INSERT INTO plans(id,merchantId,agentRunId,data,createdAt) VALUES(?,?,?,?,?)')
      .run(plan.id, merchantId, runId, JSON.stringify(plan), plan.createdAt)
    return { plan, requiresMerchantReview: true }
  }
  throw new HttpError(422, `Agent 请求了未授权的工具：${name}`)
}

/** Agent 工具只接受有限业务参数，商家身份由当前运行上下文固定。 */
export function executeAgentTool(database: DatabaseSync, merchantId: string, runId: string, call: AgentToolCall, productSearch = new ProductSearch(database)) {
  return dispatchTool(database, merchantId, runId, call.function.name, JSON.parse(call.function.arguments), productSearch)
}

/** 提供给模型的三个业务工具。参数中没有商家身份，每次调用与返回都记录到事件。 */
function agentTools(database: DatabaseSync, merchantId: string, runId: string, productSearch: ProductSearch, state: { calls: number; fatal?: unknown }) {
  const registered = <S extends z.ZodType>(name: string, description: string, inputSchema: S) => tool({
    description, inputSchema,
    execute: async (input: unknown) => {
      state.calls += 1
      if (state.calls > toolCallLimit) { state.fatal = new Error('Agent 超过单次工具调用上限'); throw state.fatal }
      appendEvent(database, merchantId, 'agent', runId, 'tool_call', { text: '正在调用业务工具', tool: name, data: input })
      try {
        const result = await dispatchTool(database, merchantId, runId, name, input, productSearch)
        appendEvent(database, merchantId, 'agent', runId, 'tool_result', { text: '业务工具已返回真实数据', tool: name, data: result })
        return result
      } catch (error) {
        if (!(error instanceof HttpError)) throw state.fatal = error
        // 业务校验失败交还给模型，由模型说明原因或改用其他商品，不中断策划。
        appendEvent(database, merchantId, 'agent', runId, 'tool_result', { text: `业务工具返回错误：${error.message}`, tool: name, data: { error: error.message } })
        return { error: error.message }
      }
    },
  })
  return {
    search_products: registered('search_products', '按自然语言要求检索本店商品，可按品类和库存过滤。query 传空字符串表示浏览本店商品。', searchProductsSchema),
    get_product: registered('get_product', '读取当前店铺单件商品的完整资料和最新版本。', getProductSchema),
    propose_outfit: registered('propose_outfit', '保存一份搭配方案供商家检查，不执行图片生成。productId 与 productVersion 必须来自工具返回结果。', planInputSchema),
  }
}

/** 连接任意 OpenAI 兼容接口上的对话模型。 */
export function createAgentModel(baseUrl: string, apiKey: string, model: string) {
  return createOpenAICompatible({ name: 'dianda-agent', baseURL: baseUrl, apiKey }).chatModel(model)
}

/** Agent 就绪时返回对话模型；未配置时明确拒绝，不返回替代结果。 */
export function getAgentModel() {
  if (!integrationStatus().agentReady) throw new HttpError(503, '尚未配置 Agent 模型，请在 .env 中填写 LLM_API_KEY 与 LLM_MODEL 后重启服务')
  return createAgentModel(config.LLM_BASE_URL, config.LLM_API_KEY, config.LLM_MODEL)
}

/** 把模型调用失败转换成可据此排查的提示，保留接口返回的原始信息。 */
export function describeModelFailure(error: unknown) {
  if (APICallError.isInstance(error)) {
    const detail = error.message ? `：${error.message}` : ''
    if (error.statusCode === 401) return `模型接口未通过鉴权，请检查接口密钥${detail}`
    if (error.statusCode === 403) return `模型接口拒绝访问，请确认密钥权限或账号额度${detail}`
    if (error.statusCode === 404) return `模型接口找不到该模型，请检查接口地址与模型名称${detail}`
    if (error.statusCode === 429) return `模型接口请求过多或额度不足，请稍后重试${detail}`
    return `模型接口调用失败${error.statusCode ? `（HTTP ${error.statusCode}）` : ''}${detail}`
  }
  if (error instanceof Error && /AbortError|TimeoutError/.test(error.name)) return '模型响应超时，请稍后重试'
  if (error instanceof Error && error.name === 'AI_RetryError') return `模型接口多次调用失败，请检查接口地址与网络：${error.message}`
  return error instanceof Error ? error.message : '模型调用发生未知错误'
}

/** 获取一次 Agent 运行及其实际工具调用记录。 */
export function getAgentRun(database: DatabaseSync, merchantId: string, id: string) {
  const row = database.prepare('SELECT id,request,status,createdAt FROM agentRuns WHERE merchantId=? AND id=?').get(merchantId, id)
  if (!row) throw new HttpError(404, 'Agent 记录不存在')
  const events = database.prepare("SELECT id,kind,payload,createdAt FROM events WHERE merchantId=? AND entityId=? AND entityType='agent' ORDER BY id")
    .all(merchantId, id).map(event => {
      const stored = z.object({ id: z.number(), kind: z.string(), payload: z.string(), createdAt: z.string() }).parse(event)
      return { id: stored.id, kind: stored.kind, createdAt: stored.createdAt, ...z.record(z.string(), z.unknown()).parse(JSON.parse(stored.payload)) }
    })
  const plans = database.prepare('SELECT data FROM plans WHERE merchantId=? AND agentRunId=? ORDER BY createdAt').all(merchantId, id)
    .map(item => planSchema.parse(JSON.parse(z.string().parse(item.data))))
  return agentRunSchema.parse({ ...row, events, plans })
}

/** 商家可以重新查看已有策划记录。 */
export function listAgentRuns(database: DatabaseSync, merchantId: string) {
  return database.prepare('SELECT id FROM agentRuns WHERE merchantId=? ORDER BY createdAt DESC LIMIT 20').all(merchantId)
    .map(item => getAgentRun(database, merchantId, z.string().parse(item.id)))
}

/** 发起一次真实模型对话：模型通过工具调用查询本店商品并准备搭配方案。 */
export function startAgentRun(database: DatabaseSync, merchantId: string, value: unknown, productSearch = new ProductSearch(database), model = getAgentModel()) {
  const input = z.object({ request: z.string().trim().min(2).max(2000) }).parse(value)
  if (database.prepare("SELECT id FROM agentRuns WHERE merchantId=? AND status='running'").get(merchantId)) throw new HttpError(409, '当前还有搭配策划正在进行')
  const id = randomUUID()
  database.prepare("INSERT INTO agentRuns(id,merchantId,request,status,createdAt) VALUES(?,?,?,'running',?)").run(id, merchantId, input.request, new Date().toISOString())
  appendEvent(database, merchantId, 'agent', id, 'status', { text: '正在理解搭配要求并查询本店商品' })
  const run = async () => {
    const state = { calls: 0, fatal: undefined as unknown }
    const result = await generateText({
      model, system: agentSystemPrompt, prompt: input.request, abortSignal: AbortSignal.timeout(180_000),
      tools: agentTools(database, merchantId, id, productSearch, state),
      // 工具出现意外错误时在当前这一步停下，不让模型基于残缺结果继续策划。
      stopWhen: [stepCountIs(stepLimit), () => state.fatal !== undefined],
      onStepFinish: async event => {
        for (const call of event.toolCalls) {
          // 模型给出的工具名或参数无效时 SDK 不会执行，只把错误回给模型纠正；这里留下可检查的记录。
          if (call.invalid) appendEvent(database, merchantId, 'agent', id, 'error', { text: `模型发起的工具调用无效，未执行：${call.toolName}`, tool: call.toolName, data: { reason: call.error instanceof Error ? call.error.name : String(call.error) } })
        }
        if (event.text.trim()) appendEvent(database, merchantId, 'agent', id, 'answer', { text: event.text })
      },
    })
    if (state.fatal) throw state.fatal
    // 用完轮次时模型仍在要求调用工具，说明策划没有完成。
    const lastStep = result.steps.at(-1)
    if (result.finishReason === 'tool-calls' || (result.steps.length >= stepLimit && lastStep?.toolCalls.length)) throw new HttpError(502, 'Agent 未在限定轮次内完成策划')
    database.prepare("UPDATE agentRuns SET status='completed' WHERE id=?").run(id)
    appendEvent(database, merchantId, 'agent', id, 'status', { text: '搭配策划已完成，请检查并采纳方案' })
  }
  void run().then(undefined, (error: unknown) => {
    const message = describeModelFailure(error)
    database.prepare("UPDATE agentRuns SET status='failed' WHERE id=?").run(id)
    appendEvent(database, merchantId, 'agent', id, 'error', { text: message })
    console.error('Agent 策划失败', id, error)
  })
  return getAgentRun(database, merchantId, id)
}

import { createServer, type Server } from 'node:http'
import { once } from 'node:events'

export type RecordedRequest = { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body: unknown; raw: string }
type Handler = (request: RecordedRequest) => { status: number; body: unknown }

/** 启动一个记录请求的本地接口，返回预设内容，用于核对服务端调用模型接口的方式。
 * 它只验证调用链路，不代表真实模型的表现，也不计入模型联调结果。 */
export async function listenEndpoint(handler: Handler) {
  const requests: RecordedRequest[] = []
  const server: Server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    let body: unknown
    try { body = JSON.parse(raw) } catch { body = undefined }
    const record: RecordedRequest = { method: request.method, url: request.url, headers: request.headers, body, raw }
    requests.push(record)
    const result = handler(record)
    response.writeHead(result.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(result.body))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address && typeof address !== 'string' ? address.port : 0}`,
    requests,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

/** 一条符合 OpenAI 对话接口格式的回复：带工具调用时结束原因为 tool_calls，否则为 stop。 */
export function chatCompletion(message: unknown) {
  const toolCalls = typeof message === 'object' && message !== null && 'tool_calls' in message
  return {
    id: 'chatcmpl-endpoint', object: 'chat.completion', created: 1, model: 'endpoint',
    choices: [{ index: 0, message, finish_reason: toolCalls ? 'tool_calls' : 'stop', logprobs: null }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
}

/** 模型要求调用工具的回复。 */
export const toolCallMessage = (id: string, name: string, args: string | object) => ({
  role: 'assistant', content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }],
})

/** 轮询等待异步任务离开指定状态，超时即失败。 */
export async function waitFor<T>(read: () => T, done: (value: T) => boolean, label: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (done(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`${label}未在限定时间内完成`)
}

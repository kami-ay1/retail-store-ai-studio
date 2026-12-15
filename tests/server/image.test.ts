import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { createImageGenerator, type ImageApiSettings } from '../../server/image.ts'
import { listenEndpoint } from '../support/endpoint.ts'

// 使用本地假接口核对请求内容与失败处理，不代表真实生图模型的表现。
const fixture = () => readFileSync(new URL('../fixtures/upload-image.jpg', import.meta.url))
const requestSchema = z.object({ model: z.string(), prompt: z.string(), image: z.array(z.string()), size: z.string(), response_format: z.string() })
const references = [{ mime: 'image/jpeg', bytes: fixture() }, { mime: 'image/png', bytes: Buffer.from('png-bytes') }]

test('生图请求携带参考图与画幅尺寸，接口返回的图片内容原样交回', async context => {
  const endpoint = await listenEndpoint(() => ({ status: 200, body: { data: [{ b64_json: fixture().toString('base64') }] } }))
  context.after(() => endpoint.close())
  const generate = createImageGenerator({ baseUrl: `${endpoint.url}/api/v3/`, apiKey: 'image-key', model: 'image-model', sizes: { '9:16': '1080x1920' } } satisfies ImageApiSettings)
  assert.deepEqual(await generate({ prompt: '自然光通勤', ratio: '9:16', references }), { bytes: fixture() })
  const request = endpoint.requests[0]!
  assert.equal(request.method, 'POST'); assert.equal(request.url, '/api/v3/images/generations')
  assert.equal(request.headers.authorization, 'Bearer image-key')
  const body = requestSchema.parse(request.body)
  assert.equal(body.model, 'image-model'); assert.equal(body.prompt, '自然光通勤')
  assert.deepEqual(body.image, [
    `data:image/jpeg;base64,${fixture().toString('base64')}`,
    `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`,
  ])
  assert.equal(body.size, '1080x1920', '画幅尺寸可以按模型能力单独覆盖')
  assert.equal(body.response_format, 'b64_json')
  // 没有覆盖的画幅使用默认尺寸。
  for (const ratio of ['3:4', '1:1', '16:9'] as const) await generate({ prompt: '自然光通勤', ratio, references: [] })
  assert.deepEqual(endpoint.requests.slice(1).map(item => (item.body as { size: string }).size), ['1536x2048', '1664x1664', '2048x1152'])
})

test('接口报错、返回异常或无法连接时明确失败', async context => {
  const settings = { apiKey: 'image-key', model: 'image-model' }
  const unauthorized = await listenEndpoint(() => ({ status: 401, body: { error: { code: 'AuthenticationError', message: 'Invalid API key' } } }))
  const refused = await listenEndpoint(() => ({ status: 200, body: { error: { code: 'InputImageSensitiveContentDetected', message: '参考图片未通过内容审核' }, data: [] } }))
  const empty = await listenEndpoint(() => ({ status: 200, body: { data: [] } }))
  const html = await listenEndpoint(() => ({ status: 502, body: { unexpected: 'shape' } }))
  const linked = await listenEndpoint(() => ({ status: 200, body: { data: [{ url: 'https://example.com/out.png' }] } }))
  context.after(async () => { for (const endpoint of [unauthorized, refused, empty, html, linked]) await endpoint.close() })
  const input = { prompt: '自然光通勤' as const, ratio: '3:4' as const, references: [] }
  await assert.rejects(createImageGenerator({ ...settings, baseUrl: unauthorized.url })(input), { status: 502, message: '生图接口未通过鉴权，请检查接口密钥：Invalid API key' })
  await assert.rejects(createImageGenerator({ ...settings, baseUrl: refused.url })(input), { status: 502, message: '生图接口未能生成图片：参考图片未通过内容审核' })
  await assert.rejects(createImageGenerator({ ...settings, baseUrl: empty.url })(input), { status: 502, message: '生图接口未返回图片' })
  await assert.rejects(createImageGenerator({ ...settings, baseUrl: html.url })(input), { status: 502, message: '生图接口调用失败（HTTP 502）' })
  await assert.rejects(createImageGenerator({ ...settings, baseUrl: 'http://127.0.0.1:1/api/v3' })(input), { status: 502, message: '无法连接生图模型接口，请检查接口地址与网络' })
  // 接口只返回地址时交回地址，由任务执行方限制可下载的域名。
  assert.deepEqual(await createImageGenerator({ ...settings, baseUrl: linked.url })(input), { url: 'https://example.com/out.png' })
})

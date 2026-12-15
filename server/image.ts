import { z } from 'zod'
import type { GenerationRatio } from '../shared/contracts.ts'
import { config, defaultRatioSizes, integrationStatus } from './config.ts'
import { HttpError } from './errors.ts'

/** 一次生图调用的输入：提示词、画幅，以及按顺序排列的参考图。 */
export type ImageGenerator = (parameters: { prompt: string; ratio: GenerationRatio; references: Array<{ mime: string; bytes: Buffer }> }) => Promise<{ bytes: Buffer } | { url: string }>

/** 图像模型接口的连接参数。sizes 用于按模型能力覆盖各画幅的输出像素。 */
export type ImageApiSettings = { baseUrl: string; apiKey: string; model: string; sizes?: Partial<Record<GenerationRatio, string>> }

const providerError = z.object({ code: z.string().optional(), message: z.string().optional() })
const imageResponseSchema = z.object({
  data: z.array(z.object({ url: z.url().optional(), b64_json: z.string().min(1).optional() })),
  error: providerError.optional(),
})

/** 把接口返回的错误转换成可据此排查的提示。 */
function describeImageFailure(status: number, body: unknown) {
  const message = providerError.optional().nullable().safeParse((body as { error?: unknown } | null)?.error)
  const detail = message.success && message.data?.message ? `：${message.data.message}` : ''
  if (status === 401) return `生图接口未通过鉴权，请检查接口密钥${detail}`
  if (status === 403) return `生图接口拒绝访问，请确认密钥权限或账号额度${detail}`
  if (status === 404) return `生图接口找不到该模型，请检查接口地址与模型名称${detail}`
  if (status === 429) return `生图接口请求过多或额度不足，请稍后重试${detail}`
  return `生图接口调用失败（HTTP ${status}）${detail}`
}

/** 连接图像模型接口。参考图以 Base64 随请求传入，结果优先使用接口直接返回的图片内容。 */
export function createImageGenerator(settings: ImageApiSettings): ImageGenerator {
  const endpoint = `${settings.baseUrl.replace(/\/+$/, '')}/images/generations`
  return async ({ prompt, ratio, references }) => {
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
        body: JSON.stringify({
          model: settings.model, prompt,
          image: references.map(item => `data:${item.mime};base64,${item.bytes.toString('base64')}`),
          size: { ...defaultRatioSizes, ...settings.sizes }[ratio], response_format: 'b64_json',
        }),
        signal: AbortSignal.timeout(180_000),
      })
    } catch (error) {
      if (error instanceof Error && /AbortError|TimeoutError/.test(error.name)) throw new HttpError(504, '生图模型响应超时，请稍后重试')
      throw new HttpError(502, '无法连接生图模型接口，请检查接口地址与网络')
    }
    const text = await response.text()
    let body: unknown
    try { body = JSON.parse(text) } catch { body = undefined }
    if (!response.ok) throw new HttpError(502, describeImageFailure(response.status, body))
    const parsed = imageResponseSchema.safeParse(body)
    // 接口用 200 加 error 字段表示整次生成失败时同样按失败处理。
    if (!parsed.success) throw new HttpError(502, `生图接口返回了无法识别的结果（HTTP ${response.status}）`)
    if (parsed.data.error) throw new HttpError(502, `生图接口未能生成图片${parsed.data.error.message ? `：${parsed.data.error.message}` : ''}`)
    const image = parsed.data.data[0]
    if (image?.b64_json) return { bytes: Buffer.from(image.b64_json, 'base64') }
    // 个别接口只返回图片地址时，交给任务执行方从允许的域名下载。
    if (image?.url) return { url: image.url }
    throw new HttpError(502, '生图接口未返回图片')
  }
}

/** 生图模型就绪时才允许入队；未配置时明确拒绝，不返回替代结果。 */
export function assertImageReady() {
  if (!integrationStatus().imageReady) throw new HttpError(503, '尚未配置生图模型，请在 .env 中填写 IMAGE_API_KEY 与 IMAGE_MODEL 后重启服务')
}

/** 服务默认使用的生图函数，连接参数来自服务端配置。 */
export const defaultImageGenerator = createImageGenerator({
  baseUrl: config.IMAGE_API_BASE_URL, apiKey: config.IMAGE_API_KEY, model: config.IMAGE_MODEL, sizes: config.IMAGE_RATIO_SIZES,
})

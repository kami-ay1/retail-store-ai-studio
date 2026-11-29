import { z } from 'zod'

/** 所有 API 错误保留真实 HTTP 状态，不返回替代业务结果。 */
export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

/** 代理或服务返回非 JSON 内容时给出可读提示，而不是暴露解析错误原文。 */
async function readJson(response: Response) {
  try {
    return await response.json()
  } catch {
    throw new ApiError(response.status, response.ok ? '服务返回了无法解析的数据' : `服务暂时不可用（HTTP ${response.status}），请稍后重试`)
  }
}

/** 请求与响应分别由共享业务协议校验。 */
export async function requestApi<S extends z.ZodType>(path: string, schema: S, options: RequestInit = {}) {
  const headers = new Headers(options.headers)
  if (options.body !== undefined && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json')
  let response: Response
  try {
    response = await fetch(`/api${path}`, { ...options, headers })
  } catch {
    throw new ApiError(0, '无法连接服务，请确认业务服务正在运行')
  }
  const data: unknown = await readJson(response)
  if (!response.ok) {
    const parsed = z.object({ message: z.string() }).safeParse(data)
    throw new ApiError(response.status, parsed.success ? parsed.data.message : `请求失败（HTTP ${response.status}）`)
  }
  return schema.parse(data)
}

/** 图片由当前账户的会话保护，商家之间不能互相读取。 */
export const assetUrl = (id: string) => `/api/assets/${encodeURIComponent(id)}/content`

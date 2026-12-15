import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { z } from 'zod'
import { generationRatioSchema } from '../shared/contracts.ts'

export const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const envPath = resolve(projectRoot, '.env')
if (existsSync(envPath)) process.loadEnvFile(envPath)

/** 各画幅的默认输出像素，落在主流图像模型支持的像素总量范围内。 */
export const defaultRatioSizes: Record<z.infer<typeof generationRatioSchema>, string> = { '3:4': '1536x2048', '1:1': '1664x1664', '9:16': '1152x2048', '16:9': '2048x1152' }

/** 配置在启动时校验；模型密钥为空时明确禁用对应的 AI 接口。 */
export const config = z.object({
  PORT: z.coerce.number().int().min(1024).max(65535).default(4317),
  WEB_ORIGIN: z.url().default('http://127.0.0.1:5173'),
  DATA_DIR: z.string().min(1).default('.data'),
  /** OpenAI 兼容的大模型接口，用于搭配策划 Agent 的工具调用。 */
  LLM_BASE_URL: z.url().default('https://open.bigmodel.cn/api/paas/v4'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default(''),
  /** 图像生成接口，需要支持传入参考图。默认为火山方舟。 */
  IMAGE_API_BASE_URL: z.url().default('https://ark.cn-beijing.volces.com/api/v3'),
  IMAGE_API_KEY: z.string().default(''),
  IMAGE_MODEL: z.string().default(''),
  /** 各画幅的输出像素（宽x高），不同模型支持的尺寸不同，可在 .env 中按需覆盖其中几项。 */
  IMAGE_RATIO_SIZES: z.string().default('{}').transform(value =>
    z.partialRecord(generationRatioSchema, z.string().regex(/^\d+x\d+$/, '尺寸格式应为 宽x高，例如 1536x2048')).parse(JSON.parse(value))),
  QDRANT_URL: z.url().default('http://127.0.0.1:6333'),
  QDRANT_API_KEY: z.string().default(''),
  QDRANT_COLLECTION: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).default('moyou_products_bge_small_zh_v1_5'),
}).parse(process.env)

/** 项目数据仅保存到独立的数据目录。 */
export const dataDirectory = resolve(projectRoot, config.DATA_DIR)

/** 提供不包含任何访问令牌的连接状态，只公开模型名称。 */
export const integrationStatus = () => ({
  imageReady: Boolean(config.IMAGE_API_KEY && config.IMAGE_MODEL),
  agentReady: Boolean(config.LLM_API_KEY && config.LLM_MODEL),
  imageModel: config.IMAGE_MODEL || null,
  agentModel: config.LLM_MODEL || null,
})

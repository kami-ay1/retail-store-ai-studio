# 模型接口说明

搭配策划 Agent 与生图直接调用模型接口，接口密钥只在服务端使用。两项能力相互独立，未配置时对应的接口返回 503，其余功能不受影响。

## 对话模型

服务端通过 Vercel AI SDK（`ai` 与 `@ai-sdk/openai-compatible`）调用 OpenAI 兼容的对话接口，要求模型支持工具调用（`tools` 与 `tool_calls`）。

| 配置 | 说明 |
| --- | --- |
| `LLM_BASE_URL` | OpenAI 兼容接口地址，服务端请求 `{LLM_BASE_URL}/chat/completions` |
| `LLM_API_KEY` | 接口密钥，以 `Authorization: Bearer` 发送 |
| `LLM_MODEL` | 支持工具调用的对话模型名称 |

填写示例，模型名称以各平台当前提供的列表为准：

| 平台 | `LLM_BASE_URL` | 模型示例 |
| --- | --- | --- |
| 智谱（默认） | `https://open.bigmodel.cn/api/paas/v4` | GLM 系列中支持工具调用的模型 |
| 阿里云百炼 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` 等 |
| DeepSeek | `https://api.deepseek.com` | 支持工具调用的对话模型 |

Agent 的工作要求见 [agent-prompt.md](../server/agent-prompt.md)，三个工具的参数定义在 `shared/contracts.ts`：

| 工具 | 用途 |
| --- | --- |
| `search_products` | 按自然语言要求做向量检索，空 `query` 表示浏览本店商品 |
| `get_product` | 读取单件商品的完整资料与最新版本 |
| `propose_outfit` | 保存搭配方案，不触发生图 |

运行约束：

- 商家身份来自登录会话，不出现在任何工具参数和发给模型的请求中。
- 一次策划最多 8 轮模型推理、16 次工具调用，整体超时 180 秒。
- 模型给出的工具名或参数无效时不会执行，SDK 把错误交回模型纠正，服务端记录一条错误事件。
- 工具的业务校验失败（商品不存在、版本变化、索引未就绪等）作为结果交还模型，由模型说明原因或改用其他商品；工具出现意外错误时立即停止并标记失败。
- 每轮回复、每次工具调用的参数和返回都写入事件表，工作台可以展开查看。

## 生图模型

服务端请求 `{IMAGE_API_BASE_URL}/images/generations`，接口需要支持传入参考图。

| 配置 | 说明 |
| --- | --- |
| `IMAGE_API_BASE_URL` | 图像接口地址，默认为火山方舟 |
| `IMAGE_API_KEY` | 接口密钥，以 `Authorization: Bearer` 发送 |
| `IMAGE_MODEL` | 支持多张参考图的生图模型名称，需要先在平台开通 |
| `IMAGE_RATIO_SIZES` | 可选，按模型能力覆盖部分画幅的输出像素，JSON 格式 |

请求与响应：

- 请求体包含 `model`、`prompt`、`image`、`size` 和 `response_format`。`image` 是按顺序排列的参考图，模特图在前、商品图在后，以 `data:<mime>;base64,...` 形式传入；`size` 是当前画幅的输出像素；`response_format` 固定为 `b64_json`。
- 结果优先读取 `data[0].b64_json`，解码后直接保存为素材。接口只返回 `data[0].url` 时，仅从允许的图像服务域名下载。
- 非 2xx 状态、带 `error` 字段的响应或没有图片的响应都按任务失败处理，并保留接口返回的原因。

各画幅的默认输出像素：

| 画幅 | 像素 |
| --- | --- |
| 3:4 | 1536x2048 |
| 1:1 | 1664x1664 |
| 9:16 | 1152x2048 |
| 16:9 | 2048x1152 |

不同模型对像素总量和宽高比的范围要求不同。火山方舟 Seedream 系列的要求见官方的 [图片生成 API](https://docs.volcengine.com/docs/ark/image-generation-api)，以官方文档为准。模型不支持某个尺寸时，用 `IMAGE_RATIO_SIZES` 覆盖，例如：

```dotenv
IMAGE_RATIO_SIZES={"3:4":"1536x2048","1:1":"2048x2048"}
```

其他注意事项：

- 官方建议提示词中文不超过 300 字。商品描述只带入开头 120 个字符，场景、风格和补充要求使用商家填写的内容，过长时模型可能截断。
- 生图接口默认会在图片右下角添加“AI 生成”标识，项目保持该默认，未提供关闭选项。
- 多张候选由业务服务逐张请求生成，参考图随每张候选重复传入。

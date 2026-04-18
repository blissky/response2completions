# response2completions

一个基于 Cloudflare Workers 的协议转换代理，用于把只提供 OpenAI Responses API 风格接口的上游服务，适配为前端常用的 OpenAI Chat Completions 接口。

## 当前设计

- `POST /{upstreamId}/v1/chat/completions`
  将 Chat Completions 请求转换成 Responses 请求，再把上游结果包装回 Chat Completions 格式。
- `POST /{upstreamId}/v1/responses`
  直接透传到对应上游的 Responses API。
- `GET /{upstreamId}/v1/models`
  优先代理对应上游；如果上游不支持，则使用本地配置回退模型列表。

当前版本只支持带上游编号前缀的访问，不再兼容直接访问 `/v1/chat/completions`、`/v1/responses`、`/v1/models`。

## 配置方式

当前版本只使用 `worker.js` 顶部的 `CONFIG`，不依赖 Cloudflare 环境变量。

示例：

```js
const CONFIG = {
  UPSTREAM_BASE_URL_1: "https://cf.cpass.cc/v1",
  UPSTREAM_BASE_URL_2: "https://cf.mnapi.com/v1",
  UPSTREAM_BASE_URL_3: "",
  SUPPORTED_MODELS: [],
  MODEL_LIST: "",
  DEFAULT_MODEL: "",
  MODEL_OWNER: "response-bridge",
};
```

说明：

- `UPSTREAM_BASE_URL_1/2/3...`：按编号配置上游基础地址。
- `SUPPORTED_MODELS` / `MODEL_LIST` / `DEFAULT_MODEL`：用于 `/v1/models` 回退返回。
- `MODEL_OWNER`：用于 `/v1/models` 返回中的 `owned_by` 字段。
- API Key 不在插件中配置，必须由请求本身携带 `Authorization` 头。

## 访问示例

- `/1/v1/chat/completions` -> `UPSTREAM_BASE_URL_1`
- `/1/v1/responses` -> `UPSTREAM_BASE_URL_1`
- `/1/v1/models` -> `UPSTREAM_BASE_URL_1`
- `/2/v1/chat/completions` -> `UPSTREAM_BASE_URL_2`
- `/2/v1/responses` -> `UPSTREAM_BASE_URL_2`
- `/2/v1/models` -> `UPSTREAM_BASE_URL_2`

## 已覆盖的常见能力

- 多轮上下文透传
- 文本内容块转换
- 图片输入转换
- 常见工具调用历史转换
- 非流式与流式响应转换
- `/v1/responses` 直通
- `/v1/models` 上游代理与本地回退
- 多上游编号路由

## 当前策略与限制

- 只支持 `n = 1`
- 只支持带上游编号前缀的路径
- API Key 只透传请求头中的 `Authorization`
- 部分站点虽然 `/v1/responses` 可用，但经 `/v1/chat/completions` 转换链路访问时仍可能触发站点 guard（例如 456 HTML guard 页面）

## 头处理策略

为降低部分上游站点的风控命中概率，当前代理会在转发到上游前移除一批浏览器/边缘侧请求头，并显式设置：

- `Accept: application/json` 或 `text/event-stream`
- 默认 `User-Agent: response2completions-worker/1.0`

这是一种兼容性优化，不保证所有站点都能绕过其自定义 guard。

## 排障建议

1. 先直接测试 `/{upstreamId}/v1/responses`，确认上游本身可用。
2. 再测试 `/{upstreamId}/v1/chat/completions`，确认转换链路是否被上游接受。
3. 如果某个站点只在 Chat Completions 转换链路失败，优先对比：
   - 你手工测试成功的 Responses 请求体
   - Worker 实际转换后发出的 Responses 请求体
4. 如果返回 HTML 或 guard 脚本，而不是 JSON API 错误，优先怀疑上游站点风控，而不是 OpenAI 协议字段本身。

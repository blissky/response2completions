# astrbot_plugin_response_bridge

一个基于 Cloudflare Workers 的协议转换代理，用于把只提供 OpenAI Responses API 风格接口的上游服务，适配为前端常用的 OpenAI Chat Completions 接口。

## 当前设计

- `POST /v1/chat/completions`
  将 Chat Completions 请求转换为 Responses 请求，再把上游响应包装回 Chat Completions 格式。
- `POST /v1/responses`
  直接透传到上游 Responses API。
- `GET /v1/models`
  优先代理上游；如果上游不支持，则从本地配置回退返回模型列表。

## 配置方式

当前版本约定使用 `worker.js` 顶部的 `CONFIG` 作为唯一配置入口，不依赖 Cloudflare 环境变量。

常用配置项：

- `UPSTREAM_BASE_URL`: 上游基础地址，例如 `https://cf.cpass.cc/v1`
- `UPSTREAM_API_KEY`: 上游 API Key
- `SUPPORTED_MODELS`: 本地模型列表回退
- `MODEL_OWNER`: `/v1/models` 返回中的 `owned_by`

## 已覆盖的常见能力

- 多轮上下文透传
- 文本内容块转换
- 图片输入转换
- 常见工具调用历史转换
- 非流式与流式响应转换
- 基础 `usage` 映射

## 注意事项

- 当前桥接策略只支持 `n = 1`
- `POST /v1/chat/completions` 才会做协议转换
- `POST /v1/responses` 是直通，不做格式改写
- 如果上游地址误配为 Worker 自己，会触发递归代理保护

## 发布前检查

1. 确认 `worker.js` 已存在并包含最新桥接逻辑。
2. 填好 `CONFIG` 中的上游地址、密钥和模型列表。
3. 部署后分别验证 `/v1/responses`、`/v1/chat/completions`、`/v1/models`。

如果仓库中暂时缺少 `worker.js`，请先从本地 IDE 缓冲区或会话导出记录恢复主文件，再上传到 GitHub。

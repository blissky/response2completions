const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

const JSON_HEADERS = {
  "Content-Type": "application/json",
  ...CORS_HEADERS,
};

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  ...CORS_HEADERS,
};

const UPSTREAM_HEADER_BLACKLIST = [
  "host",
  "content-length",
  "connection",
  "origin",
  "referer",
  "cookie",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-user",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
];

const CONFIG = {
  // Edit this block directly. All routes must include an upstream id prefix.
  // /1/v1/chat/completions -> UPSTREAM_BASE_URL_1
  // /1/v1/responses -> UPSTREAM_BASE_URL_1
  // /1/v1/models -> UPSTREAM_BASE_URL_1
  // /2/v1/chat/completions -> UPSTREAM_BASE_URL_2
  UPSTREAM_BASE_URL_1: "https://cf.cpass.cc/v1",
  UPSTREAM_BASE_URL_2: "https://cf.mnapi.com/v1",
  UPSTREAM_BASE_URL_3: "",
  SUPPORTED_MODELS: [],
  MODEL_LIST: "",
  DEFAULT_MODEL: "",
  MODEL_OWNER: "response-bridge",
};

const CHAT_COMPLETIONS_PATH = "/v1/chat/completions";
const RESPONSES_PATH = "/v1/responses";
const MODELS_PATH = "/v1/models";
const FALLBACK_MODEL_STATUS_CODES = new Set([404, 405, 501]);

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const pathname = normalizePathname(url.pathname);
    try {
      const routeContext = resolveRouteContext(pathname);

      if (isResponsesPath(routeContext.pathname)) {
        return proxyRequestToUpstream(request, routeContext.upstreamId, `${routeContext.pathname}${url.search}`);
      }

      if (isModelsPath(routeContext.pathname)) {
        return handleModelsRequest(request, routeContext.upstreamId, routeContext.pathname, url.search);
      }

      if (routeContext.pathname === CHAT_COMPLETIONS_PATH) {
        return handleChatCompletions(request, routeContext.upstreamId);
      }

      return jsonError(404, `Unsupported path: ${pathname}`);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      return jsonError(status, error.message || "Proxy request failed.");
    }
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function handleChatCompletions(request, upstreamId) {
  if (request.method !== "POST") {
    return jsonError(405, "Only POST is supported for /v1/chat/completions.");
  }

  const chatRequest = await parseJsonRequest(request);
  const responsesRequest = buildResponsesRequest(chatRequest);
  const upstreamUrl = buildUpstreamUrl(upstreamId, RESPONSES_PATH);
  assertNotRecursiveProxy(request.url, upstreamUrl);
  const upstreamResponse = await fetch(upstreamUrl, {
    method: "POST",
    headers: buildForwardHeaders(request, {
      contentType: "application/json",
      accept: chatRequest.stream ? "text/event-stream" : "application/json",
    }),
    body: JSON.stringify(responsesRequest),
  });

  if (!upstreamResponse.ok) {
    return proxyUpstreamError(upstreamResponse);
  }

  if (chatRequest.stream) {
    return streamAsChatCompletions(upstreamResponse, chatRequest);
  }

  const responseData = await upstreamResponse.json();
  return new Response(
    JSON.stringify(convertResponsesToChatCompletion(responseData, chatRequest)),
    {
      status: upstreamResponse.status,
      headers: JSON_HEADERS,
    }
  );
}

async function handleModelsRequest(request, upstreamId, pathname, search) {
  const upstreamUrl = buildUpstreamUrl(upstreamId, `${pathname}${search}`);
  assertNotRecursiveProxy(request.url, upstreamUrl);
  const upstreamResponse = await fetch(upstreamUrl, {
    method: request.method,
    headers: buildForwardHeaders(request, { accept: "application/json" }),
  });

  if (upstreamResponse.ok) {
    return withCorsHeaders(upstreamResponse);
  }

  if (request.method === "GET" && FALLBACK_MODEL_STATUS_CODES.has(upstreamResponse.status)) {
    const fallbackResponse = buildFallbackModelsResponse(upstreamId, pathname);
    if (fallbackResponse) {
      return fallbackResponse;
    }
  }

  return withCorsHeaders(upstreamResponse);
}

async function proxyRequestToUpstream(request, upstreamId, pathWithSearch) {
  const upstreamUrl = buildUpstreamUrl(upstreamId, pathWithSearch);
  assertNotRecursiveProxy(request.url, upstreamUrl);
  const init = {
    method: request.method,
    headers: buildForwardHeaders(request),
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  const upstreamResponse = await fetch(upstreamUrl, init);
  return withCorsHeaders(upstreamResponse);
}

function buildResponsesRequest(chatRequest) {
  if (!chatRequest || typeof chatRequest !== "object") {
    throw new HttpError(400, "Request body must be a JSON object.");
  }

  if (!chatRequest.model) {
    throw new HttpError(400, "Chat Completions request is missing `model`.");
  }

  if (!Array.isArray(chatRequest.messages) || chatRequest.messages.length === 0) {
    throw new HttpError(400, "Chat Completions request is missing `messages`.");
  }

  if (chatRequest.n != null && chatRequest.n !== 1) {
    throw new HttpError(400, "This proxy only supports `n = 1`.");
  }

  const toolCallIndex = buildToolCallIndex(chatRequest.messages);
  const requestBody = {
    model: chatRequest.model,
    input: convertMessagesToResponsesInput(chatRequest.messages, toolCallIndex),
    stream: Boolean(chatRequest.stream),
  };

  copyIfPresent(chatRequest, requestBody, [
    "temperature",
    "top_p",
    "metadata",
    "user",
    "store",
    "service_tier",
    "parallel_tool_calls",
    "previous_response_id",
    "prompt",
    "truncation",
    "include",
    "background",
    "conversation",
    "max_tool_calls",
    "prompt_cache_key",
    "prompt_cache_retention",
    "safety_identifier",
  ]);

  if (chatRequest.max_completion_tokens != null) {
    requestBody.max_output_tokens = chatRequest.max_completion_tokens;
  } else if (chatRequest.max_tokens != null) {
    requestBody.max_output_tokens = chatRequest.max_tokens;
  }

  if (chatRequest.top_logprobs != null) {
    requestBody.top_logprobs = chatRequest.top_logprobs;
  } else if (chatRequest.logprobs === true) {
    requestBody.top_logprobs = 0;
  }

  if (Array.isArray(chatRequest.tools) && chatRequest.tools.length > 0) {
    requestBody.tools = chatRequest.tools.map(convertToolDefinition);
  }

  if (chatRequest.tool_choice != null) {
    requestBody.tool_choice = convertToolChoice(chatRequest.tool_choice);
  }

  const streamOptions = buildResponsesStreamOptions(chatRequest);
  if (streamOptions) {
    requestBody.stream_options = streamOptions;
  }

  const textConfig = buildTextConfig(chatRequest);
  if (textConfig) {
    requestBody.text = textConfig;
  }

  const reasoningConfig = buildReasoningConfig(chatRequest);
  if (reasoningConfig) {
    requestBody.reasoning = reasoningConfig;
  }

  return requestBody;
}

function buildToolCallIndex(messages) {
  const toolCallIndex = new Map();

  for (const message of messages) {
    if (!message || typeof message !== "object" || !Array.isArray(message.tool_calls)) {
      continue;
    }

    for (const toolCall of message.tool_calls) {
      const callId = toolCall?.id || toolCall?.call_id;
      if (!callId) {
        continue;
      }

      toolCallIndex.set(callId, toolCall.type === "custom" ? "custom" : "function");
    }
  }

  return toolCallIndex;
}

function convertMessagesToResponsesInput(messages, toolCallIndex) {
  const items = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }

    if (message.role === "tool") {
      items.push(convertToolMessage(message, toolCallIndex));
      continue;
    }

    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const content = normalizeMessageContent(message.content);
      if (content.length > 0) {
        items.push({
          role: "assistant",
          content,
        });
      }

      for (const toolCall of message.tool_calls) {
        items.push(convertChatToolCall(toolCall));
      }
      continue;
    }

    if (message.role === "function") {
      items.push(convertLegacyFunctionMessage(message));
      continue;
    }

    items.push({
      role: message.role,
      content: normalizeMessageContent(message.content),
    });
  }

  return items;
}

function normalizeMessageContent(content) {
  if (typeof content === "string") {
    return content === "" ? [] : [{ type: "input_text", text: content }];
  }

  if (content == null) {
    return [];
  }

  if (!Array.isArray(content)) {
    return [convertContentPart(content)].filter(Boolean);
  }

  return content.map(convertContentPart).filter(Boolean);
}

function convertContentPart(part) {
  if (typeof part === "string") {
    return { type: "input_text", text: part };
  }

  if (!part || typeof part !== "object") {
    return { type: "input_text", text: String(part ?? "") };
  }

  switch (part.type) {
    case "text":
    case "input_text":
      return { type: "input_text", text: part.text ?? "" };
    case "refusal":
      return { type: "input_text", text: part.refusal ?? part.text ?? "" };
    case "output_text":
      return { type: "input_text", text: part.text ?? "" };
    case "image_url":
      return normalizeImagePart(part);
    case "input_image":
      return normalizeDirectInputImagePart(part);
    case "file":
      return normalizeFilePart(part.file || part);
    case "input_file":
      return normalizeDirectInputFilePart(part);
    default:
      return { ...part };
  }
}

function normalizeImagePart(part) {
  const imageValue = part.image_url;
  const imageUrl = typeof imageValue === "string" ? imageValue : imageValue?.url;
  const fileId = part.file_id || imageValue?.file_id;

  return {
    type: "input_image",
    ...(imageUrl ? { image_url: imageUrl } : {}),
    ...(fileId ? { file_id: fileId } : {}),
    ...(typeof imageValue === "object" && imageValue?.detail ? { detail: imageValue.detail } : {}),
    ...(part.detail ? { detail: part.detail } : {}),
  };
}

function normalizeDirectInputImagePart(part) {
  return {
    type: "input_image",
    ...(part.image_url ? { image_url: part.image_url } : {}),
    ...(part.file_id ? { file_id: part.file_id } : {}),
    ...(part.detail ? { detail: part.detail } : {}),
  };
}

function normalizeFilePart(file) {
  return {
    type: "input_file",
    ...(file.file_id ? { file_id: file.file_id } : {}),
    ...(file.file_data ? { file_data: file.file_data } : {}),
    ...(file.filename ? { filename: file.filename } : {}),
    ...(file.file_url ? { file_url: file.file_url } : {}),
  };
}

function normalizeDirectInputFilePart(part) {
  return {
    type: "input_file",
    ...(part.file_id ? { file_id: part.file_id } : {}),
    ...(part.file_data ? { file_data: part.file_data } : {}),
    ...(part.filename ? { filename: part.filename } : {}),
    ...(part.file_url ? { file_url: part.file_url } : {}),
  };
}

function convertToolMessage(message, toolCallIndex) {
  const callId = message.tool_call_id || message.call_id;
  if (!callId) {
    throw new HttpError(400, "Tool messages must include `tool_call_id`.");
  }

  return {
    type: toolCallIndex.get(callId) === "custom" ? "custom_tool_call_output" : "function_call_output",
    call_id: callId,
    output: normalizeToolOutput(message.content),
  };
}

function convertLegacyFunctionMessage(message) {
  if (message.tool_call_id || message.call_id) {
    return {
      type: "function_call_output",
      call_id: message.tool_call_id || message.call_id,
      output: normalizeToolOutput(message.content),
    };
  }

  return {
    role: "assistant",
    content: normalizeMessageContent(
      `Function ${message.name || "unknown"} output:\n${stringifyContent(message.content)}`
    ),
  };
}

function normalizeToolOutput(content) {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content.map(convertContentPart);
  }

  if (content == null) {
    return "";
  }

  return JSON.stringify(content);
}

function convertChatToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== "object") {
    throw new HttpError(400, "Invalid assistant tool call.");
  }

  if (toolCall.type === "function" && toolCall.function) {
    return {
      type: "function_call",
      call_id: toolCall.id || toolCall.call_id || proxyId("call"),
      name: toolCall.function.name,
      arguments: toolCall.function.arguments || "{}",
    };
  }

  if (toolCall.type === "custom" && toolCall.custom) {
    return {
      type: "custom_tool_call",
      call_id: toolCall.id || toolCall.call_id || proxyId("call"),
      name: toolCall.custom.name,
      input: toolCall.custom.input || "",
    };
  }

  return { ...toolCall };
}

function convertToolDefinition(tool) {
  if (!tool || typeof tool !== "object") {
    return tool;
  }

  if (tool.type === "function" && tool.function) {
    return {
      type: "function",
      ...tool.function,
    };
  }

  if (tool.type === "custom" && tool.custom) {
    return {
      type: "custom",
      ...tool.custom,
    };
  }

  return { ...tool };
}

function convertToolChoice(toolChoice) {
  if (typeof toolChoice === "string") {
    return toolChoice;
  }

  if (!toolChoice || typeof toolChoice !== "object") {
    return toolChoice;
  }

  if (toolChoice.type === "allowed_tools" && toolChoice.allowed_tools) {
    return {
      type: "allowed_tools",
      mode: toolChoice.allowed_tools.mode,
      tools: Array.isArray(toolChoice.allowed_tools.tools)
        ? toolChoice.allowed_tools.tools.map(convertAllowedToolReference)
        : [],
    };
  }

  if (toolChoice.type === "function" && toolChoice.function?.name) {
    return {
      type: "function",
      name: toolChoice.function.name,
    };
  }

  if (toolChoice.type === "custom" && toolChoice.custom?.name) {
    return {
      type: "custom",
      name: toolChoice.custom.name,
    };
  }

  return { ...toolChoice };
}

function convertAllowedToolReference(tool) {
  if (!tool || typeof tool !== "object") {
    return tool;
  }

  if (tool.type === "function" && tool.function?.name) {
    return {
      type: "function",
      name: tool.function.name,
    };
  }

  if (tool.type === "custom" && tool.custom?.name) {
    return {
      type: "custom",
      name: tool.custom.name,
    };
  }

  return { ...tool };
}

function buildResponsesStreamOptions(chatRequest) {
  if (!chatRequest.stream || !chatRequest.stream_options || typeof chatRequest.stream_options !== "object") {
    return null;
  }

  const streamOptions = {};
  if (chatRequest.stream_options.include_obfuscation != null) {
    streamOptions.include_obfuscation = chatRequest.stream_options.include_obfuscation;
  }

  return Object.keys(streamOptions).length > 0 ? streamOptions : null;
}

function buildTextConfig(chatRequest) {
  const textConfig = chatRequest.text && typeof chatRequest.text === "object"
    ? { ...chatRequest.text }
    : {};

  if (chatRequest.response_format) {
    textConfig.format = convertResponseFormat(chatRequest.response_format);
  }

  if (chatRequest.verbosity != null) {
    textConfig.verbosity = chatRequest.verbosity;
  }

  return Object.keys(textConfig).length > 0 ? textConfig : null;
}

function buildReasoningConfig(chatRequest) {
  const reasoningConfig = chatRequest.reasoning && typeof chatRequest.reasoning === "object"
    ? { ...chatRequest.reasoning }
    : {};

  if (chatRequest.reasoning_effort != null) {
    reasoningConfig.effort = chatRequest.reasoning_effort;
  }

  return Object.keys(reasoningConfig).length > 0 ? reasoningConfig : null;
}

function convertResponseFormat(responseFormat) {
  if (!responseFormat || typeof responseFormat !== "object") {
    return responseFormat;
  }

  if (responseFormat.type === "json_schema" && responseFormat.json_schema) {
    return {
      type: "json_schema",
      name: responseFormat.json_schema.name,
      schema: responseFormat.json_schema.schema,
      ...(responseFormat.json_schema.description
        ? { description: responseFormat.json_schema.description }
        : {}),
      ...(responseFormat.json_schema.strict != null
        ? { strict: responseFormat.json_schema.strict }
        : {}),
    };
  }

  if (responseFormat.type === "json_object") {
    return { type: "json_object" };
  }

  if (responseFormat.type === "text") {
    return { type: "text" };
  }

  return { ...responseFormat };
}

function convertResponsesToChatCompletion(responseData, chatRequest) {
  const assistantPayload = extractAssistantPayload(responseData);
  const finishReason = determineFinishReason(responseData, assistantPayload.tool_calls);
  const usage = mapUsage(responseData.usage);
  const choice = {
    index: 0,
    message: {
      role: "assistant",
      content: assistantPayload.content,
      ...(assistantPayload.refusal ? { refusal: assistantPayload.refusal } : {}),
      ...(assistantPayload.tool_calls ? { tool_calls: assistantPayload.tool_calls } : {}),
    },
    finish_reason: finishReason,
  };

  if (assistantPayload.logprobs || chatRequest.logprobs) {
    choice.logprobs = assistantPayload.logprobs || { content: [], refusal: [] };
  }

  return {
    id: responseData.id || proxyId("chatcmpl"),
    object: "chat.completion",
    created: responseData.created_at || unixNow(),
    model: responseData.model || chatRequest.model,
    ...(responseData.service_tier ? { service_tier: responseData.service_tier } : {}),
    choices: [choice],
    ...(usage ? { usage } : {}),
  };
}

function extractAssistantPayload(responseData) {
  let content = "";
  let refusal = "";
  const contentLogprobs = [];
  const refusalLogprobs = [];
  const toolCalls = [];

  if (Array.isArray(responseData.output)) {
    for (const item of responseData.output) {
      if (!item || typeof item !== "object") {
        continue;
      }

      if (item.type === "message" && item.role === "assistant") {
        const extracted = extractAssistantMessageText(item.content);
        content += extracted.content;
        refusal += extracted.refusal;
        contentLogprobs.push(...extracted.contentLogprobs);
        refusalLogprobs.push(...extracted.refusalLogprobs);
      }

      if (item.type === "function_call") {
        toolCalls.push({
          id: item.call_id || item.id || proxyId("call"),
          type: "function",
          function: {
            name: item.name || "",
            arguments: item.arguments || "{}",
          },
        });
      }

      if (item.type === "custom_tool_call") {
        toolCalls.push({
          id: item.call_id || item.id || proxyId("call"),
          type: "custom",
          custom: {
            name: item.name || "",
            input: item.input || "",
          },
        });
      }
    }
  }

  if (!content && typeof responseData.output_text === "string") {
    content = responseData.output_text;
  }

  const logprobs = buildChoiceLogprobs(contentLogprobs, refusalLogprobs);

  return {
    content: content || null,
    refusal: refusal || undefined,
    tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    logprobs,
  };
}

function extractAssistantMessageText(parts) {
  let content = "";
  let refusal = "";
  const contentLogprobs = [];
  const refusalLogprobs = [];

  if (!Array.isArray(parts)) {
    return { content, refusal, contentLogprobs, refusalLogprobs };
  }

  for (const part of parts) {
    if (!part || typeof part !== "object") {
      continue;
    }

    if (part.type === "output_text" || part.type === "text") {
      content += part.text || "";
      if (Array.isArray(part.logprobs)) {
        contentLogprobs.push(...part.logprobs.map(mapTokenLogprob));
      }
      continue;
    }

    if (part.type === "refusal") {
      refusal += part.refusal || part.text || "";
      if (Array.isArray(part.logprobs)) {
        refusalLogprobs.push(...part.logprobs.map(mapTokenLogprob));
      }
    }
  }

  return { content, refusal, contentLogprobs, refusalLogprobs };
}

function buildChoiceLogprobs(contentLogprobs, refusalLogprobs) {
  if (contentLogprobs.length === 0 && refusalLogprobs.length === 0) {
    return undefined;
  }

  return {
    content: contentLogprobs,
    refusal: refusalLogprobs,
  };
}

function mapTokenLogprob(entry) {
  if (!entry || typeof entry !== "object") {
    return entry;
  }

  return {
    token: entry.token,
    bytes: entry.bytes ?? null,
    logprob: entry.logprob,
    top_logprobs: Array.isArray(entry.top_logprobs)
      ? entry.top_logprobs.map((candidate) => ({
        token: candidate.token,
        bytes: candidate.bytes ?? null,
        logprob: candidate.logprob,
      }))
      : [],
  };
}

function determineFinishReason(responseData, toolCalls) {
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    return "tool_calls";
  }

  const incompleteReason = responseData.incomplete_details?.reason;
  if (incompleteReason === "max_output_tokens" || incompleteReason === "max_completion_tokens") {
    return "length";
  }

  if (incompleteReason === "content_filter") {
    return "content_filter";
  }

  return "stop";
}

function mapUsage(usage) {
  if (!usage || typeof usage !== "object") {
    return undefined;
  }

  const promptTokens = usage.input_tokens ?? 0;
  const completionTokens = usage.output_tokens ?? 0;
  const totalTokens = usage.total_tokens ?? promptTokens + completionTokens;
  const promptTokenDetails = {};
  const completionTokenDetails = {};

  if (usage.input_tokens_details?.cached_tokens != null) {
    promptTokenDetails.cached_tokens = usage.input_tokens_details.cached_tokens;
  }

  if (usage.input_tokens_details?.audio_tokens != null) {
    promptTokenDetails.audio_tokens = usage.input_tokens_details.audio_tokens;
  }

  if (usage.output_tokens_details?.reasoning_tokens != null) {
    completionTokenDetails.reasoning_tokens = usage.output_tokens_details.reasoning_tokens;
  }

  if (usage.output_tokens_details?.audio_tokens != null) {
    completionTokenDetails.audio_tokens = usage.output_tokens_details.audio_tokens;
  }

  if (usage.output_tokens_details?.accepted_prediction_tokens != null) {
    completionTokenDetails.accepted_prediction_tokens = usage.output_tokens_details.accepted_prediction_tokens;
  }

  if (usage.output_tokens_details?.rejected_prediction_tokens != null) {
    completionTokenDetails.rejected_prediction_tokens = usage.output_tokens_details.rejected_prediction_tokens;
  }

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(Object.keys(promptTokenDetails).length > 0 ? { prompt_tokens_details: promptTokenDetails } : {}),
    ...(Object.keys(completionTokenDetails).length > 0 ? { completion_tokens_details: completionTokenDetails } : {}),
  };
}

function buildForwardHeaders(request, options = {}) {
  const headers = new Headers(request.headers);

  for (const headerName of UPSTREAM_HEADER_BLACKLIST) {
    headers.delete(headerName);
    headers.delete(headerName.toUpperCase());
    headers.delete(headerName.replace(/(^|-)([a-z])/g, (_match, prefix, char) => `${prefix}${char.toUpperCase()}`));
  }

  const authorization = getAuthorizationHeader(request);
  if (authorization) {
    headers.set("Authorization", authorization);
  } else {
    headers.delete("Authorization");
  }

  if (options.contentType) {
    headers.set("Content-Type", options.contentType);
  }

  if (options.accept) {
    headers.set("Accept", options.accept);
  }

  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", "response2completions-worker/1.0");
  }

  return headers;
}

function getAuthorizationHeader(request) {
  return request.headers.get("Authorization");
}

function getUpstreamApiBase(upstreamId) {
  const configured = getConfiguredValue("UPSTREAM_BASE_URL", upstreamId);

  if (!configured) {
    throw new HttpError(404, `Unknown upstream id: ${upstreamId}`);
  }

  const trimmed = configured.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1/responses")) {
    return trimmed.slice(0, -"/responses".length);
  }

  if (trimmed.endsWith("/responses")) {
    return trimmed.slice(0, -"/responses".length);
  }

  if (trimmed.endsWith("/v1/models")) {
    return trimmed.slice(0, -"/models".length);
  }

  if (trimmed.endsWith("/models")) {
    return trimmed.slice(0, -"/models".length);
  }

  if (trimmed.endsWith("/v1")) {
    return trimmed;
  }

  return `${trimmed}/v1`;
}

function buildUpstreamUrl(upstreamId, pathWithSearch) {
  const base = getUpstreamApiBase(upstreamId);
  let normalizedPath = pathWithSearch.startsWith("/") ? pathWithSearch : `/${pathWithSearch}`;

  if (base.endsWith("/v1") && normalizedPath.startsWith("/v1/")) {
    normalizedPath = normalizedPath.slice(3);
  }

  return `${base}${normalizedPath}`;
}

function assertNotRecursiveProxy(requestUrl, upstreamUrl) {
  const requestTarget = new URL(requestUrl);
  const upstreamTarget = new URL(upstreamUrl);

  if (requestTarget.origin === upstreamTarget.origin) {
    throw new HttpError(
      500,
      "Upstream URL points to this Worker itself. Set `UPSTREAM_BASE_URL_1/2/...` to the third-party API host, not this Worker URL."
    );
  }
}

function withCorsHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    headers.set(name, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function proxyUpstreamError(upstreamResponse) {
  const rawBody = await upstreamResponse.text();
  let body;

  try {
    body = JSON.parse(rawBody);
  } catch {
    body = {
      error: {
        message: rawBody || "Upstream request failed.",
        type: "upstream_error",
      },
    };
  }

  return new Response(JSON.stringify(body), {
    status: upstreamResponse.status,
    headers: JSON_HEADERS,
  });
}

function jsonError(status, message) {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: status >= 500 ? "server_error" : "invalid_request_error",
      },
    }),
    {
      status,
      headers: JSON_HEADERS,
    }
  );
}

function streamAsChatCompletions(upstreamResponse, chatRequest) {
  if (!upstreamResponse.body) {
    throw new HttpError(502, "Upstream streaming response does not include a body.");
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const includeUsage = Boolean(chatRequest.stream_options?.include_usage);
  const meta = {
    id: proxyId("chatcmpl"),
    created: unixNow(),
    model: chatRequest.model,
    service_tier: undefined,
  };
  const emittedToolCalls = new Set();
  let sentAnyChunk = false;
  let sentRoleChunk = false;
  let streamClosed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const reader = upstreamResponse.body.getReader();
      let buffer = "";

      const sendChunk = (payload) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        sentAnyChunk = true;
      };

      const sendDone = () => {
        if (streamClosed) {
          return;
        }
        streamClosed = true;
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      };

      const ensureRoleChunk = () => {
        if (sentRoleChunk) {
          return;
        }
        sentRoleChunk = true;
        sendChunk(buildStreamChunk(meta, { role: "assistant" }, null, includeUsage));
      };

      const emitToolCallChunk = (toolCall) => {
        const callId = toolCall.id || toolCall.call_id;
        if (!callId || emittedToolCalls.has(callId)) {
          return;
        }

        emittedToolCalls.add(callId);
        ensureRoleChunk();
        sendChunk(
          buildStreamChunk(
            meta,
            {
              tool_calls: [
                {
                  index: emittedToolCalls.size - 1,
                  ...toolCall,
                },
              ],
            },
            null,
            includeUsage
          )
        );
      };

      const applyMeta = (responseObject) => {
        if (!responseObject || typeof responseObject !== "object") {
          return;
        }

        if (!sentAnyChunk && responseObject.id) {
          meta.id = responseObject.id;
        }

        if (responseObject.created_at) {
          meta.created = responseObject.created_at;
        }

        if (responseObject.model) {
          meta.model = responseObject.model;
        }

        if (responseObject.service_tier) {
          meta.service_tier = responseObject.service_tier;
        }
      };

      const handleEvent = (_eventName, payload) => {
        const type = payload?.type;

        if (type === "response.created" || type === "response.in_progress") {
          applyMeta(payload.response || payload);
          return;
        }

        if (type === "response.output_item.added") {
          const item = payload.item;
          if (item?.type === "message" && item.role === "assistant") {
            ensureRoleChunk();
          }
          return;
        }

        if (type === "response.output_item.done") {
          const item = payload.item;
          if (!item || typeof item !== "object") {
            return;
          }

          if (item.type === "function_call") {
            emitToolCallChunk({
              id: item.call_id || item.id || proxyId("call"),
              type: "function",
              function: {
                name: item.name || "",
                arguments: item.arguments || "{}",
              },
            });
          }

          if (item.type === "custom_tool_call") {
            emitToolCallChunk({
              id: item.call_id || item.id || proxyId("call"),
              type: "custom",
              custom: {
                name: item.name || "",
                input: item.input || "",
              },
            });
          }
          return;
        }

        if (type === "response.output_text.delta") {
          if (typeof payload.delta !== "string" || payload.delta.length === 0) {
            return;
          }
          ensureRoleChunk();
          sendChunk(buildStreamChunk(meta, { content: payload.delta }, null, includeUsage));
          return;
        }

        if (type === "response.completed" || type === "response.incomplete") {
          const responseObject = payload.response || payload;
          applyMeta(responseObject);
          const assistantPayload = extractAssistantPayload(responseObject);
          const finishReason = determineFinishReason(responseObject, assistantPayload.tool_calls);

          if (assistantPayload.refusal) {
            ensureRoleChunk();
            sendChunk(buildStreamChunk(meta, { refusal: assistantPayload.refusal }, null, includeUsage));
          }

          if (assistantPayload.tool_calls && assistantPayload.tool_calls.length > 0) {
            for (const toolCall of assistantPayload.tool_calls) {
              emitToolCallChunk(toolCall);
            }
          }

          sendChunk(buildStreamChunk(meta, {}, finishReason, includeUsage));

          if (includeUsage) {
            const usage = mapUsage(responseObject.usage);
            if (usage) {
              sendChunk({
                id: meta.id,
                object: "chat.completion.chunk",
                created: meta.created,
                model: meta.model,
                ...(meta.service_tier ? { service_tier: meta.service_tier } : {}),
                choices: [],
                usage,
              });
            }
          }

          sendDone();
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          buffer += decoder.decode(value, { stream: true });
          let boundaryIndex = findEventBoundary(buffer);

          while (boundaryIndex !== -1) {
            const block = buffer.slice(0, boundaryIndex);
            buffer = buffer.slice(boundaryIndex + (buffer[boundaryIndex] === "\r" ? 4 : 2));
            processSseBlock(block, handleEvent);
            boundaryIndex = findEventBoundary(buffer);
          }
        }

        buffer += decoder.decode();
        if (buffer.trim()) {
          processSseBlock(buffer, handleEvent);
        }

        if (!streamClosed) {
          sendDone();
        }
      } catch (error) {
        controller.error(error);
      }
    },
  });

  return new Response(stream, {
    status: upstreamResponse.status,
    headers: SSE_HEADERS,
  });
}

function processSseBlock(block, handleEvent) {
  if (!block.trim()) {
    return;
  }

  let eventName = "message";
  const dataLines = [];

  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) {
      continue;
    }

    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      continue;
    }

    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  const data = dataLines.join("\n");
  if (!data || data === "[DONE]") {
    return;
  }

  const payload = JSON.parse(data);
  handleEvent(eventName, payload);
}

function findEventBoundary(buffer) {
  const crlfBoundary = buffer.indexOf("\r\n\r\n");
  const lfBoundary = buffer.indexOf("\n\n");

  if (crlfBoundary === -1) {
    return lfBoundary;
  }

  if (lfBoundary === -1) {
    return crlfBoundary;
  }

  return Math.min(crlfBoundary, lfBoundary);
}

function buildStreamChunk(meta, delta, finishReason, includeUsage) {
  return {
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    ...(meta.service_tier ? { service_tier: meta.service_tier } : {}),
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
    ...(includeUsage ? { usage: null } : {}),
  };
}

function buildFallbackModelsResponse(upstreamId, pathname) {
  const models = parseSupportedModels(upstreamId);
  if (models.length === 0) {
    return null;
  }

  if (pathname === MODELS_PATH) {
    return new Response(
      JSON.stringify({
        object: "list",
        data: models.map((model) => toModelObject(model, upstreamId)),
      }),
      {
        status: 200,
        headers: JSON_HEADERS,
      }
    );
  }

  const requestedModelId = decodeURIComponent(pathname.slice(`${MODELS_PATH}/`.length));
  const matchedModel = models.find((model) => model.id === requestedModelId || model === requestedModelId);
  if (!matchedModel) {
    return jsonError(404, `The model '${requestedModelId}' does not exist.`);
  }

  return new Response(JSON.stringify(toModelObject(matchedModel, upstreamId)), {
    status: 200,
    headers: JSON_HEADERS,
  });
}

function parseSupportedModels(upstreamId) {
  const configured = getConfiguredValue("SUPPORTED_MODELS", upstreamId)
    || getConfiguredValue("MODEL_LIST", upstreamId)
    || getConfiguredValue("DEFAULT_MODEL", upstreamId);

  if (!configured) {
    return [];
  }

  if (Array.isArray(configured)) {
    return configured.filter(Boolean);
  }

  if (typeof configured !== "string") {
    return [];
  }

  const trimmed = configured.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  return trimmed
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function toModelObject(model, upstreamId) {
  const modelOwner = getConfiguredValue("MODEL_OWNER", upstreamId) || "response-bridge";

  if (typeof model === "string") {
    return {
      id: model,
      object: "model",
      created: 0,
      owned_by: modelOwner,
    };
  }

  return {
    object: "model",
    created: 0,
    owned_by: modelOwner,
    ...model,
  };
}

async function parseJsonRequest(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

function isResponsesPath(pathname) {
  return pathname === RESPONSES_PATH || pathname.startsWith(`${RESPONSES_PATH}/`);
}

function isModelsPath(pathname) {
  return pathname === MODELS_PATH || pathname.startsWith(`${MODELS_PATH}/`);
}

function normalizePathname(pathname) {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.replace(/\/+$/, "");
  }

  return pathname;
}

function resolveRouteContext(pathname) {
  const upstreamMatch = pathname.match(/^\/(\d+)(\/.*)?$/);
  if (!upstreamMatch) {
    throw new HttpError(404, "Unsupported path. Use /{upstreamId}/v1/chat/completions, /{upstreamId}/v1/responses, or /{upstreamId}/v1/models.");
  }

  const upstreamId = upstreamMatch[1];
  if (!hasConfiguredUpstream(upstreamId)) {
    throw new HttpError(404, `Unknown upstream id: ${upstreamId}`);
  }

  return {
    upstreamId,
    pathname: normalizePathname(upstreamMatch[2] || "/"),
  };
}

function hasConfiguredUpstream(upstreamId) {
  return Boolean(getScopedConfiguredValue("UPSTREAM_BASE_URL", upstreamId));
}

function getScopedConfiguredValue(key, upstreamId) {
  const scopedValue = CONFIG[`${key}_${upstreamId}`];
  if (Array.isArray(scopedValue)) {
    return scopedValue.length > 0 ? scopedValue : undefined;
  }

  return scopedValue != null && scopedValue !== "" ? scopedValue : undefined;
}

function getConfiguredValue(key, upstreamId) {
  if (upstreamId != null) {
    const scopedValue = getScopedConfiguredValue(key, upstreamId);
    if (scopedValue !== undefined) {
      return scopedValue;
    }
  }

  const localValue = CONFIG[key];
  if (Array.isArray(localValue)) {
    return localValue.length > 0 ? localValue : undefined;
  }

  return localValue != null && localValue !== "" ? localValue : undefined;
}

function copyIfPresent(source, target, keys) {
  for (const key of keys) {
    if (source[key] != null) {
      target[key] = source[key];
    }
  }
}

function proxyId(prefix) {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${suffix}`;
}

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function stringifyContent(content) {
  if (typeof content === "string") {
    return content;
  }

  if (content == null) {
    return "";
  }

  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}





import crypto from "node:crypto";

const OC_VERSION = "1.15.0";
const PROXY_VERSION = "11";

const MODELS = [
  "deepseek-v4-flash-free",
  "big-pickle",
  "minimax-m2.5-free",
  "nemotron-3-super-free",
  "qwen3.6-plus-free",
];

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function ocId(prefix) {
  const ts = Date.now().toString(16);
  const rnd = crypto.randomBytes(12).toString("base64url").slice(0, 16);
  return `${prefix}_${ts}${rnd}`;
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aBuf = new TextEncoder().encode(a);
  const bBuf = new TextEncoder().encode(b);
  if (aBuf.length !== bBuf.length) return false;

  let diff = 0;
  for (let i = 0; i < aBuf.length; i++) diff |= aBuf[i] ^ bBuf[i];
  return diff === 0;
}

function getToken(request) {
  const authHeader = request.headers.get("authorization");
  const apiHeader = request.headers.get("x-api-key");

  if (authHeader) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }

  return apiHeader?.trim() || "";
}

function getApiKeys(env) {
  const keys = [];

  const primary = env.PROXY_API_KEY?.trim();
  if (primary) keys.push(["user-default", primary]);

  for (let i = 1; i <= 10; i++) {
    const key = env[`PROXY_API_KEY_${i}`]?.trim();
    if (key) keys.push([`user-${i}`, key]);
  }

  return keys;
}

function authenticate(request, env) {
  const token = getToken(request);
  if (!token) return null;

  for (const [name, key] of getApiKeys(env)) {
    if (safeEqual(token, key)) return name;
  }

  return null;
}

function sessionIdFor(user) {
  // Stateless deterministic session identity.
  // The upstream receives a stable per-user identifier without
  // requiring Worker global state, KV, or Durable Objects.
  const bytes = new TextEncoder().encode(`opencode-proxy:${user}`);
  const hash = crypto.subtle.digest("SHA-256", bytes);
  return hash.then((digest) => {
    const arr = new Uint8Array(digest);
    let hex = "";
    for (const b of arr) hex += b.toString(16).padStart(2, "0");
    return `ses_${hex.slice(0, 32)}`;
  });
}

function buildZenRequest(model, messages, stream, tools, tool_choice, sessionId) {
  const reqBody = {
    model,
    messages,
    stream: !!stream,
  };

  if (tools?.length) reqBody.tools = tools;
  if (tool_choice) reqBody.tool_choice = tool_choice;

  const body = JSON.stringify(reqBody);

  return {
    body,
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer public",
      "User-Agent":
        `opencode/${OC_VERSION} ` +
        "ai-sdk/provider-utils/4.0.23 " +
        "runtime/bun/1.3.13",
      "x-opencode-client": "cli",
      "x-opencode-project": "global",
      "x-opencode-request": ocId("msg"),
      "x-opencode-session": sessionId,
    },
  };
}

async function fetchZen(model, messages, stream, tools, tool_choice, sessionId) {
  const req = buildZenRequest(
    model,
    messages,
    stream,
    tools,
    tool_choice,
    sessionId
  );

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);

  try {
    return await fetch("https://opencode.ai/zen/v1/chat/completions", {
      method: "POST",
      headers: req.headers,
      body: req.body,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

function isUpstreamErrorPayload(data) {
  return !!(data?.error || data?.type === "error" || data?.name === "FreeUsageLimitError");
}

function rateLimitResponse(message) {
  return json({
    error: {
      message: `${message} (free model rate limit)`,
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    },
  }, 429);
}

async function proxyOpenAI(request, env) {
  const user = authenticate(request, env);
  if (!user) {
    return json({
      error: {
        message: "Invalid API key",
        type: "authentication_error",
        code: "invalid_api_key",
      },
    }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({
      error: {
        message: "Invalid JSON body",
        type: "invalid_request_error",
      },
    }, 400);
  }

  const { model, messages, stream, tools, tool_choice } = body || {};

  if (!MODELS.includes(model)) {
    return json({
      error: {
        message:
          `Unknown model: ${model}. Available: ${MODELS.join(", ")}`,
        type: "invalid_request_error",
      },
    }, 400);
  }

  if (!Array.isArray(messages)) {
    return json({
      error: {
        message: "`messages` must be an array",
        type: "invalid_request_error",
      },
    }, 400);
  }

  const sessionId = await sessionIdFor(user);

  console.log(
    "[OAI]",
    new Date().toISOString(),
    user,
    model,
    stream ? "stream" : "sync",
    "msgs:",
    messages.length
  );

  try {
    const upstream = await fetchZen(
      model,
      messages,
      !!stream,
      tools,
      tool_choice,
      sessionId
    );

    if (!stream) {
      const raw = await upstream.text();
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return json({
          error: {
            message: "Invalid upstream response",
            type: "upstream_error",
          },
        }, 502);
      }

      if (upstream.status === 429 || isUpstreamErrorPayload(data)) {
        return rateLimitResponse(
          data?.error?.message || data?.message || "Rate limit exceeded"
        );
      }

      return new Response(JSON.stringify(data), {
        status: upstream.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    if (!upstream.body) {
      return json({
        error: {
          message: "Empty response from upstream",
          type: "upstream_error",
        },
      }, 502);
    }

    const headers = new Headers({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch (error) {
    const message =
      error?.name === "AbortError"
        ? "Upstream timeout"
        : error?.message || "Upstream request failed";

    return json({
      error: {
        message,
        type: error?.name === "AbortError" ? "timeout_error" : "upstream_error",
      },
    }, error?.name === "AbortError" ? 504 : 502);
  }
}

function anthropicToOpenAI(body) {
  const messages = [];

  if (body.system) {
    const sys =
      typeof body.system === "string"
        ? body.system
        : Array.isArray(body.system)
          ? body.system.map((b) => b.text || "").join("\n")
          : "";

    if (sys) {
      messages.push({ role: "system", content: sys });
    }
  }

  for (const msg of body.messages || []) {
    if (typeof msg.content === "string") {
      messages.push({
        role: msg.role,
        content: msg.content,
      });
      continue;
    }

    if (!Array.isArray(msg.content)) continue;

    const text = msg.content
      .filter((b) => b.type === "text")
      .map((b) => b.text || "")
      .join("\n");

    const toolUses = msg.content.filter((b) => b.type === "tool_use");
    const toolResults = msg.content.filter((b) => b.type === "tool_result");

    if (toolUses.length && msg.role === "assistant") {
      messages.push({
        role: "assistant",
        content: text || null,
        tool_calls: toolUses.map((t) => ({
          id: t.id,
          type: "function",
          function: {
            name: t.name,
            arguments: JSON.stringify(t.input || {}),
          },
        })),
      });
    } else if (toolResults.length) {
      for (const b of toolResults) {
        const resultText =
          typeof b.content === "string"
            ? b.content
            : Array.isArray(b.content)
              ? b.content.map((c) => c.text || "").join("\n")
              : "";

        messages.push({
          role: "tool",
          tool_call_id: b.tool_use_id,
          content: resultText,
        });
      }
    } else {
      messages.push({
        role: msg.role,
        content: text,
      });
    }
  }

  const tools = (body.tools || []).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description || "",
      parameters: t.input_schema || {},
    },
  }));

  return {
    messages,
    tools: tools.length ? tools : undefined,
  };
}

function openAIToAnthropic(oaiResp, model, inputTokens) {
  const choice = oaiResp.choices?.[0];

  if (!choice) {
    return {
      id: ocId("msg"),
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "" }],
      model,
      stop_reason: "end_turn",
      usage: {
        input_tokens: inputTokens || 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    };
  }

  const content = [];

  if (choice.message?.content) {
    content.push({
      type: "text",
      text: choice.message.content,
    });
  }

  if (choice.message?.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      let input = {};
      try {
        input = JSON.parse(tc.function?.arguments || "{}");
      } catch {}

      content.push({
        type: "tool_use",
        id: tc.id || ocId("toolu"),
        name: tc.function?.name || "",
        input,
      });
    }
  }

  if (!content.length) {
    content.push({ type: "text", text: "" });
  }

  let stopReason = "end_turn";
  if (choice.finish_reason === "tool_calls") stopReason = "tool_use";
  else if (choice.finish_reason === "length") stopReason = "max_tokens";
  else if (choice.finish_reason === "stop") stopReason = "end_turn";

  return {
    id: ocId("msg"),
    type: "message",
    role: "assistant",
    content,
    model,
    stop_reason: stopReason,
    usage: {
      input_tokens: oaiResp.usage?.prompt_tokens || inputTokens || 0,
      output_tokens: oaiResp.usage?.completion_tokens || 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

function sseEncoder() {
  const encoder = new TextEncoder();
  return (event, data) =>
    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function transformAnthropicStream(upstream, model, inputTokens) {
  const msgId = ocId("msg");
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  let buffer = "";
  let started = false;
  let finished = false;
  let contentOpen = false;
  let outputTokens = 0;
  let toolBlocks = new Map();

  const emit = sseEncoder();

  return new ReadableStream({
    async start(controller) {
      const reader = upstream.getReader();

      const startMessage = () => {
        if (started) return;
        started = true;

        controller.enqueue(emit("message_start", {
          type: "message_start",
          message: {
            id: msgId,
            type: "message",
            role: "assistant",
            content: [],
            model,
            stop_reason: null,
            usage: {
              input_tokens: inputTokens || 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        }));
      };

      const closeAll = (stopReason = "end_turn") => {
        if (finished) return;
        finished = true;

        if (contentOpen) {
          controller.enqueue(emit("content_block_stop", {
            type: "content_block_stop",
            index: 0,
          }));
          contentOpen = false;
        }

        for (const [idx, block] of toolBlocks) {
          if (!block.closed) {
            controller.enqueue(emit("content_block_stop", {
              type: "content_block_stop",
              index: block.blockIndex,
            }));
            block.closed = true;
          }
        }

        controller.enqueue(emit("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason },
          usage: { output_tokens: outputTokens },
        }));

        controller.enqueue(emit("message_stop", {
          type: "message_stop",
        }));
      };

      const processLine = (line) => {
        if (!line.startsWith("data:")) return;

        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") return;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }

        const choice = parsed.choices?.[0];
        const delta = choice?.delta;
        if (!delta) return;

        startMessage();

        if (delta.content) {
          if (!contentOpen) {
            controller.enqueue(emit("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: {
                type: "text",
                text: "",
              },
            }));
            contentOpen = true;
          }

          controller.enqueue(emit("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: delta.content,
            },
          }));

          outputTokens += Math.ceil(delta.content.length / 4);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;

            if (!toolBlocks.has(idx)) {
              if (contentOpen) {
                controller.enqueue(emit("content_block_stop", {
                  type: "content_block_stop",
                  index: 0,
                }));
                contentOpen = false;
              }

              const blockIndex = idx + 1;

              toolBlocks.set(idx, {
                blockIndex,
                closed: false,
              });

              controller.enqueue(emit("content_block_start", {
                type: "content_block_start",
                index: blockIndex,
                content_block: {
                  type: "tool_use",
                  id: tc.id || ocId("toolu"),
                  name: tc.function?.name || "",
                  input: {},
                },
              }));
            }

            const block = toolBlocks.get(idx);

            if (tc.function?.arguments) {
              controller.enqueue(emit("content_block_delta", {
                type: "content_block_delta",
                index: block.blockIndex,
                delta: {
                  type: "input_json_delta",
                  partial_json: tc.function.arguments,
                },
              }));

              outputTokens += Math.ceil(
                tc.function.arguments.length / 4
              );
            }
          }
        }

        if (choice.finish_reason) {
          let stopReason = "end_turn";
          if (choice.finish_reason === "tool_calls") stopReason = "tool_use";
          else if (choice.finish_reason === "length") stopReason = "max_tokens";
          closeAll(stopReason);
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) processLine(line.trimEnd());
        }

        buffer += decoder.decode();
        if (buffer) processLine(buffer.trimEnd());

        if (!finished) closeAll("end_turn");
        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
  });
}

async function proxyAnthropic(request, env) {
  const user = authenticate(request, env);

  if (!user) {
    return json({
      type: "error",
      error: {
        type: "authentication_error",
        message: "Invalid API key",
      },
    }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Invalid JSON body",
      },
    }, 400);
  }

  const { model, stream } = body || {};

  if (!MODELS.includes(model)) {
    return json({
      type: "error",
      error: {
        type: "invalid_request_error",
        message:
          `Unknown model: ${model}. Available: ${MODELS.join(", ")}`,
      },
    }, 400);
  }

  const { messages, tools } = anthropicToOpenAI(body);
  const inputTokens = Math.floor(JSON.stringify(messages).length / 4);
  const sessionId = await sessionIdFor(user);

  console.log(
    "[ANT]",
    new Date().toISOString(),
    user,
    model,
    stream ? "stream" : "sync",
    "msgs:",
    messages.length
  );

  try {
    const upstream = await fetchZen(
      model,
      messages,
      !!stream,
      tools,
      undefined,
      sessionId
    );

    if (!stream) {
      const raw = await upstream.text();
      let data;

      try {
        data = JSON.parse(raw);
      } catch {
        return json({
          type: "error",
          error: {
            type: "upstream_error",
            message: "Invalid upstream response",
          },
        }, 502);
      }

      if (upstream.status === 429 || isUpstreamErrorPayload(data)) {
        return json({
          type: "error",
          error: {
            type: "rate_limit_error",
            message:
              (data?.error?.message || data?.message || "Rate limit exceeded") +
              " (free model rate limit)",
          },
        }, 429);
      }

      if (!data?.choices) {
        return json({
          type: "error",
          error: {
            type: "upstream_error",
            message: "Invalid upstream response",
          },
        }, 502);
      }

      return json(openAIToAnthropic(data, model, inputTokens));
    }

    if (!upstream.body) {
      return json({
        type: "error",
        error: {
          type: "upstream_error",
          message: "Empty response",
        },
      }, 502);
    }

    const transformed = transformAnthropicStream(
      upstream,
      model,
      inputTokens
    );

    return new Response(transformed, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return json({
      type: "error",
      error: {
        type: error?.name === "AbortError" ? "timeout_error" : "upstream_error",
        message: error?.message || "Upstream request failed",
      },
    }, error?.name === "AbortError" ? 504 : 502);
  }
}

function modelsResponse() {
  return json({
    object: "list",
    data: MODELS.map((id) => ({
      id,
      object: "model",
      created: 1779000000,
      owned_by: "opencode-free",
    })),
  });
}

function healthResponse(env) {
  const configured = getApiKeys(env).length > 0;

  return json({
    status: "ok",
    version: `v${PROXY_VERSION}`,
    models: MODELS.length,
    authentication: {
      configured,
      source: configured ? "cloudflare-secrets" : "not-configured",
    },
    endpoints: [
      "/v1/chat/completions",
      "/v1/messages",
      "/v1/models",
    ],
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-API-Key",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    const url = new URL(request.url);

    try {
      let response;

      if (url.pathname === "/health" && request.method === "GET") {
        response = healthResponse(env);
      } else if (url.pathname === "/v1/models" && request.method === "GET") {
        response = modelsResponse();
      } else if (
        url.pathname === "/v1/chat/completions" &&
        request.method === "POST"
      ) {
        response = await proxyOpenAI(request, env);
      } else if (
        url.pathname === "/v1/messages" &&
        request.method === "POST"
      ) {
        response = await proxyAnthropic(request, env);
      } else {
        response = json({
          error: {
            message: "Not found",
            type: "not_found",
          },
        }, 404);
      }

      return withCors(response);
    } catch (error) {
      console.error("[WORKER ERROR]", error);
      return withCors(json({
        error: {
          message: "Internal server error",
          type: "internal_error",
        },
      }, 500));
    }
  },
};

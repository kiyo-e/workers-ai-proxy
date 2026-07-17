// Anthropic Messages API <-> OpenAI Chat Completions 変換 (純関数)

// ---------- Types (最小限) ----------

export interface AnthropicRequest {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  system?: string | { type: "text"; text: string }[];
  tools?: AnthropicTool[];
  tool_choice?:
    | { type: "auto" }
    | { type: "any" }
    | { type: "none" }
    | { type: "tool"; name: string };
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  stream?: boolean;
  [key: string]: unknown;
}

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      tool_use_id: string;
      content?: string | { type: string; text?: string }[];
      is_error?: boolean;
    }
  | { type: string; [key: string]: unknown };

export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

interface OpenAIMessage {
  role: string;
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

// ---------- Request: Anthropic -> OpenAI ----------

function blockText(content?: string | { type: string; text?: string }[]): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  return content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

export interface ToOpenAIRequestOptions {
  /** 上流に送らないパラメータ名 (例: ["temperature", "top_p"]) */
  dropParams?: string[];
}

export function toOpenAIRequest(
  req: AnthropicRequest,
  model: string,
  options: ToOpenAIRequestOptions = {},
) {
  const messages: OpenAIMessage[] = [];

  if (req.system) {
    const sys =
      typeof req.system === "string"
        ? req.system
        : req.system.map((b) => b.text).join("\n");
    if (sys) messages.push({ role: "system", content: sys });
  }

  for (const m of req.messages) {
    if (typeof m.content === "string") {
      messages.push({ role: m.role, content: m.content });
      continue;
    }

    if (m.role === "assistant") {
      const texts: string[] = [];
      const toolCalls: OpenAIToolCall[] = [];
      for (const b of m.content) {
        if (b.type === "text") texts.push((b as { text: string }).text);
        else if (b.type === "tool_use") {
          const t = b as { id: string; name: string; input: unknown };
          toolCalls.push({
            id: t.id,
            type: "function",
            function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
          });
        }
        // thinking ブロックは往路では落とす
      }
      const msg: OpenAIMessage = {
        role: "assistant",
        content: texts.length ? texts.join("\n") : null,
      };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else {
      // user: tool_result は role:"tool" として先に出す (OpenAI の順序要件)
      const texts: string[] = [];
      for (const b of m.content) {
        if (b.type === "tool_result") {
          const r = b as {
            tool_use_id: string;
            content?: string | { type: string; text?: string }[];
            is_error?: boolean;
          };
          let text = blockText(r.content);
          if (r.is_error) text = `[error] ${text}`;
          messages.push({ role: "tool", content: text, tool_call_id: r.tool_use_id });
        } else if (b.type === "text") {
          texts.push((b as { text: string }).text);
        }
        // image 等は GLM-5.2 (text only) では落とす
      }
      if (texts.length) messages.push({ role: "user", content: texts.join("\n") });
    }
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    max_tokens: req.max_tokens,
    stream: req.stream ?? false,
  };
  if (req.stream) body.stream_options = { include_usage: true };
  if (req.temperature != null) body.temperature = req.temperature;
  if (req.top_p != null) body.top_p = req.top_p;
  if (req.stop_sequences?.length) body.stop = req.stop_sequences;

  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: t.input_schema,
      },
    }));
  }
  if (req.tool_choice) {
    const tc = req.tool_choice;
    body.tool_choice =
      tc.type === "auto"
        ? "auto"
        : tc.type === "any"
          ? "required"
          : tc.type === "none"
            ? "none"
            : { type: "function", function: { name: tc.name } };
  }
  for (const p of options.dropParams ?? []) delete body[p];
  return body;
}

// ---------- stop_reason ----------

export function toStopReason(finish?: string | null): string {
  switch (finish) {
    case "tool_calls":
      return "tool_use";
    case "length":
      return "max_tokens";
    default:
      return "end_turn";
  }
}

// ---------- Response (非stream): OpenAI -> Anthropic ----------

export function toAnthropicResponse(oai: any, model: string) {
  const choice = oai.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  const content: ContentBlock[] = [];

  if (msg.reasoning_content) {
    content.push({ type: "thinking", thinking: msg.reasoning_content, signature: "" });
  }
  if (msg.content) {
    content.push({ type: "text", text: msg.content });
  }
  for (const tc of msg.tool_calls ?? []) {
    let input: unknown = {};
    try {
      input = JSON.parse(tc.function?.arguments || "{}");
    } catch {
      input = { _raw: tc.function?.arguments };
    }
    content.push({
      type: "tool_use",
      id: tc.id ?? `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      name: tc.function?.name ?? "",
      input,
    });
  }

  return {
    id: oai.id ?? `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: toStopReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: oai.usage?.prompt_tokens ?? 0,
      output_tokens: oai.usage?.completion_tokens ?? 0,
      cache_read_input_tokens: oai.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    },
  };
}

// ---------- Streaming: OpenAI SSE -> Anthropic SSE ----------

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

type BlockType = "thinking" | "text" | "tool_use";

/**
 * OpenAI chat.completions の SSE ストリームを Anthropic Messages SSE に変換する
 * TransformStream (byte in / byte out)
 */
export function openAIToAnthropicStream(model: string): TransformStream<Uint8Array, Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  let buf = "";
  let started = false;
  let msgId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let blockIndex = -1;
  let openBlock: BlockType | null = null;
  const toolBlockByIndex = new Map<number, number>(); // openai tool index -> anthropic block index
  let currentToolIndex: number | null = null;
  let finishReason: string | null = null;
  let usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null = null;

  function emit(controller: TransformStreamDefaultController<Uint8Array>, s: string) {
    controller.enqueue(enc.encode(s));
  }

  function start(controller: TransformStreamDefaultController<Uint8Array>) {
    if (started) return;
    started = true;
    emit(
      controller,
      sse("message_start", {
        type: "message_start",
        message: {
          id: msgId,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    );
  }

  function closeBlock(controller: TransformStreamDefaultController<Uint8Array>) {
    if (openBlock == null) return;
    emit(controller, sse("content_block_stop", { type: "content_block_stop", index: blockIndex }));
    openBlock = null;
    currentToolIndex = null;
  }

  function openNewBlock(
    controller: TransformStreamDefaultController<Uint8Array>,
    type: BlockType,
    contentBlock: Record<string, unknown>,
  ) {
    closeBlock(controller);
    blockIndex += 1;
    openBlock = type;
    emit(
      controller,
      sse("content_block_start", {
        type: "content_block_start",
        index: blockIndex,
        content_block: contentBlock,
      }),
    );
  }

  function handleChunk(controller: TransformStreamDefaultController<Uint8Array>, chunk: any) {
    if (chunk.id && !started) msgId = chunk.id;
    start(controller);

    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};

    // reasoning (thinking)
    if (delta.reasoning_content) {
      if (openBlock !== "thinking") {
        openNewBlock(controller, "thinking", { type: "thinking", thinking: "", signature: "" });
      }
      emit(
        controller,
        sse("content_block_delta", {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "thinking_delta", thinking: delta.reasoning_content },
        }),
      );
    }

    // text
    if (delta.content) {
      if (openBlock !== "text") {
        openNewBlock(controller, "text", { type: "text", text: "" });
      }
      emit(
        controller,
        sse("content_block_delta", {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "text_delta", text: delta.content },
        }),
      );
    }

    // tool calls
    for (const tc of delta.tool_calls ?? []) {
      const oaiIdx: number = tc.index ?? 0;
      if (!toolBlockByIndex.has(oaiIdx)) {
        openNewBlock(controller, "tool_use", {
          type: "tool_use",
          id: tc.id ?? `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
          name: tc.function?.name ?? "",
          input: {},
        });
        toolBlockByIndex.set(oaiIdx, blockIndex);
        currentToolIndex = oaiIdx;
      } else if (currentToolIndex !== oaiIdx) {
        currentToolIndex = oaiIdx;
      }
      const args = tc.function?.arguments;
      if (args) {
        emit(
          controller,
          sse("content_block_delta", {
            type: "content_block_delta",
            index: toolBlockByIndex.get(oaiIdx)!,
            delta: { type: "input_json_delta", partial_json: args },
          }),
        );
      }
    }
  }

  function finish(controller: TransformStreamDefaultController<Uint8Array>) {
    start(controller); // 空レスポンスでもイベント列は完結させる
    closeBlock(controller);
    emit(
      controller,
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: toStopReason(finishReason), stop_sequence: null },
        usage: {
          input_tokens: usage?.prompt_tokens ?? 0,
          output_tokens: usage?.completion_tokens ?? 0,
          cache_read_input_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
        },
      }),
    );
    emit(controller, sse("message_stop", { type: "message_stop" }));
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          handleChunk(controller, JSON.parse(payload));
        } catch {
          // 壊れた行は無視
        }
      }
    },
    flush(controller) {
      finish(controller);
    },
  });
}

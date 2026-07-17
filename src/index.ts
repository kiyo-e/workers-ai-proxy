import { Hono } from "hono";
import {
  type AnthropicRequest,
  toOpenAIRequest,
  toAnthropicResponse,
  openAIToAnthropicStream,
} from "./convert";

type Env = {
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDFLARE_API_TOKEN: string;
  /** 未設定なら認証なし。設定時は x-api-key / Authorization: Bearer と照合 */
  PROXY_API_KEY?: string;
  /** デフォルト: @cf/zai-org/glm-5.2 */
  MODEL?: string;
  /** 上流に送らないパラメータ名 (カンマ区切り。例: "temperature,top_p") */
  DROP_PARAMS?: string;
};

const DEFAULT_MODEL = "@cf/zai-org/glm-5.2";

const app = new Hono<{ Bindings: Env }>();

function err(status: number, type: string, message: string) {
  return Response.json({ type: "error", error: { type, message } }, { status });
}

// 認証 (PROXY_API_KEY 設定時のみ)
app.use("/v1/*", async (c, next) => {
  const key = c.env.PROXY_API_KEY;
  if (key) {
    const got =
      c.req.header("x-api-key") ??
      c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
    if (got !== key) return err(401, "authentication_error", "invalid api key");
  }
  await next();
});

app.get("/", (c) => c.json({ ok: true, model: c.env.MODEL ?? DEFAULT_MODEL }));

// Claude Code が呼ぶ token カウント (ざっくり推定で返す)
app.post("/v1/messages/count_tokens", async (c) => {
  const body = await c.req.json<AnthropicRequest>();
  const text = JSON.stringify(body.messages) + JSON.stringify(body.system ?? "");
  return c.json({ input_tokens: Math.ceil(text.length / 4) });
});

app.post("/v1/messages", async (c) => {
  let body: AnthropicRequest;
  try {
    body = await c.req.json<AnthropicRequest>();
  } catch {
    return err(400, "invalid_request_error", "invalid JSON body");
  }
  if (!body.messages?.length) {
    return err(400, "invalid_request_error", "messages is required");
  }

  const model = c.env.MODEL ?? DEFAULT_MODEL;
  const upstream = `https://api.cloudflare.com/client/v4/accounts/${c.env.CLOUDFLARE_ACCOUNT_ID}/ai/v1/chat/completions`;

  // prefix caching 用の session affinity:
  // 1. クライアントの x-session-affinity をそのまま転送
  // 2. なければ Anthropic metadata.user_id から導出 (Claude Code は session id 入りの値を送る)
  const affinity =
    c.req.header("x-session-affinity") ??
    (body.metadata as { user_id?: string } | undefined)?.user_id;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${c.env.CLOUDFLARE_API_TOKEN}`,
    "Content-Type": "application/json",
  };
  if (affinity) headers["x-session-affinity"] = affinity;

  const res = await fetch(upstream, {
    method: "POST",
    headers,
    body: JSON.stringify(
      toOpenAIRequest(body, model, {
        dropParams: c.env.DROP_PARAMS?.split(",")
          .map((p) => p.trim())
          .filter(Boolean),
      }),
    ),
  });

  if (!res.ok) {
    const detail = await res.text();
    return err(
      res.status === 429 ? 429 : 502,
      res.status === 429 ? "rate_limit_error" : "api_error",
      `upstream ${res.status}: ${detail.slice(0, 500)}`,
    );
  }

  if (body.stream) {
    if (!res.body) return err(502, "api_error", "upstream returned no body");
    return new Response(res.body.pipeThrough(openAIToAnthropicStream(body.model)), {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  const oai = await res.json();
  return c.json(toAnthropicResponse(oai, body.model));
});

export default app;

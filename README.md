# glm-proxy

Anthropic Messages API 互換の超薄い Hono proxy。Claude Code から Cloudflare Workers AI の `@cf/zai-org/glm-5.2` を使うためのもの。

```text
Claude Code ── /v1/messages (Anthropic形式) ──▶ glm-proxy (CF Worker)
                                                   │ 変換
                                                   ▼
                        Workers AI /ai/v1/chat/completions (OpenAI形式)
```

対応: system / tools / tool_choice / tool_use / tool_result の双方向変換、Anthropic SSE ストリーミング (`message_start` → `content_block_*` → `message_delta` → `message_stop`)、GLM の `reasoning_content` → thinking ブロック、`count_tokens`(概算)。

## セットアップ

```bash
npm install

# 3つの値をすべて secret として設定 (リポジトリには認証情報を一切残さない)
npx wrangler secret put CLOUDFLARE_ACCOUNT_ID  # Cloudflare Account ID
npx wrangler secret put CLOUDFLARE_API_TOKEN   # Workers AI 権限付き token
npx wrangler secret put PROXY_API_KEY          # proxy の認証キー (任意の文字列)

npm run deploy
```

`wrangler.jsonc` の `vars` で挙動を調整できる:

- `MODEL` … 上流のモデル ID (デフォルト `@cf/zai-org/glm-5.2`)
- `DROP_PARAMS` … 上流に送らないパラメータ名のカンマ区切り (デフォルト `temperature`。GLM-5.2 は temperature=1 以外を `invalid temperature` エラーで拒否するため)

ローカル開発は `npm run dev`。secrets は `.dev.vars` に置く (`.dev.vars.example` を参考に)。

```bash
cp .dev.vars.example .dev.vars
# .dev.vars に実際の値を埋める
```

## 動作確認

```bash
curl -X POST https://glm-proxy.<subdomain>.workers.dev/v1/messages \
  -H "x-api-key: $PROXY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"glm","max_tokens":256,"messages":[{"role":"user","content":"日本語で短く自己紹介して"}]}'
```

## Claude Code から使う

```bash
export ANTHROPIC_BASE_URL="https://glm-proxy.<subdomain>.workers.dev"
export ANTHROPIC_AUTH_TOKEN="$PROXY_API_KEY"

export ANTHROPIC_DEFAULT_OPUS_MODEL="glm-5.2"
export ANTHROPIC_DEFAULT_SONNET_MODEL="glm-5.2"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="glm-5.2"
export ANTHROPIC_SMALL_FAST_MODEL="glm-5.2"
export CLAUDE_CODE_SUBAGENT_MODEL="glm-5.2"

# Workers AI 上の GLM-5.2 は 262,144 token context
export CLAUDE_CODE_MAX_CONTEXT_TOKENS=262144

claude --model glm-5.2
```

リクエスト中の `model` は無視され、常に `MODEL` 変数 (デフォルト `@cf/zai-org/glm-5.2`) に転送されます。別モデルにしたい場合は `wrangler.jsonc` の `MODEL` を変更。

## Prompt caching (prefix cache)

Workers AI の prefix cache を効かせるため、上流リクエストに `x-session-affinity` を付与します。値の決定順:

1. クライアントからの `x-session-affinity` ヘッダー (そのまま転送)
2. Anthropic リクエストの `metadata.user_id` (Claude Code が session id 入りの値を自動送信するので、通常は何もしなくても会話単位で affinity が固定される)
3. どちらもなければ付与しない

明示的に固定したい場合は Claude Code 側で:

```bash
export ANTHROPIC_CUSTOM_HEADERS="x-session-affinity: my-session-1"
```

なお prefix cache は先頭からの完全一致で判定されるため、system prompt の先頭に timestamp 等の動的値を入れると毎回無効になります。

## 制限

- 画像入力は落とします (GLM-5.2 は text only)
- token カウントは概算 (文字数/4)
- prompt caching / batches / beta 機能は未対応

import assert from "node:assert";
import {
  toOpenAIRequest,
  toAnthropicResponse,
  openAIToAnthropicStream,
  type AnthropicRequest,
} from "../src/convert.ts";

// ---- request 変換 ----
const req: AnthropicRequest = {
  model: "glm",
  max_tokens: 100,
  system: "you are helpful",
  tools: [{ name: "get_weather", description: "d", input_schema: { type: "object" } }],
  tool_choice: { type: "auto" },
  messages: [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "checking" },
        { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "tokyo" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "sunny" },
        { type: "text", text: "thanks" },
      ],
    },
  ],
};

const oai = toOpenAIRequest(req, "@cf/zai-org/glm-5.2") as any;
assert.equal(oai.model, "@cf/zai-org/glm-5.2");
assert.equal(oai.messages[0].role, "system");
assert.equal(oai.messages[1].content, "hi");
assert.equal(oai.messages[2].tool_calls[0].function.name, "get_weather");
assert.equal(oai.messages[3].role, "tool");
assert.equal(oai.messages[3].tool_call_id, "toolu_1");
assert.equal(oai.messages[4].content, "thanks");
assert.equal(oai.tool_choice, "auto");
assert.equal(oai.tools[0].function.name, "get_weather");

// ---- dropParams ----
const dropped = toOpenAIRequest(
  { ...req, temperature: 0, top_p: 0.9 },
  "@cf/zai-org/glm-5.2",
  { dropParams: ["temperature", "top_p"] },
) as any;
assert.ok(!("temperature" in dropped));
assert.ok(!("top_p" in dropped));
assert.equal(dropped.max_tokens, 100);

// ---- 非stream response 変換 ----
const resp = toAnthropicResponse(
  {
    id: "cmpl-1",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content: "let me check",
          reasoning_content: "thinking...",
          tool_calls: [
            { id: "call_1", function: { name: "get_weather", arguments: '{"city":"tokyo"}' } },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  },
  "glm",
) as any;
assert.equal(resp.stop_reason, "tool_use");
assert.equal(resp.content[0].type, "thinking");
assert.equal(resp.content[1].type, "text");
assert.deepEqual(resp.content[2].input, { city: "tokyo" });
assert.equal(resp.usage.input_tokens, 10);

// ---- stream 変換 ----
const chunks = [
  { id: "cmpl-2", choices: [{ delta: { reasoning_content: "hmm" } }] },
  { choices: [{ delta: { content: "Hello" } }] },
  { choices: [{ delta: { content: " world" } }] },
  {
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 0, id: "call_9", function: { name: "get_weather", arguments: '{"ci' } },
          ],
        },
      },
    ],
  },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"tokyo"}' } }] } }] },
  { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 7, completion_tokens: 3 } },
];
const sseInput =
  chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

const stream = new Blob([sseInput]).stream().pipeThrough(openAIToAnthropicStream("glm"));
const out = await new Response(stream).text();

const events = [...out.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
assert.deepEqual(events, [
  "message_start",
  "content_block_start", // thinking
  "content_block_delta",
  "content_block_stop",
  "content_block_start", // text
  "content_block_delta",
  "content_block_delta",
  "content_block_stop",
  "content_block_start", // tool_use
  "content_block_delta",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
]);
assert.ok(out.includes('"partial_json":"{\\"ci"'));
assert.ok(out.includes('"stop_reason":"tool_use"'));
assert.ok(out.includes('"output_tokens":3'));
assert.ok(out.includes('"id":"cmpl-2"'));

console.log("all tests passed");

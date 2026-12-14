import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import { sanitizeBody } from "../../privacy/privacy.ts";

import { checkChatGptRequest } from "./schema.ts";

function createRequest(): Record<string, any> {
  return { model: "fixture-model", input: [{ role: "user", content: "" }], stream: true, store: false };
}

function createRichRequest(): Record<string, any> {
  return {
    ...createRequest(),
    input: [
      { role: "developer", content: "Fixture instructions" },
      { type: "message", role: "user", content: [
        { type: "input_text", text: "" },
        { type: "input_image", image_url: "data:image/png;base64,ZmFrZQ==", detail: "original" },
        { type: "input_file", file_data: "data:application/pdf;base64,ZmFrZQ==", filename: "fixture.pdf" },
      ] },
      { type: "additional_tools", role: "developer", tools: [
        { type: "function", name: "read_fixture", parameters: { type: "object", properties: { any_user_key: { type: "string" } } }, strict: true },
      ] },
      { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "opaque-fixture-signature", status: "completed" },
      { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "read_fixture", namespace: "local", arguments: '{"anything":{"private_user_key":1}}', status: "completed" },
      { type: "function_call_output", call_id: "call_fixture", output: [
        { type: "input_text", text: "Fixture result" },
        { type: "input_image", file_id: "file_fixture", image_url: null },
      ], name: null, namespace: null, status: null, caller: { type: "direct" } },
      { type: "custom_tool_call", call_id: "custom_fixture", name: "execute_fixture", namespace: "local", input: "opaque command", caller: null },
      { type: "custom_tool_call_output", call_id: "custom_fixture", output: "opaque result" },
      { type: "web_search_call", id: "ws_fixture", status: "completed", action: { type: "search", queries: ["fixture"], sources: [{ type: "url", url: "https://example.com/fixture" }] } },
      { type: "message", id: "msg_fixture", role: "assistant", phase: "commentary", status: "completed", content: [
        { type: "output_text", text: "Fixture response", annotations: [{ type: "url_citation", start_index: 0, end_index: 4, title: "Fixture", url: "https://example.com/fixture" }], logprobs: [] },
        { type: "refusal", refusal: "" },
      ] },
    ],
    tools: [
      { type: "namespace", name: "local", description: "Fixture tools", tools: [
        { type: "function", name: "read_fixture", parameters: { type: "object", properties: { fixture: { type: "string" } }, required: ["fixture"], additionalProperties: false }, output_schema: { type: "object", properties: {} }, strict: true, defer_loading: false },
        { type: "custom", name: "execute_fixture", format: { type: "grammar", syntax: "lark", definition: "start: WORD" }, allowed_callers: ["direct"], async: false },
      ] },
      { type: "web_search", external_web_access: true, filters: { allowed_domains: ["example.com"] }, user_location: { type: "approximate", country: "TR", timezone: "Europe/Istanbul" } },
    ],
    tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "local.read_fixture" }, { type: "custom", name: "local.execute_fixture" }, { type: "web_search" }] },
    parallel_tool_calls: true,
    reasoning: { effort: "max", summary: "auto", context: "all_turns", mode: "pro" },
    text: { verbosity: "high", format: { type: "json_schema", name: "fixture", schema: { type: "object", properties: { any_user_key: { type: "string" } } }, strict: true } },
    include: ["reasoning.encrypted_content", "message.input_image.image_url", "web_search_call.action.sources"],
    stream_options: { include_obfuscation: true }, prompt_cache_key: "opaque-fixture-key",
  };
}

test("ChatGPT schemas accept a complete multimodal/tool/reasoning round trip without rewriting bytes", async () => {
  const request = createRichRequest();
  expect(checkChatGptRequest(request)).toBe(true);
  const original = Buffer.from(` { "instructions": "", ${JSON.stringify(request).slice(1, -1)} }\n`);
  for (const [encoding, body] of [["identity", original], ["gzip", gzipSync(original)]] as const) {
    const result = await sanitizeBody({ body, encoding, checkBody: checkChatGptRequest, maxBodyBytes: 1024 * 1024 });
    expect("body" in result && result.body.equals(original)).toBe(true);
  }
});

test("ChatGPT schemas reject unknown protocol fields at every representative boundary", () => {
  const mutate: ((request: Record<string, any>) => void)[] = [
    (request) => { request.unknown = true; },
    (request) => { request.input[0].unknown = true; },
    (request) => { request.input[1].content[0].unknown = true; },
    (request) => { request.input[1].content[1].unknown = true; },
    (request) => { request.input[1].content[2].unknown = true; },
    (request) => { request.input[2].tools[0].unknown = true; },
    (request) => { request.input[3].unknown = true; },
    (request) => { request.input[4].unknown = true; },
    (request) => { request.input[5].unknown = true; },
    (request) => { request.input[5].caller.unknown = true; },
    (request) => { request.input[8].action.sources[0].unknown = true; },
    (request) => { request.input[9].content[0].annotations[0].unknown = true; },
    (request) => { request.tools[0].unknown = true; },
    (request) => { request.tools[0].tools[0].unknown = true; },
    (request) => { request.tools[0].tools[1].format.unknown = true; },
    (request) => { request.tools[1].filters.unknown = true; },
    (request) => { request.tools[1].user_location.unknown = true; },
    (request) => { request.tool_choice.tools[0].unknown = true; },
    (request) => { request.reasoning.unknown = true; },
    (request) => { request.text.format.unknown = true; },
    (request) => { request.stream_options.unknown = true; },
  ];
  for (const change of mutate) {
    const request = createRichRequest();
    change(request);
    expect(checkChatGptRequest(request)).toBe(false);
  }
});

test("ChatGPT schemas keep user JSON Schema and exact numeric literals opaque", async () => {
  const body = Buffer.from('{"model":"fixture","input":[{"role":"user","content":""}],"stream":true,"store":false,"text":{"format":{"type":"json_schema","name":"fixture","schema":{"type":"object","properties":{"__proto__":{"type":"string"},"private_key":{"default":9007199254740993,"minimum":1e-999}}}}}}');
  const result = await sanitizeBody({ body, checkBody: checkChatGptRequest, encoding: "identity", maxBodyBytes: 4096 });
  expect("body" in result && result.body.equals(body)).toBe(true);
  for (const key of ["__proto__", "constructor", "toString"]) {
    const request = JSON.parse(`{"model":"fixture","input":[{"role":"user","content":"","${key}":true}],"stream":true,"store":false}`);
    expect(checkChatGptRequest(request)).toBe(false);
  }
});

test("ChatGPT required fields, discriminators and optionality cannot be bypassed by null or arrays", () => {
  for (const field of ["model", "input", "stream", "store"]) {
    for (const value of [undefined, null, [], {}, ""]) {
      expect(checkChatGptRequest({ ...createRequest(), [field]: value })).toBe(false);
    }
  }
  for (const input of [[], "text", [null], [[]], [{ role: "system", content: "fixture" }], [{ role: "user", content: null }], [{ role: "user" }], [{ type: "unknown" }]]) {
    expect(checkChatGptRequest({ ...createRequest(), input })).toBe(false);
  }
  expect(checkChatGptRequest({ ...createRequest(), stream: false })).toBe(false);
  expect(checkChatGptRequest({ ...createRequest(), store: true })).toBe(false);
  expect(checkChatGptRequest({ ...createRequest(), instructions: null })).toBe(false);
  expect(checkChatGptRequest({ ...createRequest(), reasoning: { summary: null } })).toBe(true);
  expect(checkChatGptRequest(createRequest())).toBe(true);
});

test("ChatGPT rejects every named field unsupported by plan usage", () => {
  for (const field of ["temperature", "top_p", "top_logprobs", "max_output_tokens", "max_tool_calls", "metadata", "background", "conversation", "previous_response_id", "moderation", "multi_agent", "prompt", "prompt_cache_retention", "safety_identifier", "truncation", "user", "service_tier"]) {
    expect(checkChatGptRequest({ ...createRequest(), [field]: null })).toBe(false);
  }
});

test("ChatGPT tool definitions enforce namespaces and reject unsupported execution types", () => {
  for (const type of ["function", "custom", "image_generation", "file_search", "code_interpreter", "computer", "mcp", "tool_search", "programmatic_tool_calling"]) {
    expect(checkChatGptRequest({ ...createRequest(), tools: [{ type, name: "fixture" }] })).toBe(false);
  }
  for (const change of [
    { allowed_callers: ["programmatic"] }, { defer_loading: true }, { type: "tool_search" }, { name: "invalid.name" }, { parameters: [] },
  ]) {
    const request = createRichRequest();
    Object.assign(request.tools[0].tools[0], change);
    expect(checkChatGptRequest(request)).toBe(false);
  }
  const request = createRichRequest();
  request.input[5].caller = { type: "program", caller_id: "fixture" };
  expect(checkChatGptRequest(request)).toBe(false);
});

test("ChatGPT image and file sources require one supported representation", () => {
  const valid = [
    { type: "input_image", image_url: "https://images.example/fixture.png", detail: "low" },
    { type: "input_image", file_id: "fixture-image" },
    { type: "input_file", file_url: "https://files.example/fixture.pdf" },
    { type: "input_file", file_data: "ZmFrZQ==", filename: "fixture.pdf" },
    { type: "input_file", file_id: "fixture-file", file_url: null },
  ];
  const invalid = [
    { type: "input_image" }, { type: "input_image", image_url: null, file_id: null },
    { type: "input_image", image_url: "file:///fixture.png" },
    { type: "input_image", image_url: "http://127.0.0.1/fixture.png" },
    { type: "input_image", image_url: "https://user:secret@example.com/fixture" },
    { type: "input_image", image_url: "data:image/svg+xml;base64,ZmFrZQ==" },
    { type: "input_image", image_url: "data:image/png;base64,ZmFrZQ??" },
    { type: "input_image", image_url: "https://example.com/a.png", file_id: "fixture" },
    { type: "input_file", file_data: "invalid base64" },
    { type: "input_file", file_data: "ZmFrZQ==", file_url: "https://example.com/a.pdf" },
  ];
  for (const content of valid) {
    expect(checkChatGptRequest({ ...createRequest(), input: [{ role: "user", content: [content] }] })).toBe(true);
  }
  for (const content of invalid) {
    expect(checkChatGptRequest({ ...createRequest(), input: [{ role: "user", content: [content] }] })).toBe(false);
  }
});

test("ChatGPT reasoning and structured output settings are closed, including nested values", () => {
  for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    expect(checkChatGptRequest({ ...createRequest(), reasoning: { effort } })).toBe(true);
  }
  for (const reasoning of [{ effort: "ultra" }, { effort: "persistent" }, { effort: "unknown" }, { mode: "unknown" }, { summary: "unknown" }, { context: "unknown" }, { effort: [] }]) {
    expect(checkChatGptRequest({ ...createRequest(), reasoning })).toBe(false);
  }
  for (const format of [{ type: "unknown" }, { type: "json_schema", name: "fixture", schema: [] }, { type: "json_schema", schema: {} }]) {
    expect(checkChatGptRequest({ ...createRequest(), text: { format } })).toBe(false);
  }
  for (const type of ["text", "json_object"]) {
    expect(checkChatGptRequest({ ...createRequest(), text: { format: { type } } })).toBe(true);
  }
});

test("ChatGPT validates mode settings and stateless hosted tool history", () => {
  const agent = { agent_name: "/root" };
  const experimental = { persistent: { deadline: "24h" } };
  const timing = [
    { type: "reasoning_deadline", id: "r", deadline: "2026-12-08T14:00:00Z", reason: "activated" },
    { type: "clock_call", id: "c", call_id: "time" },
    { type: "clock_call_output", id: "o", call_id: "time", output: "2026-12-08T13:00:00Z" },
  ];
  const collaboration = [
    { type: "multi_agent_call", id: "c", call_id: "spawn", action: "spawn_agent", arguments: "{}", agent },
    { type: "multi_agent_call_output", id: "o", call_id: "spawn", action: "spawn_agent", output: [{ type: "output_text", text: "{}", annotations: [] }], agent },
    { type: "agent_message", id: "m", author: "/root/a", recipient: "/root", content: [{ type: "encrypted_content", encrypted_content: "opaque" }], agent },
  ];
  const request = createRequest();
  expect(checkChatGptRequest({ ...request, reasoning: { experimental }, tools: [{ type: "clock" }], input: timing })).toBe(true);
  expect(checkChatGptRequest({ ...request, multi_agent: { enabled: true }, input: collaboration })).toBe(true);
  for (const settings of [
    { reasoning: { experimental } }, { reasoning: { experimental, effort: "max" }, tools: [{ type: "clock" }] },
    { reasoning: { experimental: { persistent: { deadline: "2h" } } }, tools: [{ type: "clock" }] },
    { multi_agent: { enabled: true, max_concurrent_subagents: 0 } }, { multi_agent: { enabled: true, extra: true } },
  ]) {
    expect(checkChatGptRequest({ ...request, ...settings })).toBe(false);
  }
});

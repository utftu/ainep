import { d, type Schema } from "desy";

function createObject(fields: Record<string, Schema<any>>): ReturnType<typeof d.object> {
  const schema = d.mixed();
  schema.test((value) => Array.isArray(value) ? "Expected an object" : "");
  return schema.object(Object.assign(Object.create(null), fields));
}

function allowAbsent(schema: Schema<any>): Schema<any> {
  return d.mixed().oneOf([schema]).undefinable();
}

function allowNull(schema: Schema<any>): Schema<any> {
  return d.mixed().oneOf([schema, d.null()]);
}

function choose(values: string[]): ReturnType<typeof d.string> {
  return d.string().oneOf(values);
}

function checkHttps(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function checkBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) {
    return false;
  }
  let padding = 0;
  for (const char of value) {
    if (char === "=") {
      padding++;
      if (padding > 2) {
        return false;
      }
      continue;
    }
    if (padding !== 0 || !"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".includes(char)) {
      return false;
    }
  }
  return value.length > padding;
}

function checkInlineFile(value: string): boolean {
  if (!value.startsWith("data:")) {
    return checkBase64(value);
  }
  const separator = value.indexOf(";base64,");
  if (separator <= 5) {
    return false;
  }
  const mime = value.slice(5, separator);
  if (!mime.includes("/") || [...mime].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) >= 127 || char === ";")) {
    return false;
  }
  return checkBase64(value.slice(separator + 8));
}

function checkImage(value: string): boolean {
  if (checkHttps(value)) {
    return true;
  }
  for (const mime of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
    const prefix = `data:${mime};base64,`;
    if (value.startsWith(prefix)) {
      return checkBase64(value.slice(prefix.length));
    }
  }
  return false;
}

function checkSingleSource(value: Record<string, unknown>, keys: string[]): string {
  let count = 0;
  for (const key of keys) {
    if (value[key] !== undefined && value[key] !== null) {
      count++;
    }
  }
  return count === 1 ? "" : "Expected exactly one source";
}

const text = d.mixed().notVoid().oneOf([d.string().allowEmpty()]);
const identifier = d.string().max(512);
const toolName = d.string().max(128).test((value) => {
  for (const char of value) {
    if (!"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-".includes(char)) {
      return "Unsupported tool name";
    }
  }
  return "";
});
const number = d.number().test((value) => Number.isFinite(value) ? "" : "Expected a finite number");
const integer = d.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const status = choose(["in_progress", "completed", "incomplete"]);
const nullableText = allowNull(text);
const nullableId = allowNull(identifier);
const optionalStatus = allowAbsent(allowNull(status));
const userSchema = createObject({}).loose();
const inputText = createObject({ type: choose(["input_text"]), text });
const inputImage = createObject({
  type: choose(["input_image"]),
  image_url: allowAbsent(allowNull(d.string().test((value) => checkImage(value) ? "" : "Unsupported image source"))),
  file_id: allowAbsent(nullableId),
  detail: allowAbsent(choose(["auto", "low", "high", "original"])),
}).test((value) => checkSingleSource(value, ["image_url", "file_id"]));
const inputFile = createObject({
  type: choose(["input_file"]),
  file_data: allowAbsent(allowNull(d.string().test((value) => checkInlineFile(value) ? "" : "Unsupported inline file"))),
  file_url: allowAbsent(allowNull(d.string().test((value) => checkHttps(value) ? "" : "Unsupported file URL"))),
  file_id: allowAbsent(nullableId), filename: allowAbsent(nullableText),
  detail: allowAbsent(choose(["auto", "low", "high"])),
}).test((value) => checkSingleSource(value, ["file_data", "file_url", "file_id"]));
const inputContent = d.mixed().oneOf([inputText, inputImage, inputFile]);
const outputContent = d.mixed().oneOf([text, d.array(inputContent)]);
const annotation = d.mixed().oneOf([
  createObject({ type: choose(["url_citation"]), start_index: integer, end_index: integer, title: text, url: text }),
  createObject({ type: choose(["file_citation"]), file_id: identifier, filename: text, index: integer }),
  createObject({ type: choose(["container_file_citation"]), container_id: identifier, file_id: identifier, filename: text, start_index: integer, end_index: integer }),
  createObject({ type: choose(["file_path"]), file_id: identifier, index: integer }),
]);
const tokenProbability = createObject({ token: text, bytes: d.array(d.number().int().min(0).max(255)), logprob: number });
const logprob = createObject({
  token: text, bytes: d.array(d.number().int().min(0).max(255)), logprob: number, top_logprobs: d.array(tokenProbability),
});
const agent = allowAbsent(createObject({ agent_name: identifier }));
const assistantContent = d.mixed().oneOf([
  createObject({ type: choose(["output_text"]), text, annotations: d.array(annotation), logprobs: allowAbsent(d.array(logprob)) }),
  createObject({ type: choose(["refusal"]), refusal: text }),
]);
const phase = allowAbsent(allowNull(choose(["commentary", "final_answer"])));
const message = d.mixed().oneOf([
  createObject({
    type: allowAbsent(choose(["message"])), role: choose(["user", "developer"]),
    content: d.mixed().oneOf([text, d.array(inputContent)]), status: allowAbsent(status),
  }),
  createObject({
    type: allowAbsent(choose(["message"])), role: choose(["assistant"]),
    content: d.mixed().oneOf([text, d.array(inputContent)]), phase,
  }),
  createObject({ type: choose(["message"]), id: identifier, role: choose(["assistant"]), status, agent, content: d.array(assistantContent), phase }),
]);
const caller = allowAbsent(allowNull(createObject({ type: choose(["direct"]) })));
const functionTool = createObject({
  type: choose(["function"]), name: toolName,
  description: allowAbsent(nullableText), parameters: allowAbsent(allowNull(userSchema)), output_schema: allowAbsent(allowNull(userSchema)),
  strict: allowAbsent(allowNull(d.boolean())), allowed_callers: allowAbsent(allowNull(d.array(choose(["direct"])).min(1))),
  async: allowAbsent(d.boolean()), defer_loading: allowAbsent(d.boolean().test((value) => value === false ? "" : "Expected false")),
});
const customTool = createObject({
  type: choose(["custom"]), name: toolName, description: allowAbsent(text),
  format: allowAbsent(d.mixed().oneOf([
    createObject({ type: choose(["text"]) }),
    createObject({ type: choose(["grammar"]), syntax: choose(["lark", "regex"]), definition: text }),
  ])),
  allowed_callers: allowAbsent(allowNull(d.array(choose(["direct"])).min(1))),
  async: allowAbsent(d.boolean()), defer_loading: allowAbsent(d.boolean().test((value) => value === false ? "" : "Expected false")),
});
const clientTool = d.mixed().oneOf([functionTool, customTool]);
const namespace = createObject({ type: choose(["namespace"]), name: toolName, description: text, tools: d.array(clientTool).min(1) });
const webSearch = createObject({
  type: choose(["web_search", "web_search_2025_08_26"]),
  external_web_access: allowAbsent(d.boolean()),
  filters: allowAbsent(allowNull(createObject({ allowed_domains: allowAbsent(allowNull(d.array(d.string()))) }))),
  search_context_size: allowAbsent(choose(["low", "medium", "high"])),
  user_location: allowAbsent(allowNull(createObject({
    type: allowAbsent(choose(["approximate"])), city: allowAbsent(nullableText), country: allowAbsent(nullableText),
    region: allowAbsent(nullableText), timezone: allowAbsent(nullableText),
  }))),
});
const toolReference = d.mixed().oneOf([
  createObject({ type: choose(["function", "custom"]), name: d.string() }),
  createObject({ type: choose(["web_search"]) }),
]);
const toolChoice = d.mixed().oneOf([
  choose(["none", "auto", "required"]),
  createObject({ type: choose(["function", "custom"]), name: d.string() }),
  createObject({ type: choose(["allowed_tools"]), mode: choose(["auto", "required"]), tools: d.array(toolReference).min(1) }),
]);
const functionCall = createObject({
  type: choose(["function_call"]), agent, arguments: text, call_id: identifier, name: d.string(),
  id: allowAbsent(identifier), namespace: allowAbsent(d.string()), status: allowAbsent(status), async: allowAbsent(d.boolean()), caller,
});
const functionOutput = createObject({
  type: choose(["function_call_output"]), call_id: identifier, output: outputContent,
  id: allowAbsent(nullableId), name: allowAbsent(nullableText), namespace: allowAbsent(nullableText), status: optionalStatus, caller,
});
const customCall = createObject({
  type: choose(["custom_tool_call"]), call_id: identifier, input: text, name: d.string(),
  id: allowAbsent(identifier), namespace: allowAbsent(d.string()), async: allowAbsent(d.boolean()), caller,
});
const customOutput = createObject({ type: choose(["custom_tool_call_output"]), call_id: identifier, output: outputContent, id: allowAbsent(identifier), caller });
const reasoningItem = createObject({
  type: choose(["reasoning"]), agent, id: identifier,
  summary: d.array(createObject({ type: choose(["summary_text"]), text })),
  encrypted_content: allowAbsent(nullableText),
  content: allowAbsent(d.array(createObject({ type: choose(["reasoning_text"]), text }))), status: allowAbsent(status),
});
const webAction = d.mixed().oneOf([
  createObject({
    type: choose(["search"]), query: allowAbsent(text), queries: allowAbsent(d.array(text)),
    sources: allowAbsent(d.array(createObject({ type: choose(["url"]), url: text }))),
  }),
  createObject({ type: choose(["open_page"]), url: allowAbsent(nullableText) }),
  createObject({ type: choose(["find_in_page"]), pattern: text, url: allowAbsent(nullableText) }),
]);
const webCall = createObject({
  type: choose(["web_search_call"]), agent, id: identifier,
  status: choose(["in_progress", "searching", "completed", "failed", "incomplete"]), action: allowAbsent(webAction),
});
const additionalTools = createObject({ type: choose(["additional_tools"]), role: choose(["developer"]), tools: d.array(d.mixed().oneOf([clientTool, namespace])), id: allowAbsent(nullableId) });
const collaborationAction = choose(["spawn_agent", "send_message", "followup_task", "wait_agent", "interrupt_agent", "list_agents"]);
const hostedItems = [
  createObject({ type: choose(["multi_agent_call"]), agent, id: identifier, call_id: identifier, action: collaborationAction, arguments: text }),
  createObject({ type: choose(["multi_agent_call_output"]), agent, id: identifier, call_id: identifier, action: collaborationAction, output: d.array(assistantContent) }),
  createObject({ type: choose(["agent_message"]), agent, id: identifier, author: identifier, recipient: identifier,
    content: d.array(createObject({ type: choose(["encrypted_content"]), encrypted_content: text })) }),
  createObject({ type: choose(["compaction"]), agent, id: identifier, encrypted_content: text }),
  createObject({ type: choose(["reasoning_deadline"]), id: identifier, deadline: identifier, reason: choose(["activated", "updated", "turn_start"]) }),
  createObject({ type: choose(["current_time_reminder"]), id: identifier, current_time: identifier }),
  createObject({ type: choose(["clock_call"]), id: identifier, call_id: identifier }),
  createObject({ type: choose(["clock_call_output"]), id: identifier, call_id: identifier, output: text }),
];
const item = d.mixed().oneOf([...hostedItems, message, functionCall, functionOutput, customCall, customOutput, reasoningItem, webCall, additionalTools]);
const format = d.mixed().oneOf([
  createObject({ type: choose(["text", "json_object"]) }),
  createObject({ type: choose(["json_schema"]), name: d.string(), schema: userSchema, description: allowAbsent(text), strict: allowAbsent(allowNull(d.boolean())) }),
]);
const generation = createObject({
  model: d.string().max(256), input: d.array(item).min(1), stream: d.boolean().test((value) => value === true ? "" : "Expected true"), store: d.boolean().test((value) => value === false ? "" : "Expected false"),
  instructions: allowAbsent(text), tools: allowAbsent(d.array(d.mixed().oneOf([namespace, webSearch, createObject({ type: choose(["clock"]) })]))),
  tool_choice: allowAbsent(toolChoice), parallel_tool_calls: allowAbsent(d.boolean()),
  multi_agent: allowAbsent(createObject({
    enabled: d.boolean(), max_concurrent_subagents: allowAbsent(d.number().int().min(1).max(Number.MAX_SAFE_INTEGER)),
  })),
  reasoning: allowAbsent(allowNull(createObject({
    experimental: allowAbsent(createObject({ persistent: createObject({ deadline: choose(["24h"]) }) })),
    effort: allowAbsent(allowNull(choose(["none", "minimal", "low", "medium", "high", "xhigh", "max"]))),
    summary: allowAbsent(allowNull(choose(["auto", "concise", "detailed"]))),
    context: allowAbsent(allowNull(choose(["auto", "current_turn", "all_turns"]))), mode: allowAbsent(choose(["standard", "pro"])),
  }))),
  text: allowAbsent(createObject({ verbosity: allowAbsent(allowNull(choose(["low", "medium", "high"]))), format: allowAbsent(format) })),
  include: allowAbsent(d.array(choose(["reasoning.encrypted_content", "message.input_image.image_url", "web_search_call.action.sources"]))),
  stream_options: allowAbsent(allowNull(createObject({ include_obfuscation: allowAbsent(d.boolean()) }))),
  prompt_cache_key: allowAbsent(d.string()),
}).test((value) => {
  if (value.reasoning?.experimental?.persistent &&
    (value.reasoning.effort !== undefined || !value.tools?.some((tool: { type: string }) => tool.type === "clock"))) {
    return "Persistent reasoning requires clock and no effort";
  }
  return "";
});

export function checkChatGptRequest(value: unknown): boolean {
  return generation.validate(value) === "";
}

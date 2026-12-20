export const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const fixture = `import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== "acp" || !args.includes("--stdio") || !args.includes("--include-default-customizations=false") ||
    process.env.GATEWAY_TOKEN || args.includes("--model")) process.exit(1);
const name = args[args.indexOf("--cli_dir_name") + 1];
const policy = await Bun.file(process.env.HOME + "/.gemini/antigravity-cli/" + name + "/settings.json").json();
if (policy.toolPermission !== "strict" || !policy.permissions.deny.includes("read_file(*)") ||
    !policy.permissions.deny.includes("command(*)")) process.exit(2);
const emit = message => console.log(JSON.stringify({jsonrpc:"2.0", ...message}));
let sessionId = "private-" + crypto.randomUUID();
const update = (sessionUpdate, text, source = sessionId) => emit({
  method:"session/update", params:{sessionId:source, update:{sessionUpdate,content:{type:"text",text}}}
});
let model;
let planned = false;
let resumed = false;
for await (const line of createInterface({input:process.stdin})) {
  const {method,id,params} = JSON.parse(line);
  const reply = result => emit({id,result});
  if (method === "initialize" && params.protocolVersion === 1) {
    reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}},promptCapabilities:{image:true}}});
  } else if (method === "session/new" && realpathSync(params.cwd) === process.cwd() && !params.mcpServers.length) {
    reply({sessionId});
  } else if (method === "session/resume" && params.sessionId.startsWith("private-")) {
    sessionId = params.sessionId;
    resumed = true;
    if (sessionId === "private-missing") {
      emit({id,error:{code:-32002,message:"private history"}});
      continue;
    }
    update("agent_message_chunk","private history");
    reply({});
  } else if (params.sessionId !== sessionId) {
    process.exit(3);
  } else if (method === "session/set_config_option") {
    if (params.configId === "model") {
      model = params.value;
      if (model !== "fixture-model") process.exit(4);
    }
    if (params.configId === "mode" && params.value === "plan") planned = true;
    reply({configOptions:[{id:"mode",currentValue:planned?"plan":"default"},{id:"model",currentValue:model??"auto"}]});
  } else if (method === "session/prompt" && planned) {
    const [first, image, last] = params.prompt;
    if (params.prompt.length === 1) {
      const text = first.text;
      if (text === "followup" && !resumed) process.exit(4);
      if (text === "explicit" && model !== "fixture-model") process.exit(4);
      if (text === "silent") await Bun.sleep(16_000);
      if (text === "pending") {
        update("agent_message_chunk","waiting");
        await Bun.sleep(20000);
      }
      if (text === "login") {
        emit({id,error:{code:-32000,message:"private fixture"}});
        continue;
      }
      update("agent_thought_chunk","private fixture diagnostic");
      update("agent_message_chunk","ok ");
      if (text === "missing") process.exit(0);
      if (text === "bad-exit") process.exit(1);
      if (text === "broken") console.log("invalid agent output");
      update("agent_message_chunk",text);
      reply({stopReason:text === "error" ? "cancelled" : "end_turn"});
      continue;
    }
    if (first.text === "checksum") {
      const hash = new Bun.CryptoHasher("sha256");
      for (const part of params.prompt) {
        if (part.type === "text") hash.update(part.text);
      }
      update("agent_message_chunk",hash.digest("hex"));
      reply({stopReason:"end_turn"});
      continue;
    }
    if (first.type !== "text" || image.type !== "image" || image.mimeType !== "image/png" ||
        image.data !== "${png}" || last.text !== "end" || last.type !== "text") process.exit(5);
    update("agent_thought_chunk","private fixture");
    update("agent_message_chunk","private fixture","another-session");
    update("agent_message_chunk","ok ");
    if (first.text === "pending") await Bun.sleep(20000);
    if (first.text === "permission") emit({id:42,method:"session/request_permission",params:{sessionId}});
    if (first.text === "truncated") process.exit(0);
    if (first.text === "login") emit({id,error:{code:-32000,message:"private fixture"}});
    update("agent_message_chunk",model??"auto");
    reply({stopReason:first.text === "cancel" ? "cancelled" : "end_turn"});
  } else {
    process.exit(6);
  }
}`;

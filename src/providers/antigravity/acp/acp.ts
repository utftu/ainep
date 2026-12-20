import type { Writable } from "node:stream";

import { AgentLoginRequired } from "../antigravity.ts";
import { buildPrompt, type MessageInput } from "../input.ts";
import { type Continuation, MissingSession } from "./sessions.ts";

type Options = {
  continuation?: Continuation;
  input: string | MessageInput;
  model: string;
  cwd: string;
  stdin: Writable;
  lines: AsyncIterable<string>;
};

type ConfigOption = { id: string; currentValue: string };

function checkSelection(options: ConfigOption[], model: string): void {
  const value = (id: string) => options.find((option) => option.id === id)?.currentValue;
  const family = value("model");
  const level = value("thought_level");
  if (value("mode") !== "plan") {
    throw new Error("Agent mode unavailable");
  }
  if (model !== "antigravity" && model !== family && !(family && level && model === family + "-" + level)) {
    throw new Error("Agent model unavailable");
  }
}

export async function* runAcp({ input, model, cwd, stdin, lines, continuation }: Options): AsyncGenerator<string> {
  const prompt = typeof input === "string" ? [{ type: "text", text: input }] : buildPrompt(input);
  let pending = "";
  let sessionId = "";
  let bytes = 0;
  const send = ({ id, method, params }: { id: string; method: string; params: object }) => {
    pending = id;
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  };
  const setMode = () => send({
    id: "mode", method: "session/set_config_option", params: { sessionId, configId: "mode", value: "plan" },
  });
  send({ id: "init", method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message?.jsonrpc !== "2.0") {
      throw new Error("Invalid ACP envelope");
    }
    if (message.method !== undefined) {
      // No client tools, filesystem, terminal or permission grants.
      if (message.id !== undefined) {
        throw new Error("Unsupported agent request");
      }
      const { sessionId: source, update } = message.params ?? {};
      if (pending !== "prompt" || message.method !== "session/update" || source !== sessionId ||
        update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") {
        continue;
      }
      const { text } = update.content;
      if (typeof text !== "string") {
        throw new Error("Invalid agent text");
      }
      bytes += Buffer.byteLength(text);
      if (bytes > 4 * 1024 * 1024) {
        throw new Error("Agent output exceeded limit");
      }
      if (text) {
        yield text;
      }
      continue;
    }
    const { error, result } = message;
    if (message.id !== pending) {
      throw new Error("Unexpected ACP response");
    }
    if (error?.code === -32000) {
      throw new AgentLoginRequired();
    }
    if (pending === "resume" && error?.code === -32002) {
      throw new MissingSession();
    }
    if (error || !result) {
      throw new Error("Agent request failed");
    }
    switch (pending) {
      case "init":
        if (result.protocolVersion !== 1 || (prompt.some((part) => part.type === "image") &&
          result.agentCapabilities?.promptCapabilities?.image !== true)) {
          throw new Error("Unsupported ACP capabilities");
        }
        if (continuation?.sessionId) {
          if (!result.agentCapabilities?.sessionCapabilities?.resume) throw new Error("ACP resume unavailable");
          sessionId = continuation.sessionId;
          send({ id: "resume", method: "session/resume", params: { sessionId, cwd, mcpServers: [] } });
        } else {
          send({ id: "new", method: "session/new", params: { cwd, mcpServers: [] } });
        }
        break;
      case "resume":
      case "new":
        if (pending === "new") sessionId = result.sessionId;
        if (typeof sessionId !== "string" || !sessionId || (result.sessionId !== undefined && result.sessionId !== sessionId)) {
          throw new Error("Invalid agent session");
        }
        if (model === "antigravity") {
          setMode();
          break;
        }
        send({ id: "model", method: "session/set_config_option", params: { sessionId, configId: "model", value: model } });
        break;
      case "model":
        setMode();
        break;
      case "mode":
        checkSelection(result.configOptions, model);
        continuation?.begin(sessionId);
        send({ id: "prompt", method: "session/prompt", params: { sessionId, prompt } });
        break;
      case "prompt":
        if (result.stopReason !== "end_turn" || !bytes) {
          throw new Error("Incomplete agent response");
        }
        return;
    }
  }
  throw new Error("Agent disconnected");
}

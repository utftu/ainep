import { expect, test } from "bun:test";
import { Writable } from "node:stream";

import { buildPrompt, checkInput, type MessageInput } from "../input.ts";
import { runAcp } from "./acp.ts";
import { png } from "./fixture.ts";

const input: MessageInput = [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64," + png }] }];

test("multiple inline images become separate ACP blocks with matching MIME types", () => {
  const fixtures = [
    { mimeType: "image/png", data: png },
    { mimeType: "image/jpeg", data: "/9j/4AAQ" },
    { mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" },
    { mimeType: "image/webp", data: Buffer.from("RIFF1234WEBP").toString("base64") },
  ];
  const content = fixtures.map(({ mimeType, data }) => ({ type: "input_image", image_url: "data:" + mimeType + ";base64," + data }));
  const messages = [{ role: "user", content }];
  if (!checkInput(messages) || typeof messages === "string") {
    throw new Error("Expected supported image formats");
  }
  expect(buildPrompt(messages)).toEqual(fixtures.map((item) => ({ type: "image", ...item })));
});

test("incompatible agent, unexpected model, effort or mode never receive the prompt", async () => {
  for (const mismatch of ["image", "model", "thought_level", "mode"]) {
    const methods: string[] = [];
    const stdin = new Writable({
      write(chunk, _, done) {
        methods.push(JSON.parse(chunk.toString()).method);
        done();
      },
    });
    async function* lines() {
      const configOptions = Object.entries({ model: "fixture", thought_level: "high", mode: "plan" })
        .map(([id, value]) => ({ id, currentValue: id === mismatch ? "wrong" : value }));
      const init = { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: mismatch !== "image" } } };
      for (const [id, result] of Object.entries({ init, new: { sessionId: "test" }, model: {}, mode: { configOptions } })) {
        yield JSON.stringify({ jsonrpc: "2.0", id, result });
      }
    }
    const chunks = runAcp({ input, model: "fixture-high", cwd: "/tmp", lines: lines(), stdin });
    await expect(chunks.next()).rejects.toThrow();
    expect(methods).not.toContain("session/prompt");
    expect(methods.length).toBe(mismatch === "image" ? 1 : 4);
  }
});

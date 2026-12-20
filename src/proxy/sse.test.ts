import { expect, test } from "bun:test";

import { SseObserver } from "./sse.ts";

function observe(input: string, claude = false) {
  const observer = new SseObserver(claude);
  for (const byte of new TextEncoder().encode(input)) {
    observer.push(Uint8Array.of(byte));
  }
  return observer.outcome;
}

test("SSE recognizes terminal events split across bytes and line endings", () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    expect(observe(["\uFEFF: 🐈", "event: response.completed", "data: {}", "", ""].join(eol))).toBe("completed");
    expect(observe(['data: {"type":', 'data: "response.incomplete"}', "", ""].join(eol))).toBe("incomplete");
    expect(observe(['data: {"type":"response.failed"}', "", ""].join(eol))).toBe("failed");
    expect(observe(["event: message_stop", "data: {}", "", ""].join(eol), true)).toBe("completed");
    expect(observe(['data: {"type":"error"}', "", ""].join(eol), true)).toBe("failed");
  }
});

test("SSE requires a complete terminal frame for the correct protocol", () => {
  for (const input of [
    "event: response.completed\n\n", "event: response.completed\ndata: {}\n",
    "data: [DONE]\n\n", "data: {invalid}\n\n", "event: message_stop\ndata: {}\n\n",
    'data: {"delta":{"type":"response.completed"}}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.failed"}\n\n',
    ': event: response.completed\n\ndata: {"text":"event: response.completed"}\n\n',
  ]) {
    expect(observe(input)).toBe("unconfirmed");
  }
  expect(observe('data: {"type":"response.completed"}\n\n', true)).toBe("unconfirmed");
});

test("SSE skips oversized data, stays synchronized and keeps the first terminal outcome", () => {
  const sse = new SseObserver(false);
  const large = "x".repeat(200000);
  sse.push(new TextEncoder().encode('data: {"type":"response.completed","text":"' + large + '"}\n\n'));
  expect(sse.outcome).toBe("unconfirmed");
  sse.push(new TextEncoder().encode("event: response.failed\ndata: " + large + "\n\nevent: response.completed\ndata: {}\n\n"));
  expect(sse.outcome).toBe("failed");
});

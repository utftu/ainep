export type StreamOutcome = "completed" | "failed" | "incomplete" | "unconfirmed";

const maxFieldSize = 64 * 1024;

function terminal(type: unknown, claude: boolean): StreamOutcome {
  if (type === "error") {
    return "failed";
  }
  if (claude) {
    return type === "message_stop" ? "completed" : "unconfirmed";
  }
  switch (type) {
    case "response.completed": return "completed";
    case "response.failed": return "failed";
    case "response.incomplete": return "incomplete";
    default: return "unconfirmed";
  }
}

// Observe complete SSE frames without holding up delivery or retaining the whole response.
export class SseObserver {
  outcome: StreamOutcome = "unconfirmed";
  private decoder = new TextDecoder();
  private line = "";
  private skipLf = false;
  private event = "";
  private data = "";
  private hasData = false;
  private oversized = false;

  constructor(private claude: boolean) {}

  push(chunk: Uint8Array): void {
    if (this.outcome !== "unconfirmed") {
      return;
    }
    const text = this.decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (this.skipLf) {
        this.skipLf = false;
        if (char === "\n") {
          start = i + 1;
          continue;
        }
      }
      if (char === "\n" || char === "\r") {
        this.append(text, start, i);
        this.consumeLine();
        if (this.outcome !== "unconfirmed") {
          return;
        }
        this.line = "";
        this.skipLf = char === "\r";
        start = i + 1;
      }
    }
    this.append(text, start, text.length);
  }

  private append(text: string, start: number, end: number): void {
    const room = maxFieldSize + 1 - this.line.length;
    this.line += text.slice(start, Math.min(end, start + room));
  }

  private consumeLine(): void {
    if (this.line === "") {
      if (this.hasData) {
        this.outcome = terminal(this.event, this.claude);
        if (!this.oversized && (!this.event || this.event === "message") && this.data.startsWith("{")) {
          try {
            this.outcome = terminal(JSON.parse(this.data)?.type, this.claude);
          } catch {
            // Malformed data cannot confirm completion and must never disrupt the stream.
          }
        }
      }
      this.event = "";
      this.data = "";
      this.hasData = false;
      this.oversized = false;
      return;
    }
    if (this.line.startsWith("event:")) {
      this.event = this.line.length > 128 ? "unknown" : this.line.slice(6).trim();
    } else if (this.line.startsWith("data:")) {
      this.hasData = true;
      if (this.oversized || this.data.length + this.line.length > maxFieldSize) {
        this.oversized = true;
        this.data = "";
      } else {
        const value = this.line.slice(5).trimStart();
        this.data += this.data ? "\n" + value : value;
      }
    }
  }
}

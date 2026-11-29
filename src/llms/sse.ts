export interface SSEEvent {
  event: string;
  data: string;
}

/** Minimal Server-Sent Events parser over a byte stream (spec-compliant line handling). */
export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<SSEEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];

  const dispatch = (): SSEEvent | null => {
    if (data.length === 0) {
      event = "";
      return null;
    }
    const out = { event: event || "message", data: data.join("\n") };
    event = "";
    data = [];
    return out;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.search(/\r\n|\r|\n/)) !== -1) {
        const line = buffer.slice(0, newline);
        const sepLength = buffer.startsWith("\r\n", newline) ? 2 : 1;
        buffer = buffer.slice(newline + sepLength);
        if (line === "") {
          const evt = dispatch();
          if (evt) yield evt;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      if (done) {
        if (buffer) {
          // Unterminated final line.
          if (buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /, ""));
          buffer = "";
        }
        const evt = dispatch();
        if (evt) yield evt;
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

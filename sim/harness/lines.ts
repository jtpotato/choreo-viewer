type LineHandler = (line: string) => void | boolean | Promise<void | boolean>;

interface LineState {
  buffer: string;
}

async function processBuffer(state: LineState, onLine: LineHandler): Promise<boolean> {
  let newline = state.buffer.indexOf("\n");
  while (newline !== -1) {
    const line = state.buffer.slice(0, newline).trim();
    state.buffer = state.buffer.slice(newline + 1);
    newline = state.buffer.indexOf("\n");
    if (line) {
      const result = await onLine(line);
      if (result === false) return false;
    }
  }
  return true;
}

export async function readLines(stream: ReadableStream<Uint8Array>, onLine: LineHandler): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const state: LineState = { buffer: "" };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      state.buffer += decoder.decode(value, { stream: true });
      const keepGoing = await processBuffer(state, onLine);
      if (!keepGoing) {
        await reader.cancel().catch(() => undefined);
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

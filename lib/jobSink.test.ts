import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createJobSink } from "./jobSink.ts";

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

describe("job sink", () => {
  it("forwards frames to the client and closes", async () => {
    const sink = createJobSink();
    sink.send("data: a\n\n");
    sink.send("data: b\n\n");
    sink.close();
    sink.send("data: late\n\n");
    assert.equal(await readAll(sink.stream), "data: a\n\ndata: b\n\n");
  });

  it("drops frames silently after the client cancels", async () => {
    const sink = createJobSink();
    sink.send("data: a\n\n");
    const reader = sink.stream.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), "data: a\n\n");
    await reader.cancel();
    assert.equal(sink.isDetached(), true);
    assert.doesNotThrow(() => {
      sink.send("data: b\n\n");
      sink.close();
      sink.close();
    });
  });

  it("never throws when the stream errors underneath", () => {
    const sink = createJobSink();
    sink.close();
    assert.doesNotThrow(() => sink.send("data: x\n\n"));
  });
});

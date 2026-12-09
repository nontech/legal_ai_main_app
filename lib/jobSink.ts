/**
 * Bridge between a background job and the SSE response for the client that
 * started it. The job calls send()/close() whether or not anyone is listening:
 * frames go to the client while it is connected, are buffered until the
 * response stream attaches, and are silently dropped after the client
 * disconnects or cancels the stream. Nothing here ever throws into the job.
 */
export type JobSink = {
  send(frame: string): void;
  close(): void;
};

export type AttachableJobSink = JobSink & {
  /** The response body. Its start() attaches and flushes; cancel() only detaches. */
  readonly stream: ReadableStream<Uint8Array>;
  /** True after the client went away (cancel or a failed enqueue). */
  isDetached(): boolean;
};

export function createJobSink(): AttachableJobSink {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let detached = false;
  let closed = false;
  const buffered: string[] = [];

  const detach = () => {
    detached = true;
    controller = null;
    buffered.length = 0;
  };

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      if (detached) return;
      controller = c;
      try {
        for (const frame of buffered) c.enqueue(encoder.encode(frame));
        buffered.length = 0;
        if (closed) c.close();
      } catch {
        detach();
      }
    },
    cancel() {
      // The client went away. The job keeps running; only stop forwarding.
      detach();
    },
  });

  return {
    stream,
    isDetached: () => detached,
    send(frame) {
      if (closed || detached) return;
      if (!controller) {
        buffered.push(frame);
        return;
      }
      try {
        controller.enqueue(encoder.encode(frame));
      } catch {
        detach();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (detached || !controller) return;
      try {
        controller.close();
      } catch {
        detach();
      }
    },
  };
}

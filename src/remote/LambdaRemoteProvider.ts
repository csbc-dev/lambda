import { LambdaPackageError, toLambdaError } from "../raiseError.js";
import type {
  ILambdaProvider,
  LambdaError,
  LambdaInvokeOptions,
  LambdaInvokeResponse,
  LambdaRemoteInvokeRequest,
  LambdaRemoteInvokeResponse,
  LambdaRemoteProviderOptions,
  LambdaRemoteStreamEvent,
  LambdaStreamObserver,
} from "../types.js";

export class LambdaRemoteProvider implements ILambdaProvider {
  // The server owns the pin policy, so it can complete a request without a name.
  readonly resolvesFunctionName = true;

  #url: string;
  #fetch: typeof fetch;
  #headers: HeadersInit;

  constructor(options: LambdaRemoteProviderOptions) {
    if (!options.url) {
      throw toLambdaError(new Error("Remote Lambda core URL is required"), "LAMBDA_CONFIG_ERROR");
    }

    this.#url = options.url;
    this.#fetch = options.fetch ?? globalThis.fetch?.bind(globalThis);
    this.#headers = options.headers ?? {};

    if (!this.#fetch) {
      throw toLambdaError(new Error("fetch is not available for LambdaRemoteProvider"), "LAMBDA_CONFIG_ERROR");
    }
  }

  async invoke(options: LambdaInvokeOptions): Promise<LambdaInvokeResponse> {
    const response = await this.#post(options);
    return this.#parseJsonResponse(response);
  }

  async invokeStream(options: LambdaInvokeOptions, observer: LambdaStreamObserver): Promise<LambdaInvokeResponse> {
    const startedAt = now();
    const response = await this.#post({ ...options, mode: "stream" });
    const contentType = response.headers.get("content-type") ?? "";

    if (response.body && isNdjson(contentType)) {
      return this.#readStreamResponse(response.body, observer, startedAt, options.signal);
    }

    // Backward-compatible fallback: a server that returns one buffered JSON
    // response rather than the NDJSON stream. Replay the returned chunks after
    // completion so the observer still sees them. `firstByteLatency` here is the
    // server-measured value, not browser-perceived.
    const buffered = await this.#parseJsonResponse(response);
    replayBufferedChunks(buffered, observer);
    return buffered;
  }

  async #post(options: LambdaInvokeOptions): Promise<Response> {
    const { signal, ...serializableOptions } = options;
    const body = {
      command: "invoke",
      options: serializableOptions,
    } satisfies LambdaRemoteInvokeRequest;

    // Normalize user headers through `Headers` so all three HeadersInit forms
    // (plain object, [k,v][] array, Headers instance) merge correctly — object
    // spread would silently drop the array/Headers forms, losing Authorization
    // etc. The request body is always JSON (and the response is JSON/NDJSON by
    // contract), so we pin content-type AFTER merging user headers: the fixed
    // value wins and a stray user content-type cannot break the wire format.
    const headers = new Headers(this.#headers);
    headers.set("content-type", "application/json");

    const response = await this.#fetch(this.#url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      // The handler answers a failed request with `{ ok: false, error }`, and its code is
      // the authoritative classification in both modes (SPEC 13.1). Only a failure that
      // something else produced (a proxy, a wrong URL) is named by its HTTP status.
      const wireError = await readWireError(response);
      if (wireError) {
        throw wireError;
      }

      const statusText = response.statusText ? ` ${response.statusText}` : "";
      throw toLambdaError(new Error(`Remote Lambda invoke failed with HTTP ${response.status}${statusText}`), "LAMBDA_PROVIDER_ERROR");
    }

    return response;
  }

  async #parseJsonResponse(response: Response): Promise<LambdaInvokeResponse> {
    let payload: LambdaRemoteInvokeResponse;

    try {
      payload = await response.json() as LambdaRemoteInvokeResponse;
    } catch (error) {
      throw toLambdaError(new Error(`Remote Lambda invoke returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`), "LAMBDA_PROVIDER_ERROR");
    }

    if (isRecord(payload) && payload.ok === true && isRecord(payload.response)) {
      return payload.response;
    }

    throw toWireError(payload)
      ?? toLambdaError(new Error("Remote Lambda invoke returned an unexpected response"), "LAMBDA_PROVIDER_ERROR");
  }

  async #readStreamResponse(body: ReadableStream<Uint8Array>, observer: LambdaStreamObserver, startedAt: number, signal?: AbortSignal): Promise<LambdaInvokeResponse> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let text = "";
    let firstByteLatency: number | null = null;
    let buffer = "";
    let result: LambdaInvokeResponse | undefined;
    let failure: LambdaError | undefined;

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }

      let event: LambdaRemoteStreamEvent;
      try {
        event = JSON.parse(trimmed) as LambdaRemoteStreamEvent;
      } catch (error) {
        throw toLambdaError(new Error(`Remote Lambda stream returned invalid NDJSON: ${error instanceof Error ? error.message : String(error)}`), "LAMBDA_PROVIDER_ERROR");
      }

      if (!isRecord(event)) {
        throw toLambdaError(new Error("Remote Lambda stream returned invalid NDJSON: not an event"), "LAMBDA_PROVIDER_ERROR");
      }

      if (event.type === "chunk") {
        // `firstByteLatency` is what this side waited for, network included (SPEC 7.2).
        // The event carries the server's own measurement, which is not that.
        const isFirst = chunks.length === 0;
        firstByteLatency ??= now() - startedAt;
        chunks.push(event.chunk);
        text += event.textDelta ?? event.chunk;
        observer.onChunk({ chunk: event.chunk, textDelta: event.textDelta, firstByteLatency: isFirst ? firstByteLatency : undefined });
      } else if (event.type === "result") {
        result = event.response;
      } else if (event.type === "error") {
        failure = event.error;
      }
      // Any other type is ignored, so that a newer server can add event types.
    };

    // The first terminal event ends the invocation. Waiting for the connection to close
    // would leave the caller pending behind a proxy that keeps it open, and would let a
    // later event replace an outcome that was already complete.
    const isTerminated = (): boolean => result !== undefined || failure !== undefined;

    try {
      while (!isTerminated()) {
        // Stop reading and projecting as soon as the invocation is aborted.
        // fetch's own abort also rejects reader.read(), but checking the signal
        // explicitly guarantees we never emit a chunk after abort and frees the
        // reader promptly — symmetric with the AWS SDK stream path, which checks
        // `options.signal?.aborted` per event. The Core's #isCurrentInvocation
        // guard is a second line of defense, not the only one.
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw toLambdaError(new Error("Remote Lambda stream aborted"), "LAMBDA_ABORTED");
        }

        const { value, done } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });

        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0 && !isTerminated()) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw toLambdaError(new Error("Remote Lambda stream aborted"), "LAMBDA_ABORTED");
          }
          handleLine(buffer.slice(0, newlineIndex));
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
        }
      }

      if (isTerminated()) {
        void reader.cancel().catch(() => {});
      } else {
        buffer += decoder.decode();
        handleLine(buffer);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }

    if (failure) {
      throw toLambdaError(failure, "LAMBDA_PROVIDER_ERROR");
    }

    if (!result) {
      throw toLambdaError(new Error("Remote Lambda stream ended without a result"), "LAMBDA_PROVIDER_ERROR");
    }

    // A server that streamed NDJSON but delivered chunks only in the terminal
    // result (for example, a non-streaming provider behind the streaming
    // handler) still needs its chunks projected to the observer.
    if (chunks.length === 0) {
      replayBufferedChunks(result, observer);
      return result;
    }

    // The terminal event does not repeat what was streamed, so put it back together for
    // callers that read the resolved response.
    return { ...result, chunks, text, firstByteLatency };
  }
}

async function readWireError(response: Response): Promise<LambdaError | null> {
  try {
    return toWireError(await response.json());
  } catch {
    return null;
  }
}

function toWireError(payload: unknown): LambdaError | null {
  if (!isRecord(payload) || payload.ok !== false || !isRecord(payload.error) || typeof payload.error.message !== "string") {
    return null;
  }

  return toLambdaError(payload.error, "LAMBDA_PROVIDER_ERROR");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function isNdjson(contentType: string): boolean {
  return contentType.includes("ndjson") || contentType.includes("jsonl");
}

function replayBufferedChunks(response: LambdaInvokeResponse, observer: LambdaStreamObserver): void {
  (response.chunks ?? []).forEach((chunk, index) => {
    observer.onChunk({
      chunk,
      textDelta: chunk,
      firstByteLatency: index === 0 ? response.firstByteLatency : undefined,
    });
  });
}

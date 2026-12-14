import { InvokeCommand, InvokeWithResponseStreamCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { LambdaPackageError, toLambdaError } from "../raiseError.js";
import { clonePinPolicy, resolveFunctionName, resolveLogType, resolveQualifier } from "../pinPolicy.js";
import type {
  AwsLambdaProviderOptions,
  ILambdaProvider,
  LambdaInvokeOptions,
  LambdaInvokeResponse,
  LambdaInvoker,
  LambdaPinPolicy,
  LambdaSdkClientLike,
  LambdaStreamInvoker,
  LambdaStreamObserver,
} from "../types.js";

export class AwsLambdaProvider implements ILambdaProvider {
  // The provider applies its own policy, so a Core without one may leave the name to it.
  readonly resolvesFunctionName = true;

  #invoker: LambdaInvoker;
  #streamInvoker: LambdaStreamInvoker | null;
  // `null` when the provider owns no policy: the values of the Core in front pass as
  // they are.
  #policy: LambdaPinPolicy | null;
  #client: LambdaSdkClientLike | null;

  constructor(options: AwsLambdaProviderOptions = {}) {
    // Lazily create the SDK client only when an SDK code path is actually hit.
    // An injected sdkClient is used as-is; otherwise the client stays null until
    // #client (the getter below) first needs it. This avoids constructing a
    // LambdaClient — which initializes the AWS credential provider chain — when
    // the provider is fully driven by injected invoker/streamInvoker (e.g. tests
    // or a custom transport), including the common "invoker only" case.
    this.#client = options.sdkClient ?? null;
    this.#invoker = options.invoker ?? ((invokeOptions) => this.#invokeWithSdk(invokeOptions));
    this.#streamInvoker = options.streamInvoker ?? null;
    this.#policy = options.policy ? clonePinPolicy(options.policy) : null;
  }

  #sdkClient(): LambdaSdkClientLike {
    // The SDK would try three times by default. It retries when the connection drops
    // before the response, and by then the function may have run: one invoke() would
    // become up to three executions with nothing on the surface to show it.
    return (this.#client ??= new LambdaClient({ maxAttempts: 1 }));
  }

  async invoke(options: LambdaInvokeOptions): Promise<LambdaInvokeResponse> {
    const normalizedOptions = this.#normalizeOptions(options);

    try {
      return await this.#invoker(normalizedOptions);
    } catch (error) {
      throw toLambdaError(error, "LAMBDA_PROVIDER_ERROR");
    }
  }

  async invokeStream(options: LambdaInvokeOptions, observer: LambdaStreamObserver): Promise<LambdaInvokeResponse> {
    const normalizedOptions = this.#normalizeOptions({
      ...options,
      mode: "stream",
    });

    try {
      return this.#streamInvoker
        ? await this.#streamInvoker(normalizedOptions, observer)
        : await this.#invokeStreamWithSdk(normalizedOptions, observer);
    } catch (error) {
      throw toLambdaError(error, "LAMBDA_PROVIDER_ERROR");
    }
  }

  #normalizeOptions(options: LambdaInvokeOptions): LambdaInvokeOptions {
    const functionName = resolveFunctionName(options.functionName, this.#policy ?? {});
    const qualifier = resolveQualifier(options.qualifier ?? null, this.#policy);
    const logType = resolveLogType(options.logType, this.#policy);

    return {
      ...options,
      functionName,
      qualifier,
      logType,
    };
  }

  async #invokeWithSdk(options: LambdaInvokeOptions): Promise<LambdaInvokeResponse> {
    const response = await this.#sdkClient().send(new InvokeCommand({
      FunctionName: options.functionName,
      Payload: serializePayload(options.payload),
      Qualifier: options.qualifier ?? undefined,
      ClientContext: options.clientContext ?? undefined,
      LogType: options.logType,
    }), {
      abortSignal: options.signal,
    }) as {
      Payload?: Uint8Array;
      StatusCode?: number;
      FunctionError?: string;
      ExecutedVersion?: string;
      LogResult?: string;
      $metadata: { requestId?: string };
    };

    return {
      result: parsePayload(response.Payload),
      statusCode: response.StatusCode ?? null,
      functionError: response.FunctionError ?? null,
      executedVersion: response.ExecutedVersion ?? null,
      requestId: response.$metadata.requestId ?? null,
      logResult: decodeLogResult(response.LogResult ?? null),
    };
  }

  async #invokeStreamWithSdk(options: LambdaInvokeOptions, observer: LambdaStreamObserver): Promise<LambdaInvokeResponse> {
    const startedAt = now();
    const chunks: string[] = [];
    let text = "";
    let firstByteLatency: number | null = null;
    let functionError: string | null = null;
    let functionErrorDetails: string | null = null;
    let logResult: string | null = null;
    let aborted = false;
    let completed = false;

    // One decoder for the whole stream. Lambda cuts the payload at arbitrary bytes, so
    // a multi-byte character can span two chunks; decoding each chunk on its own would
    // turn both halves into U+FFFD and still report success.
    const decoder = new TextDecoder();
    let latencyReported = false;
    const emit = (chunk: string): void => {
      if (!chunk) {
        return;
      }

      chunks.push(chunk);
      text += chunk;
      observer.onChunk({
        chunk,
        textDelta: chunk,
        // Attach firstByteLatency to the FIRST chunk only; subsequent chunks
        // carry `undefined`. This matches the package convention (see
        // LambdaStreamChunk in types.ts and the stream transport tests) and
        // keeps the NDJSON wire from redundantly repeating the value. The Core
        // captures it once regardless, but the per-chunk shape stays consistent
        // across the SDK, remote, and replay paths.
        firstByteLatency: latencyReported ? undefined : firstByteLatency,
      });
      latencyReported = true;
    };

    const response = await this.#sdkClient().send(new InvokeWithResponseStreamCommand({
      FunctionName: options.functionName,
      Payload: serializePayload(options.payload),
      Qualifier: options.qualifier ?? undefined,
      ClientContext: options.clientContext ?? undefined,
      LogType: options.logType,
    }), {
      abortSignal: options.signal,
    }) as {
      StatusCode?: number;
      ExecutedVersion?: string;
      EventStream?: AsyncIterable<{
        PayloadChunk?: { Payload?: Uint8Array };
        InvokeComplete?: { ErrorCode?: string; ErrorDetails?: string; LogResult?: string };
      }>;
      $metadata?: { requestId?: string };
    };

    for await (const event of response.EventStream ?? []) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }

      if (event.PayloadChunk) {
        firstByteLatency ??= now() - startedAt;
        emit(decoder.decode(event.PayloadChunk.Payload ?? new Uint8Array(), { stream: true }));
      }

      if (event.InvokeComplete) {
        completed = true;
        // Bytes the payload left unfinished come out as U+FFFD here: they are lost in
        // the function's own output, not in transit.
        emit(decoder.decode());
        functionError = event.InvokeComplete.ErrorCode ?? null;
        functionErrorDetails = event.InvokeComplete.ErrorDetails ?? null;
        logResult = decodeLogResult(event.InvokeComplete.LogResult ?? null);
        if (!text && functionErrorDetails) {
          text = functionErrorDetails;
        }
      }
    }

    // InvokeComplete is the only mark of a finished stream. Without it the text may stop
    // anywhere, so it must not be reported as the whole answer (SPEC 9.2; the browser
    // side holds the NDJSON stream to the same rule).
    if (!completed && !aborted) {
      throw new LambdaPackageError("Lambda response stream ended before it was complete");
    }

    return {
      result: parseTextPayload(text),
      statusCode: response.StatusCode ?? null,
      functionError,
      functionErrorDetails,
      executedVersion: response.ExecutedVersion ?? null,
      requestId: response.$metadata?.requestId ?? null,
      logResult,
      chunks,
      text,
      firstByteLatency,
    };
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function serializePayload(payload: unknown): Uint8Array | undefined {
  if (payload === undefined) {
    return undefined;
  }

  if (payload === null) {
    return textEncoder.encode("null");
  }

  if (payload instanceof Uint8Array) {
    return payload;
  }

  if (typeof payload === "string") {
    return textEncoder.encode(payload);
  }

  return textEncoder.encode(JSON.stringify(payload));
}

function parsePayload(payload: Uint8Array | undefined): unknown {
  if (!payload || payload.byteLength === 0) {
    return null;
  }

  return parseTextPayload(textDecoder.decode(payload));
}

function parseTextPayload(text: string): unknown {
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function decodeLogResult(logResult: string | null): string | null {
  if (!logResult) {
    return null;
  }

  const nodeBuffer = Reflect.get(globalThis as object, "Buffer") as {
    from(input: string, encoding: string): { toString(encoding: string): string };
  } | undefined;

  if (nodeBuffer) {
    return nodeBuffer.from(logResult, "base64").toString("utf8");
  }

  if (typeof atob !== "undefined") {
    // `atob` yields a Latin-1 "binary string" (one char per byte), which mangles
    // UTF-8 multibyte content (e.g. Japanese) in Tail logs. Re-interpret those
    // bytes as UTF-8 so the non-Node fallback matches the Node Buffer path above.
    const binary = atob(logResult);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return textDecoder.decode(bytes);
  }

  return logResult;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
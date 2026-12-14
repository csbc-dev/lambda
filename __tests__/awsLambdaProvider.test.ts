import { describe, expect, it, vi } from "vitest";

import { AwsLambdaProvider } from "../src/providers/AwsLambdaProvider.js";

describe("AwsLambdaProvider", () => {
  it("pins functionName and qualifier before invoking", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: options.qualifier ?? null,
      requestId: "req-1",
      logResult: null,
    }));

    const provider = new AwsLambdaProvider({
      invoker,
      policy: {
        pinnedFunctionName: "safe-function",
        pinnedQualifier: "live",
      },
    });

    const response = await provider.invoke({
      functionName: "user-supplied",
      qualifier: "dev",
      payload: { hello: "world" },
      mode: "buffered",
    });

    expect(invoker).toHaveBeenCalledTimes(1);
    expect(invoker).toHaveBeenCalledWith(expect.objectContaining({
      functionName: "safe-function",
      qualifier: "live",
    }));
    expect(response.statusCode).toBe(200);
  });

  it("rejects functionName outside the allowlist", async () => {
    const provider = new AwsLambdaProvider({
      invoker: vi.fn(),
      policy: {
        allowedFunctionNames: ["safe-function"],
      },
    });

    await expect(provider.invoke({
      functionName: "forbidden-function",
      payload: null,
      mode: "buffered",
    })).rejects.toMatchObject({
      code: "LAMBDA_POLICY_DENIED",
    });
  });

  it("allows functionName override only inside the allowlist", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: options.qualifier ?? null,
      requestId: "req-override",
      logResult: null,
    }));

    const provider = new AwsLambdaProvider({
      invoker,
      policy: {
        pinnedFunctionName: "default-function",
        allowFunctionNameOverride: true,
        allowedFunctionNames: ["default-function", "tenant-function"],
      },
    });

    await provider.invoke({
      functionName: "tenant-function",
      payload: null,
      mode: "buffered",
    });

    expect(invoker).toHaveBeenCalledWith(expect.objectContaining({
      functionName: "tenant-function",
    }));

    await expect(provider.invoke({
      functionName: "forbidden-function",
      payload: null,
      mode: "buffered",
    })).rejects.toMatchObject({
      code: "LAMBDA_POLICY_DENIED",
    });
  });

  it("applies qualifier pinning and allowlist rules", async () => {
    const pinnedInvoker = vi.fn(async (options) => ({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: options.qualifier ?? null,
      requestId: "req-pinned-qualifier",
      logResult: null,
    }));
    const pinnedProvider = new AwsLambdaProvider({
      invoker: pinnedInvoker,
      policy: {
        pinnedFunctionName: "safe-function",
        pinnedQualifier: "live",
      },
    });

    await pinnedProvider.invoke({
      functionName: "ignored",
      qualifier: "dev",
      payload: null,
      mode: "buffered",
    });

    expect(pinnedInvoker).toHaveBeenCalledWith(expect.objectContaining({
      qualifier: "live",
    }));

    const allowlistProvider = new AwsLambdaProvider({
      invoker: vi.fn(async (options) => ({
        result: { ok: true },
        statusCode: 200,
        functionError: null,
        executedVersion: options.qualifier ?? null,
        requestId: "req-allowed-qualifier",
        logResult: null,
      })),
      policy: {
        pinnedFunctionName: "safe-function",
        allowQualifierOverride: true,
        allowedQualifiers: ["live"],
      },
    });

    await expect(allowlistProvider.invoke({
      functionName: "ignored",
      qualifier: "dev",
      payload: null,
      mode: "buffered",
    })).rejects.toMatchObject({
      code: "LAMBDA_POLICY_DENIED",
    });
  });

  it("pins logType when the policy forbids overriding it", async () => {
    const invoker = vi.fn(async () => ({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-log-pinned",
      logResult: null,
    }));

    const provider = new AwsLambdaProvider({
      invoker,
      policy: {
        pinnedFunctionName: "safe-function",
        pinnedLogType: "None",
      },
    });

    await provider.invoke({
      functionName: "safe-function",
      payload: null,
      logType: "Tail",
      mode: "buffered",
    });

    expect(invoker).toHaveBeenCalledWith(expect.objectContaining({
      logType: "None",
    }));
  });

  it("allows client logType when the policy opts into override", async () => {
    const invoker = vi.fn(async () => ({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-log-override",
      logResult: null,
    }));

    const provider = new AwsLambdaProvider({
      invoker,
      policy: {
        pinnedFunctionName: "safe-function",
        pinnedLogType: "None",
        allowLogTypeOverride: true,
      },
    });

    await provider.invoke({
      functionName: "safe-function",
      payload: null,
      logType: "Tail",
      mode: "buffered",
    });

    expect(invoker).toHaveBeenCalledWith(expect.objectContaining({
      logType: "Tail",
    }));
  });

  it("uses the injected streamInvoker for stream mode", async () => {
    const streamInvoker = vi.fn(async (_options, observer) => {
      observer.onChunk({ chunk: "Hel", textDelta: "Hel", firstByteLatency: 5 });
      observer.onChunk({ chunk: "lo", textDelta: "lo" });

      return {
        result: { ok: true },
        statusCode: 200,
        functionError: null,
        executedVersion: null,
        requestId: "req-stream",
        logResult: null,
        chunks: ["Hel", "lo"],
        text: "Hello",
        firstByteLatency: 5,
      };
    });

    const observer = { onChunk: vi.fn() };
    const provider = new AwsLambdaProvider({
      streamInvoker,
      policy: {
        pinnedFunctionName: "chat-stream",
      },
    });

    const response = await provider.invokeStream!({
      functionName: "ignored",
      payload: { prompt: "hi" },
      mode: "stream",
    }, observer);

    expect(streamInvoker).toHaveBeenCalledTimes(1);
    expect(observer.onChunk).toHaveBeenCalledTimes(2);
    expect(response.text).toBe("Hello");
  });

  it("uses AWS InvokeWithResponseStream when no streamInvoker is injected", async () => {
    const send = vi.fn(async () => ({
      StatusCode: 200,
      ExecutedVersion: "live",
      $metadata: { requestId: "req-sdk-stream" },
      EventStream: asyncIterable([
        { PayloadChunk: { Payload: new TextEncoder().encode('{"message":"') } },
        { PayloadChunk: { Payload: new TextEncoder().encode('hello"}') } },
        { InvokeComplete: { LogResult: btoa("tail log") } },
      ]),
    }));
    const observer = { onChunk: vi.fn() };
    const provider = new AwsLambdaProvider({
      sdkClient: { send },
      policy: {
        pinnedFunctionName: "chat-stream",
        pinnedQualifier: "live",
      },
    });

    const response = await provider.invokeStream!({
      functionName: "ignored",
      payload: { prompt: "hi" },
      mode: "stream",
    }, observer);

    expect(send).toHaveBeenCalledTimes(1);
    expect(observer.onChunk).toHaveBeenCalledTimes(2);
    expect(response).toMatchObject({
      result: { message: "hello" },
      statusCode: 200,
      functionError: null,
      executedVersion: "live",
      requestId: "req-sdk-stream",
      logResult: "tail log",
      chunks: ['{"message":"', 'hello"}'],
      text: '{"message":"hello"}',
    });
    expect(response.firstByteLatency).toEqual(expect.any(Number));
  });

  it("normalizes an empty-string qualifier to no Qualifier reaching the SDK", async () => {
    const send = vi.fn(async () => ({
      Payload: new TextEncoder().encode('{"ok":true}'),
      StatusCode: 200,
      $metadata: { requestId: "req-empty-qualifier" },
    }));
    const provider = new AwsLambdaProvider({
      sdkClient: { send },
      // No pinned/allowlisted qualifier: the empty string would otherwise pass through.
      policy: { pinnedFunctionName: "safe-function" },
    });

    await provider.invoke({
      functionName: "safe-function",
      qualifier: "",
      payload: null,
      mode: "buffered",
    });

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0] as { input: { Qualifier?: unknown } };
    // "" must be normalized to "unspecified" (undefined), not forwarded literally.
    expect(command.input.Qualifier).toBeUndefined();
  });

  it("attaches firstByteLatency to the first SDK stream chunk only", async () => {
    const send = vi.fn(async () => ({
      StatusCode: 200,
      ExecutedVersion: "live",
      $metadata: { requestId: "req-sdk-stream-fbl" },
      EventStream: asyncIterable([
        { PayloadChunk: { Payload: new TextEncoder().encode("a") } },
        { PayloadChunk: { Payload: new TextEncoder().encode("b") } },
        { PayloadChunk: { Payload: new TextEncoder().encode("c") } },
        { InvokeComplete: {} },
      ]),
    }));
    const received: Array<number | null | undefined> = [];
    const provider = new AwsLambdaProvider({
      sdkClient: { send },
      policy: { pinnedFunctionName: "chat-stream" },
    });

    const response = await provider.invokeStream!({
      functionName: "ignored",
      payload: null,
      mode: "stream",
    }, { onChunk: (chunk) => received.push(chunk.firstByteLatency) });

    // First chunk carries the latency; the rest carry undefined (convention).
    expect(received.length).toBe(3);
    expect(received[0]).toEqual(expect.any(Number));
    expect(received[1]).toBeUndefined();
    expect(received[2]).toBeUndefined();
    // The aggregate response still reports the measured first-byte latency.
    expect(response.firstByteLatency).toEqual(expect.any(Number));
  });

  it("decodes UTF-8 multibyte Tail logs in the non-Node (atob) fallback path", async () => {
    // Base64 of a UTF-8 string containing Japanese multibyte characters.
    const original = "ログ: 完了 ✅";
    const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(original)));

    const send = vi.fn(async () => ({
      Payload: new TextEncoder().encode('{"ok":true}'),
      StatusCode: 200,
      $metadata: { requestId: "req-utf8-log" },
      LogResult: base64,
    }));
    const provider = new AwsLambdaProvider({
      sdkClient: { send },
      policy: { pinnedFunctionName: "safe-function" },
    });

    // Force the non-Node fallback by hiding Buffer for the duration of the call.
    const savedBuffer = (globalThis as { Buffer?: unknown }).Buffer;
    Reflect.deleteProperty(globalThis as object, "Buffer");

    try {
      const response = await provider.invoke({
        functionName: "safe-function",
        payload: null,
        logType: "Tail",
        mode: "buffered",
      });

      expect(response.logResult).toBe(original);
    } finally {
      if (savedBuffer !== undefined) {
        (globalThis as { Buffer?: unknown }).Buffer = savedBuffer;
      }
    }
  });

  it("maps AWS response stream completion errors to functionError metadata", async () => {
    const send = vi.fn(async () => ({
      StatusCode: 200,
      ExecutedVersion: "live",
      $metadata: { requestId: "req-sdk-stream-error" },
      EventStream: asyncIterable([
        { InvokeComplete: { ErrorCode: "Unhandled", ErrorDetails: "stream failed" } },
      ]),
    }));
    const provider = new AwsLambdaProvider({
      sdkClient: { send },
      policy: {
        pinnedFunctionName: "chat-stream",
      },
    });

    const response = await provider.invokeStream!({
      functionName: "ignored",
      payload: null,
      mode: "stream",
    }, { onChunk: vi.fn() });

    expect(response).toMatchObject({
      result: "stream failed",
      functionError: "Unhandled",
      requestId: "req-sdk-stream-error",
      text: "stream failed",
      chunks: [],
    });
  });

  it("stops processing AWS response stream chunks after abort", async () => {
    const controller = new AbortController();
    const send = vi.fn(async () => ({
      StatusCode: 200,
      ExecutedVersion: "live",
      $metadata: { requestId: "req-sdk-stream-abort" },
      EventStream: abortingAsyncIterable(controller),
    }));
    const observer = { onChunk: vi.fn() };
    const provider = new AwsLambdaProvider({
      sdkClient: { send },
      policy: {
        pinnedFunctionName: "chat-stream",
      },
    });

    const response = await provider.invokeStream!({
      functionName: "ignored",
      payload: null,
      mode: "stream",
      signal: controller.signal,
    }, observer);

    expect(observer.onChunk).toHaveBeenCalledTimes(1);
    expect(response.chunks).toEqual(["first"]);
    expect(response.text).toBe("first");
  });
});

async function* asyncIterable<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

async function* abortingAsyncIterable(controller: AbortController): AsyncIterable<{
  PayloadChunk?: { Payload?: Uint8Array };
}> {
  yield { PayloadChunk: { Payload: new TextEncoder().encode("first") } };
  controller.abort();
  yield { PayloadChunk: { Payload: new TextEncoder().encode("second") } };
}
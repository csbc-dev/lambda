import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { bootstrapLambda } from "../src/bootstrapLambda.js";
import { resetConfig, setConfig } from "../src/config.js";
import { bootstrapLambdaServer } from "../src/server/bootstrapLambdaServer.js";
import { createLambdaRemoteHandler } from "../src/server/createLambdaRemoteHandler.js";
import type { LambdaInvoke } from "../src/components/LambdaInvoke.js";
import type { LambdaStream } from "../src/components/LambdaStream.js";

const integrationTagNames = {
  lambdaInvoke: "lambda-invoke-integration",
  lambdaStream: "lambda-stream-integration",
} as const;

describe("lambda integration", () => {
  beforeAll(() => {
    bootstrapLambda({ tagNames: integrationTagNames });
  });

  afterAll(() => {
    resetConfig();
  });

  it("wires bootstrapLambdaServer through AwsLambdaProvider into LambdaCore state", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { echoed: options.payload },
      statusCode: 202,
      functionError: null,
      executedVersion: options.qualifier ?? null,
      requestId: "req-server-bootstrap",
      logResult: "tail-log",
    }));

    const core = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: {
        pinnedFunctionName: "safe-function",
        pinnedQualifier: "live",
      },
    });

    const response = await core.invoke({
      functionName: "ignored-by-policy",
      qualifier: "dev",
      payload: { prompt: "hello" },
    });

    expect(invoker).toHaveBeenCalledTimes(1);
    expect(invoker).toHaveBeenCalledWith(expect.objectContaining({
      functionName: "safe-function",
      qualifier: "live",
      payload: { prompt: "hello" },
    }));
    expect(response).toMatchObject({
      statusCode: 202,
      requestId: "req-server-bootstrap",
    });
    expect(core.result).toEqual({ echoed: { prompt: "hello" } });
    expect(core.statusCode).toBe(202);
    expect(core.requestId).toBe("req-server-bootstrap");
    expect(core.executedVersion).toBe("live");
    expect(core.logResult).toBe("tail-log");
    expect(core.error).toBeNull();
    expect(core.invoking).toBe(false);
  });

  it("invokes a server-owned Core through lambda-invoke remote attachment", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { echoed: options.payload, functionName: options.functionName },
      statusCode: 200,
      functionError: null,
      executedVersion: options.qualifier ?? null,
      requestId: "req-remote",
      logResult: null,
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: {
        pinnedFunctionName: "server-owned-function",
        pinnedQualifier: "live",
      },
    });
    const handler = createLambdaRemoteHandler(serverCore);
    const remoteFetch = vi.fn(async (_input, init) => handler(new Request("https://example.test/lambda", {
      method: init?.method,
      headers: init?.headers,
      body: init?.body as BodyInit,
    }))) as unknown as typeof fetch;
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;

    vi.stubGlobal("fetch", remoteFetch);

    try {
      invoke.setAttribute("function-name", "browser-choice");
      invoke.setAttribute("qualifier", "dev");
      invoke.payload = { prompt: "remote" };
      invoke.attachRemote("https://example.test/lambda");

      const response = await invoke.invoke();

      expect(remoteFetch).toHaveBeenCalledTimes(1);
      expect(invoker).toHaveBeenCalledWith(expect.objectContaining({
        functionName: "server-owned-function",
        qualifier: "live",
        payload: { prompt: "remote" },
      }));
      expect(response).toMatchObject({
        statusCode: 200,
        requestId: "req-remote",
      });
      expect(invoke.result).toEqual({
        echoed: { prompt: "remote" },
        functionName: "server-owned-function",
      });
      expect(invoke.error).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("attaches a remote provider declaratively through the remote-url attribute", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { echoed: options.payload, functionName: options.functionName },
      statusCode: 200,
      functionError: null,
      executedVersion: options.qualifier ?? null,
      requestId: "req-remote-attr",
      logResult: null,
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "server-owned-function" },
    });
    const handler = createLambdaRemoteHandler(serverCore);
    const remoteFetch = vi.fn(async (_input, init) => handler(new Request("https://example.test/lambda", {
      method: init?.method,
      headers: init?.headers,
      body: init?.body as BodyInit,
    }))) as unknown as typeof fetch;
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;

    vi.stubGlobal("fetch", remoteFetch);

    try {
      invoke.setAttribute("function-name", "browser-choice");
      invoke.payload = { prompt: "via-attribute" };
      // Setting the attribute is the whole wiring step — no attachRemote() call.
      invoke.setAttribute("remote-url", "https://example.test/lambda");
      expect(invoke.remoteUrl).toBe("https://example.test/lambda");

      const response = await invoke.invoke();

      expect(remoteFetch).toHaveBeenCalledTimes(1);
      expect(response).toMatchObject({ statusCode: 200, requestId: "req-remote-attr" });
      expect(invoke.result).toMatchObject({ functionName: "server-owned-function" });
      expect(invoke.error).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("detaches the remote provider when remote-url is cleared", async () => {
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    invoke.setAttribute("function-name", "demo-function");
    invoke.setAttribute("remote-url", "https://example.test/lambda");
    invoke.removeAttribute("remote-url");

    expect(invoke.remoteUrl).toBe("");

    const response = await invoke.invoke();

    expect(response).toBeUndefined();
    expect(invoke.error).toMatchObject({ code: "LAMBDA_CONFIG_ERROR" });
  });

  it("falls back to the env-resolved remote Core when remote-url is cleared (env mode)", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { echoed: options.payload, functionName: options.functionName },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-env-fallback",
      logResult: null,
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "env-fallback-function" },
    });
    const handler = createLambdaRemoteHandler(serverCore);
    const remoteFetch = vi.fn(async (input, init) => handler(new Request(String(input), {
      method: init?.method,
      headers: init?.headers,
      body: init?.body as BodyInit,
    }))) as unknown as typeof fetch;
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;

    vi.stubGlobal("fetch", remoteFetch);
    Reflect.set(globalThis, "LAMBDA_REMOTE_CORE_URL", "https://env.test/lambda");
    setConfig({ remote: { enableRemote: true, remoteSettingType: "env" } });

    try {
      invoke.setAttribute("function-name", "browser-choice");
      invoke.payload = { prompt: "env-fallback" };
      // Explicit URL first, then cleared. With env mode active, clearing must
      // re-attach the env-resolved Core instead of leaving no provider.
      invoke.setAttribute("remote-url", "https://attr.test/lambda");
      invoke.removeAttribute("remote-url");

      const response = await invoke.invoke();

      expect(remoteFetch).toHaveBeenCalledTimes(1);
      expect(remoteFetch.mock.calls[0][0]).toBe("https://env.test/lambda");
      expect(response).toMatchObject({ requestId: "req-env-fallback" });
      expect(invoke.error).toBeNull();
    } finally {
      invoke.remove();
      setConfig({ remote: { enableRemote: false, remoteSettingType: "config", remoteCoreUrl: "" } });
      Reflect.deleteProperty(globalThis, "LAMBDA_REMOTE_CORE_URL");
      vi.unstubAllGlobals();
    }
  });

  it("auto-attaches a remote provider from env config on connect (remoteEnv)", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { echoed: options.payload, functionName: options.functionName },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-env",
      logResult: null,
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "env-function" },
    });
    const handler = createLambdaRemoteHandler(serverCore);
    const remoteFetch = vi.fn(async (input, init) => handler(new Request(String(input), {
      method: init?.method,
      headers: init?.headers,
      body: init?.body as BodyInit,
    }))) as unknown as typeof fetch;
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;

    vi.stubGlobal("fetch", remoteFetch);
    Reflect.set(globalThis, "LAMBDA_REMOTE_CORE_URL", "https://env.test/lambda");
    setConfig({ remote: { enableRemote: true, remoteSettingType: "env" } });

    try {
      invoke.setAttribute("function-name", "browser-choice");
      invoke.payload = { prompt: "env" };
      // No remote-url attribute and no setProvider — connecting must attach
      // the env-resolved provider on its own.
      document.body.appendChild(invoke);

      const response = await invoke.invoke();

      expect(remoteFetch).toHaveBeenCalledTimes(1);
      expect(remoteFetch.mock.calls[0][0]).toBe("https://env.test/lambda");
      expect(response).toMatchObject({ requestId: "req-env" });
      expect(invoke.result).toMatchObject({ functionName: "env-function" });
      expect(invoke.error).toBeNull();
    } finally {
      invoke.remove();
      setConfig({ remote: { enableRemote: false, remoteSettingType: "config", remoteCoreUrl: "" } });
      Reflect.deleteProperty(globalThis, "LAMBDA_REMOTE_CORE_URL");
      vi.unstubAllGlobals();
    }
  });

  it("prefers an explicit remote-url attribute over env auto-attach", async () => {
    const invoker = vi.fn(async (options) => ({
      result: { echoed: options.payload },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-attr-wins",
      logResult: null,
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "attr-function" },
    });
    const handler = createLambdaRemoteHandler(serverCore);
    const remoteFetch = vi.fn(async (input, init) => handler(new Request(String(input), {
      method: init?.method,
      headers: init?.headers,
      body: init?.body as BodyInit,
    }))) as unknown as typeof fetch;
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;

    vi.stubGlobal("fetch", remoteFetch);
    Reflect.set(globalThis, "LAMBDA_REMOTE_CORE_URL", "https://env.test/lambda");
    setConfig({ remote: { enableRemote: true, remoteSettingType: "env" } });

    try {
      invoke.setAttribute("function-name", "browser-choice");
      invoke.setAttribute("remote-url", "https://attr.test/lambda");
      invoke.payload = { prompt: "attr" };
      document.body.appendChild(invoke);

      await invoke.invoke();

      expect(remoteFetch).toHaveBeenCalledTimes(1);
      expect(remoteFetch.mock.calls[0][0]).toBe("https://attr.test/lambda");
    } finally {
      invoke.remove();
      setConfig({ remote: { enableRemote: false, remoteSettingType: "config", remoteCoreUrl: "" } });
      Reflect.deleteProperty(globalThis, "LAMBDA_REMOTE_CORE_URL");
      vi.unstubAllGlobals();
    }
  });

  it("rejects unauthenticated remote requests before invoking", async () => {
    const invoker = vi.fn(async () => ({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-unauthorized",
      logResult: null,
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "server-owned-function" },
    });
    const handler = createLambdaRemoteHandler(serverCore, {
      authenticate: (request) => request.headers.get("authorization") === "Bearer valid",
    });

    const response = await handler(new Request("https://example.test/lambda", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "invoke",
        options: {
          functionName: "server-owned-function",
          payload: null,
          mode: "buffered",
        },
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({
      ok: false,
      error: { code: "LAMBDA_AUTH_ERROR" },
    });
    expect(invoker).not.toHaveBeenCalled();
  });

  it("rejects malformed remote invocation options before invoking", async () => {
    const invoker = vi.fn(async () => ({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-malformed",
      logResult: null,
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "server-owned-function" },
    });
    const handler = createLambdaRemoteHandler(serverCore);

    const response = await handler(new Request("https://example.test/lambda", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "invoke",
        options: {
          functionName: 123,
          mode: "buffered",
        },
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toMatchObject({
      ok: false,
      error: { code: "LAMBDA_INPUT_ERROR" },
    });
    expect(invoker).not.toHaveBeenCalled();
  });

  it("returns normalized JSON when remote core factory fails", async () => {
    const onError = vi.fn();
    const handler = createLambdaRemoteHandler(() => {
      throw new Error("tenant config unavailable");
    }, { onError });

    const response = await handler(new Request("https://example.test/lambda", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "invoke",
        options: {
          functionName: "server-owned-function",
          payload: null,
          mode: "buffered",
        },
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toMatchObject({
      ok: false,
      error: {
        code: "LAMBDA_CONFIG_ERROR",
        message: "The Lambda endpoint is not configured correctly",
      },
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "LAMBDA_CONFIG_ERROR", message: "tenant config unavailable" }),
      expect.any(Request),
    );
  });

  it("does not leak raw provider error internals (cause/$metadata) across the wire (buffered)", async () => {
    // Simulate an AWS SDK v3-style error: an Error subclass with ENUMERABLE
    // internal properties that JSON.stringify would otherwise serialize.
    class FakeSdkError extends Error {
      $metadata = { httpStatusCode: 403, requestId: "aws-internal-req", cfId: "secret-cf" };
      $fault = "client";
      functionArn = "arn:aws:lambda:us-east-1:123456789012:function:secret-fn";
    }
    // AWS names the account, the role and the function in the message itself.
    const invoker = vi.fn(async () => {
      throw new FakeSdkError("User: arn:aws:sts::123456789012:assumed-role/prod-api/i-0abc is not authorized to perform: lambda:InvokeFunction on resource: arn:aws:lambda:us-east-1:123456789012:function:secret-fn");
    });
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "server-owned-function" },
    });
    const onError = vi.fn();
    const handler = createLambdaRemoteHandler(serverCore, { onError });

    const response = await handler(new Request("https://example.test/lambda", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "invoke",
        options: { functionName: "server-owned-function", payload: null, mode: "buffered" },
      }),
    }));
    const raw = await response.text();
    const body = JSON.parse(raw);

    // The normalized code still reaches the browser (the provider wraps
    // SDK errors as LAMBDA_PROVIDER_ERROR; the Core keeps that classification)...
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("LAMBDA_PROVIDER_ERROR");
    // ...but no raw provider internals do.
    expect(body.error).not.toHaveProperty("cause");
    expect(raw).not.toContain("$metadata");
    expect(raw).not.toContain("functionArn");
    expect(raw).not.toContain("secret-cf");
    expect(raw).not.toContain("123456789012");
    expect(raw).not.toContain("assumed-role");
    // The server keeps the original.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatchObject({ code: "LAMBDA_PROVIDER_ERROR", cause: expect.any(FakeSdkError) });
    expect(raw).not.toContain("aws-internal-req");
  });

  it("does not leak raw provider error internals across the NDJSON stream wire", async () => {
    class FakeSdkError extends Error {
      $metadata = { httpStatusCode: 500, requestId: "aws-stream-req" };
      $response = { body: "internal-stream-secret" };
    }
    const streamInvoker = vi.fn(async () => {
      throw new FakeSdkError("stream internal failure detail");
    });
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker: vi.fn(), streamInvoker },
      pinPolicy: { pinnedFunctionName: "chat-stream" },
    });
    const onError = vi.fn();
    const handler = createLambdaRemoteHandler(serverCore, { onError });

    const response = await handler(new Request("https://example.test/lambda", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "invoke",
        options: { functionName: "chat-stream", payload: null, mode: "stream" },
      }),
    }));
    const raw = await response.text();

    const events = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const errorEvent = events.find((event) => event.type === "error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent.error.code).toBe("LAMBDA_PROVIDER_ERROR");
    expect(errorEvent.error).not.toHaveProperty("cause");
    expect(raw).not.toContain("$metadata");
    expect(raw).not.toContain("$response");
    expect(raw).not.toContain("internal-stream-secret");
    expect(raw).not.toContain("aws-stream-req");
    expect(raw).not.toContain("stream internal failure detail");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("rejects concurrent requests when a shared remote Core is still active", async () => {
    let resolveInvoke: (value: {
      result: unknown;
      statusCode: number;
      functionError: null;
      executedVersion: null;
      requestId: string;
      logResult: null;
    }) => void = () => {};
    const invoker = vi.fn(async () => new Promise<{
      result: unknown;
      statusCode: number;
      functionError: null;
      executedVersion: null;
      requestId: string;
      logResult: null;
    }>((resolve) => {
      resolveInvoke = resolve;
    }));
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "server-owned-function" },
    });
    const handler = createLambdaRemoteHandler(serverCore);
    const makeRequest = () => new Request("https://example.test/lambda", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "invoke",
        options: {
          functionName: "server-owned-function",
          payload: null,
          mode: "buffered",
        },
      }),
    });

    const first = handler(makeRequest());
    const second = await handler(makeRequest());
    const secondBody = await second.json();

    expect(second.status).toBe(409);
    expect(secondBody).toMatchObject({
      ok: false,
      error: { code: "LAMBDA_CONFIG_ERROR" },
    });

    resolveInvoke({
      result: { ok: true },
      statusCode: 200,
      functionError: null,
      executedVersion: null,
      requestId: "req-shared-core",
      logResult: null,
    });

    expect((await first).status).toBe(200);
  });

  it("times out and releases a stuck shared remote Core", async () => {
    vi.useFakeTimers();

    try {
      const invoker = vi.fn(async () => new Promise<never>(() => {}));
      const serverCore = bootstrapLambdaServer({
        providerOptions: { invoker },
        pinPolicy: { pinnedFunctionName: "server-owned-function" },
      });
      const handler = createLambdaRemoteHandler(serverCore, { sharedCoreTimeoutMs: 10 });
      const makeRequest = () => new Request("https://example.test/lambda", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          command: "invoke",
          options: {
            functionName: "server-owned-function",
            payload: null,
            mode: "buffered",
          },
        }),
      });

      const first = handler(makeRequest());
      await vi.advanceTimersByTimeAsync(10);
      const firstResponse = await first;
      const firstBody = await firstResponse.json();

      expect(firstResponse.status).toBe(504);
      expect(firstBody).toMatchObject({
        ok: false,
        error: { code: "LAMBDA_INVOKE_FAILED" },
      });

      const second = handler(makeRequest());
      const overlapping = await handler(makeRequest());
      expect(overlapping.status).toBe(409);
      await vi.advanceTimersByTimeAsync(10);
      await second;
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an attribute the policy excludes at invoke(), without running anything", async () => {
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    const provider = { invoke: vi.fn() };
    invoke.setProvider(provider);
    invoke.setPinPolicy({ allowedFunctionNames: ["safe-function"] });

    expect(() => invoke.setAttribute("function-name", "forbidden-function")).not.toThrow();
    expect(invoke.functionName).toBe("forbidden-function");
    expect(invoke.error).toBeNull();

    await invoke.invoke();

    expect(provider.invoke).not.toHaveBeenCalled();
    expect(invoke.error).toMatchObject({
      code: "LAMBDA_POLICY_DENIED",
    });
  });

  it("does not run the previous function after the function-name attribute is removed", async () => {
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    const provider = { invoke: vi.fn() };
    invoke.setProvider(provider);
    invoke.setAttribute("function-name", "delete-user");
    invoke.removeAttribute("function-name");

    await invoke.invoke();

    expect(provider.invoke).not.toHaveBeenCalled();
    expect(invoke.error).toMatchObject({ code: "LAMBDA_INPUT_ERROR" });
  });

  it("invokes a pinned server function without a functionName in the browser (README sample)", async () => {
    const invoker = vi.fn(async (options) => ({
      result: options.functionName, statusCode: 200, functionError: null, executedVersion: null, requestId: "req-pinned", logResult: null,
    }));
    const handler = createLambdaRemoteHandler(() => bootstrapLambdaServer({
      providerOptions: { invoker },
      pinPolicy: { pinnedFunctionName: "my-safe-function", pinnedQualifier: "live" },
    }));
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    vi.stubGlobal("fetch", vi.fn(async (input, init) => handler(new Request(String(input), init))));

    try {
      invoke.attachRemote("https://example.test/lambda");
      invoke.payload = { name: "Ada" };
      await invoke.invoke();
      expect(invoke.error).toBeNull();
      expect(invoke.result).toBe("my-safe-function");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears an orphaned child's projection and reports the missing parent once", async () => {
    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    const stream = document.createElement(integrationTagNames.lambdaStream) as LambdaStream;
    invoke.setProvider({
      invoke: vi.fn(),
      invokeStream: vi.fn((_options, observer) => {
        observer.onChunk({ chunk: "a", textDelta: "a", firstByteLatency: 1 });
        return new Promise(() => {});
      }),
    });
    invoke.setAttribute("function-name", "chat");
    invoke.setAttribute("mode", "stream");
    invoke.appendChild(stream);
    document.body.appendChild(invoke);

    try {
      void invoke.invoke();
      await Promise.resolve();
      expect(stream.streaming).toBe(true);

      const errors: unknown[] = [];
      stream.addEventListener("lambda-stream:error", () => errors.push(stream.streamError?.code));
      document.body.appendChild(stream);

      expect([stream.streaming, stream.text, stream.chunks, stream.firstByteLatency]).toEqual([false, "", [], null]);
      // One event, and the property already holds the error when it fires.
      expect(errors).toEqual(["LAMBDA_PARENT_REQUIRED"]);

      invoke.appendChild(stream);
      expect(stream.streamError).toBeNull();
      expect(stream.text).toBe("a");
    } finally {
      invoke.abort();
      invoke.remove();
      stream.remove();
    }
  });

  it("projects streaming state from lambda-invoke to lambda-stream after bootstrap", async () => {
    const streamInvoker = vi.fn(async (_options, observer) => {
      observer.onChunk({ chunk: "Hel", textDelta: "Hel", firstByteLatency: 4 });
      observer.onChunk({ chunk: "lo", textDelta: "lo" });

      return {
        result: { ok: true },
        statusCode: 200,
        functionError: null,
        executedVersion: null,
        requestId: "req-dom-stream",
        logResult: null,
        chunks: ["Hel", "lo"],
        text: "Hello",
        firstByteLatency: 4,
      };
    });

    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    const stream = document.createElement(integrationTagNames.lambdaStream) as LambdaStream;
    invoke.setAttribute("function-name", "chat-stream");
    invoke.setAttribute("mode", "stream");
    invoke.setProvider({
      invoke: vi.fn(),
      invokeStream: streamInvoker,
    });

    invoke.appendChild(stream);
    document.body.appendChild(invoke);

    let parentTextEvents = 0;
    let childTextEvents = 0;
    invoke.addEventListener("lambda-invoke:text-changed", () => parentTextEvents++);
    stream.addEventListener("lambda-stream:text-changed", () => childTextEvents++);

    const response = await invoke.invoke();

    expect(streamInvoker).toHaveBeenCalledTimes(1);
    expect(response).toMatchObject({
      requestId: "req-dom-stream",
      text: "Hello",
    });
    expect(invoke.streaming).toBe(false);
    expect(invoke.chunks).toEqual(["Hel", "lo"]);
    expect(invoke.text).toBe("Hello");
    expect(invoke.done).toBe(true);
    expect(invoke.firstByteLatency).toBe(4);
    expect(stream.streaming).toBe(false);
    expect(stream.chunks).toEqual(["Hel", "lo"]);
    expect(stream.text).toBe("Hello");
    expect(stream.done).toBe(true);
    expect(stream.firstByteLatency).toBe(4);
    expect(stream.streamError).toBeNull();
    expect(parentTextEvents).toBeGreaterThan(childTextEvents);
    expect(childTextEvents).toBe(1);

    invoke.remove();
  });

  it("streams remote chunks incrementally into lambda-invoke and its lambda-stream child", async () => {
    const streamInvoker = vi.fn(async (_options, observer) => {
      for (const chunk of ["Re", "mo", "te"]) {
        observer.onChunk({ chunk, textDelta: chunk, firstByteLatency: 2 });
      }

      return {
        result: { ok: true },
        statusCode: 200,
        functionError: null,
        executedVersion: null,
        requestId: "req-remote-stream",
        logResult: null,
        chunks: ["Re", "mo", "te"],
        text: "Remote",
        firstByteLatency: 2,
      };
    });
    const serverCore = bootstrapLambdaServer({
      providerOptions: { invoker: vi.fn(), streamInvoker },
      pinPolicy: { pinnedFunctionName: "chat-stream" },
    });
    const handler = createLambdaRemoteHandler(serverCore);
    const remoteFetch = vi.fn(async (input, init) => handler(new Request(String(input), {
      method: init?.method,
      headers: init?.headers,
      body: init?.body as BodyInit,
    }))) as unknown as typeof fetch;

    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    const stream = document.createElement(integrationTagNames.lambdaStream) as LambdaStream;

    vi.stubGlobal("fetch", remoteFetch);

    try {
      invoke.setAttribute("function-name", "chat-stream");
      invoke.setAttribute("mode", "stream");
      invoke.appendChild(stream);
      document.body.appendChild(invoke);
      invoke.attachRemote("https://example.test/lambda");
      invoke.payload = { prompt: "hi" };

      let parentTextEvents = 0;
      invoke.addEventListener("lambda-invoke:text-changed", () => parentTextEvents++);

      const response = await invoke.invoke();

      expect(response).toMatchObject({ requestId: "req-remote-stream" });
      expect(invoke.text).toBe("Remote");
      expect(invoke.chunks).toEqual(["Re", "mo", "te"]);
      expect(invoke.done).toBe(true);
      // One text-changed per streamed chunk proves the chunks arrived as stream
      // events over the wire, not as a single post-completion replay.
      expect(parentTextEvents).toBe(3);
      expect(stream.text).toBe("Remote");
      expect(stream.chunks).toEqual(["Re", "mo", "te"]);
      expect(stream.done).toBe(true);
      expect(stream.streamError).toBeNull();
    } finally {
      invoke.remove();
      vi.unstubAllGlobals();
    }
  });

  it("surfaces a child-local error when lambda-stream has no parent", () => {
    const stream = document.createElement(integrationTagNames.lambdaStream) as LambdaStream;

    document.body.appendChild(stream);

    expect(stream.streamError).toMatchObject({
      code: "LAMBDA_PARENT_REQUIRED",
    });

    stream.remove();
  });

  it("does not throw when the configured parent tag name is an invalid CSS selector", () => {
    const stream = document.createElement(integrationTagNames.lambdaStream) as LambdaStream;
    // Whitespace is a valid custom-element-name-shaped string in config but an
    // invalid closest() selector — closest() would throw a SyntaxError.
    setConfig({ tagNames: { lambdaInvoke: "   " } });

    try {
      expect(() => document.body.appendChild(stream)).not.toThrow();
      expect(stream.streamError).toMatchObject({ code: "LAMBDA_PARENT_REQUIRED" });
    } finally {
      stream.remove();
      setConfig({ tagNames: integrationTagNames });
    }
  });

  it("stops projecting parent stream updates after lambda-stream detaches", async () => {
    const streamInvoker = vi.fn(async (_options, observer) => {
      const text = streamInvoker.mock.calls.length === 1 ? "Hello" : "Bye";
      observer.onChunk({ chunk: text, textDelta: text, firstByteLatency: 1 });

      return {
        result: { ok: true },
        statusCode: 200,
        functionError: null,
        executedVersion: null,
        requestId: `req-${text}`,
        logResult: null,
        chunks: [text],
        text,
        firstByteLatency: 1,
      };
    });

    const invoke = document.createElement(integrationTagNames.lambdaInvoke) as LambdaInvoke;
    const stream = document.createElement(integrationTagNames.lambdaStream) as LambdaStream;
    invoke.setAttribute("function-name", "chat-stream");
    invoke.setAttribute("mode", "stream");
    invoke.setProvider({
      invoke: vi.fn(),
      invokeStream: streamInvoker,
    });

    invoke.appendChild(stream);
    document.body.appendChild(invoke);

    await invoke.invoke();
    expect(stream.text).toBe("Hello");

    stream.remove();
    await invoke.invoke();

    expect(invoke.text).toBe("Bye");
    expect(stream.text).toBe("Hello");

    invoke.remove();
  });
});
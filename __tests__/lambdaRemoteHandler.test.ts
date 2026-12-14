// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { LambdaCore } from "../src/core/LambdaCore.js";
import { LambdaRemoteProvider } from "../src/remote/LambdaRemoteProvider.js";
import { bootstrapLambdaServer } from "../src/server/bootstrapLambdaServer.js";
import { createLambdaRemoteHandler, type LambdaRemoteHandler } from "../src/server/createLambdaRemoteHandler.js";
import type { LambdaInvokeOptions, LambdaInvokeResponse, LambdaPinPolicy, LambdaStreamObserver } from "../src/types.js";

type Invoker = (options: LambdaInvokeOptions) => Promise<LambdaInvokeResponse>;
type StreamInvoker = (options: LambdaInvokeOptions, observer: LambdaStreamObserver) => Promise<LambdaInvokeResponse>;

const ok = (overrides: Partial<LambdaInvokeResponse> = {}): LambdaInvokeResponse => ({
  result: null, statusCode: 200, functionError: null, executedVersion: null, requestId: "req", logResult: null, ...overrides,
});
const never = (): Promise<never> => new Promise(() => {});
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function server({ invoker = async () => ok(), streamInvoker, pinPolicy = { pinnedFunctionName: "f" } }: { invoker?: Invoker; streamInvoker?: StreamInvoker; pinPolicy?: LambdaPinPolicy } = {}): LambdaCore {
  return bootstrapLambdaServer({ pinPolicy, providerOptions: { invoker, streamInvoker } });
}

function request(options: Record<string, unknown> = {}, init: RequestInit = {}): Request {
  return new Request("https://example.test/lambda", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "invoke", options: { functionName: "", payload: null, ...options } }),
    ...init,
  });
}

/** A browser-side Core talking to the handler. */
function browser(handler: LambdaRemoteHandler): LambdaCore {
  const fetchHandler = ((url: string, init: RequestInit) => handler(new Request(url, init))) as unknown as typeof fetch;
  return new LambdaCore(undefined, new LambdaRemoteProvider({ url: "https://example.test/lambda", fetch: fetchHandler }));
}

async function lastEvent(response: Response): Promise<Record<string, unknown>> {
  return JSON.parse((await response.text()).trim().split("\n").at(-1)!) as Record<string, unknown>;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createLambdaRemoteHandler", () => {
  describe("error classification", () => {
    it.each(["buffered", "stream"] as const)("gives the browser the same code and text in %s mode", async (mode) => {
      const onError = vi.fn();
      const fail: Invoker = async () => { throw new Error("socket hang up"); };

      const deniedCore = browser(createLambdaRemoteHandler(() => server({ pinPolicy: { allowedFunctionNames: ["safe"] } })));
      await deniedCore.invoke({ functionName: "other", mode });
      expect(deniedCore.error).toMatchObject({ code: "LAMBDA_POLICY_DENIED", message: "functionName is not allowed by policy" });

      const unauthorizedCore = browser(createLambdaRemoteHandler(() => server(), { authenticate: () => false }));
      await unauthorizedCore.invoke({ mode });
      expect(unauthorizedCore.error).toMatchObject({ code: "LAMBDA_AUTH_ERROR", message: "Unauthorized" });

      const failedCore = browser(createLambdaRemoteHandler(() => server({ invoker: fail, streamInvoker: fail }), { onError }));
      await failedCore.invoke({ mode });
      expect(failedCore.error).toMatchObject({ code: "LAMBDA_PROVIDER_ERROR", message: "Lambda invocation failed; the function may or may not have run" });

      const slowCore = browser(createLambdaRemoteHandler(server({ invoker: never, streamInvoker: never }), { sharedCoreTimeoutMs: 5 }));
      await slowCore.invoke({ mode });
      expect(slowCore.error).toMatchObject({ code: "LAMBDA_INVOKE_FAILED", message: "Lambda invocation timed out after 5ms; the function may still be running" });
    });

    it("answers 400 for what the request got wrong and 500 for what failed behind it", async () => {
      const status = async (handler: LambdaRemoteHandler, options = {}): Promise<number> => (await handler(request(options))).status;
      const onError = vi.fn();

      expect(await status(createLambdaRemoteHandler(() => server({ pinPolicy: { allowedFunctionNames: ["safe"] } })), { functionName: "other" })).toBe(400);
      expect(await status(createLambdaRemoteHandler(() => server({ pinPolicy: { allowedFunctionNames: ["safe"] } })))).toBe(400);
      expect(await status(createLambdaRemoteHandler(() => server({ invoker: async () => { throw new Error("x"); } }), { onError }))).toBe(500);
    });

    it("denies a version that the server's policy does not mention", async () => {
      const invoker = vi.fn(async () => ok());
      const core = browser(createLambdaRemoteHandler(() => server({ invoker })));
      await core.invoke({ qualifier: "v7" });
      expect(core.error).toMatchObject({ code: "LAMBDA_POLICY_DENIED", message: "qualifier is not allowed by policy" });
      expect(invoker).not.toHaveBeenCalled();

      // The browser-side Core owns no policy, so it forwards and the server may allow it.
      const open = browser(createLambdaRemoteHandler(() => server({ invoker, pinPolicy: { pinnedFunctionName: "f", allowedQualifiers: ["v7"] } })));
      await open.invoke({ qualifier: "v7" });
      expect(open.error).toBeNull();
      expect(invoker).toHaveBeenCalledWith(expect.objectContaining({ qualifier: "v7" }));
    });

    it("still names a failure that did not come from the handler by its HTTP status", async () => {
      for (const body of ["<html>bad gateway</html>", JSON.stringify({ message: "Forbidden" })]) {
        const provider = new LambdaRemoteProvider({ url: "https://example.test", fetch: (async () => new Response(body, { status: 502 })) as unknown as typeof fetch });
        await expect(provider.invoke({ functionName: "f", payload: null })).rejects.toMatchObject({ code: "LAMBDA_PROVIDER_ERROR", message: "Remote Lambda invoke failed with HTTP 502" });
      }
    });
  });

  describe("text that stays on the server", () => {
    it("withholds what the authenticate hook threw, and reports it", async () => {
      const onError = vi.fn();
      const handler = createLambdaRemoteHandler(() => server(), {
        onError,
        authenticate: () => { throw new Error("connect ECONNREFUSED redis://svc:pa55@10.0.3.7:6379"); },
      });
      const response = await handler(request());
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ ok: false, error: { code: "LAMBDA_AUTH_ERROR", message: "Authentication could not be completed" } });
      expect(onError.mock.calls[0]![0].cause.message).toContain("redis://");
    });

    it("lets a provider choose a public message by throwing a LambdaError", async () => {
      const invoker: Invoker = async () => { throw { code: "LAMBDA_PROVIDER_ERROR", message: "Quota for this month is used up" }; };
      const response = await createLambdaRemoteHandler(() => server({ invoker }))(request());
      await expect(response.json()).resolves.toMatchObject({ error: { message: "Quota for this month is used up" } });
    });

    it.each(["buffered", "stream"] as const)("keeps functionErrorDetails off the %s wire", async (mode) => {
      const onError = vi.fn();
      const failing = async (): Promise<LambdaInvokeResponse> => ok({ functionError: "Unhandled", functionErrorDetails: "quota exceeded for tenant 42" });
      const response = await createLambdaRemoteHandler(() => server({ invoker: failing, streamInvoker: failing }), { onError })(request({ mode }));
      expect(await response.text()).not.toContain("tenant 42");
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "LAMBDA_FUNCTION_ERROR", cause: "quota exceeded for tenant 42" }), expect.any(Request));
    });

    it("logs to console.error without onError, and survives an onError that fails", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const invoker: Invoker = async () => { throw new Error("boom"); };
      expect((await createLambdaRemoteHandler(() => server({ invoker }))(request())).status).toBe(500);
      expect(log).toHaveBeenCalledTimes(1);

      const throwing = createLambdaRemoteHandler(() => server({ invoker }), { onError: () => { throw new Error("reporter"); } });
      expect((await throwing(request())).status).toBe(500);
      const rejecting = createLambdaRemoteHandler(() => server({ invoker }), { onError: (async () => { throw new Error("reporter"); }) as () => void });
      expect((await rejecting(request())).status).toBe(500);
      await tick();
    });
  });

  describe("admission", () => {
    it.each([["its user object", { id: 1 }], ["a Response", new Response(null, { status: 401 })], ["\"false\"", "false"]])("does not take %s from authenticate for a yes", async (_label, verdict) => {
      const invoker = vi.fn(async () => ok());
      const handler = createLambdaRemoteHandler(() => server({ invoker }), { onError: vi.fn(), authenticate: (() => verdict) as unknown as () => boolean });
      expect((await handler(request())).status).toBe(500);
      expect(invoker).not.toHaveBeenCalled();
    });

    it("accepts only a JSON content type", async () => {
      const invoker = vi.fn(async () => ok());
      const handler = createLambdaRemoteHandler(() => server({ invoker }));
      const status = async (contentType: string): Promise<number> => (await handler(request({}, { headers: { "content-type": contentType } }))).status;

      expect(await status("text/plain")).toBe(415);
      expect(await status("application/x-www-form-urlencoded")).toBe(415);
      expect(invoker).not.toHaveBeenCalled();
      expect(await status("Application/JSON; charset=utf-8")).toBe(200);
    });

    it("asks validatePayload before anything runs", async () => {
      const invoker = vi.fn(async () => ok());
      const onError = vi.fn();
      const validatePayload = vi.fn((payload: unknown) => {
        if (payload === "throw") throw new Error("validator bug");
        return typeof payload === "object" && payload !== null;
      });
      const handler = createLambdaRemoteHandler(() => server({ invoker }), { validatePayload, onError });

      const rejected = await handler(request({ payload: "text" }));
      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toMatchObject({ error: { code: "LAMBDA_INPUT_ERROR" } });
      expect((await handler(request({ payload: "throw" }))).status).toBe(500);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(invoker).not.toHaveBeenCalled();

      expect((await handler(request({ payload: { a: 1 } }))).status).toBe(200);
      expect(validatePayload).toHaveBeenLastCalledWith({ a: 1 }, expect.any(Request));
    });

    it("does not take a validation result object for a yes", async () => {
      // What a schema library returns for a failed check is a truthy object.
      const invoker = vi.fn(async () => ok());
      const validatePayload = (() => ({ success: false })) as unknown as () => boolean;
      const response = await createLambdaRemoteHandler(() => server({ invoker }), { validatePayload, onError: vi.fn() })(request());
      expect(response.status).toBe(500);
      expect(invoker).not.toHaveBeenCalled();
    });

    it("refuses a factory's Core that has no function policy", async () => {
      const onError = vi.fn();
      const invoke = vi.fn(async () => ok());
      const response = await createLambdaRemoteHandler(() => new LambdaCore(undefined, { invoke }), { onError })(request({ functionName: "any" }));
      expect(response.status).toBe(500);
      expect(invoke).not.toHaveBeenCalled();
      expect(onError.mock.calls[0]![0].message).toContain("pinnedFunctionName");
    });
  });

  describe("shared Core", () => {
    it("never runs a request on inputs that an earlier request left behind", async () => {
      const seen: LambdaInvokeOptions[] = [];
      const invoker: Invoker = async (options) => { seen.push(options); return ok({ result: options.payload }); };
      const streamInvoker = vi.fn();
      const handler = createLambdaRemoteHandler(server({ invoker, streamInvoker, pinPolicy: { pinnedFunctionName: "f", allowQualifierOverride: true, allowLogTypeOverride: true } }));

      await handler(request({ payload: { card: "4242" }, clientContext: "ctx", qualifier: "v1", logType: "Tail" }));
      const second = await handler(new Request("https://example.test/lambda", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "invoke", options: { functionName: "" } }),
      }));

      expect(seen[1]).toMatchObject({ payload: null, clientContext: null, qualifier: null, logType: "None", mode: "buffered" });
      await expect(second.json()).resolves.toMatchObject({ response: { result: null } });
    });

    it("keeps the policy's own logType for a request that names none", async () => {
      const invoker = vi.fn(async () => ok());
      await createLambdaRemoteHandler(server({ invoker, pinPolicy: { pinnedFunctionName: "f", pinnedLogType: "Tail", allowLogTypeOverride: true } }))(request());
      expect(invoker).toHaveBeenCalledWith(expect.objectContaining({ logType: "Tail" }));
    });

    it("does not abort the running request when an earlier, finished stream is cancelled unread", async () => {
      let calls = 0;
      const streamInvoker: StreamInvoker = async (options, observer) => {
        const call = ++calls;
        observer.onChunk({ chunk: `c${call}` });
        if (call === 2) {
          await new Promise<void>((resolve, reject) => {
            setTimeout(resolve, 40);
            options.signal!.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return ok({ result: `R${call}` });
      };
      const handler = createLambdaRemoteHandler(server({ streamInvoker }));

      const first = await handler(request({ mode: "stream" }));
      await tick(5);
      const second = await handler(request({ mode: "stream" }));
      const outcome = lastEvent(second);
      await tick(5);
      await first.body!.cancel();

      await expect(outcome).resolves.toMatchObject({ type: "result", response: { result: "R2" } });
    });

    it("lets a browser supersede its own buffered call instead of losing to a 409", async () => {
      let started = 0;
      // A provider that ignores its signal: the lock must come free anyway.
      const invoker: Invoker = () => (++started === 1 ? never() : Promise.resolve(ok({ result: "second" })));
      const core = browser(createLambdaRemoteHandler(server({ invoker })));

      const first = core.invoke();
      await tick(5);
      await core.invoke();
      await first;

      expect(core.error).toBeNull();
      expect(core.result).toBe("second");
    });
  });

  describe("ending an invocation", () => {
    it.each(["buffered", "stream"] as const)("aborts the %s invocation when the client goes away", async (mode) => {
      let signal: AbortSignal | undefined;
      const hang: Invoker = (options) => { signal = options.signal; return never(); };
      const client = new AbortController();
      const handler = createLambdaRemoteHandler(() => server({ invoker: hang, streamInvoker: hang }));

      const pending = handler(request({ mode }, { signal: client.signal }));
      await tick(5);
      expect(signal!.aborted).toBe(false);
      client.abort();
      await (await pending).text().catch(() => {});
      expect(signal!.aborted).toBe(true);
    });

    it("does not start an invocation for a client that is already gone", async () => {
      const invoker = vi.fn(async () => ok());
      const client = new AbortController();
      const handler = createLambdaRemoteHandler(() => { client.abort(); return server({ invoker }); });
      const response = await handler(request({}, { signal: client.signal }));
      expect(response.status).toBe(499);
      expect(invoker).not.toHaveBeenCalled();
    });

    it("limits a factory's Core as well, to 15 minutes by default", async () => {
      vi.useFakeTimers();
      const pending = createLambdaRemoteHandler(() => server({ invoker: never }))(request());
      let settled = false;
      void pending.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(899_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).status).toBe(504);
    });

    it.each([0, -1, NaN, Infinity, 2 ** 31, "30000", "30s", null])("rejects %s as a timeout", (value) => {
      for (const name of ["timeoutMs", "sharedCoreTimeoutMs"]) {
        let error: unknown;
        try {
          createLambdaRemoteHandler(() => server(), { [name]: value as number });
        } catch (caught) {
          error = caught;
        }
        expect(error).toMatchObject({ code: "LAMBDA_CONFIG_ERROR", message: expect.stringContaining(name) });
      }
    });

    it("ends a stream whose result is not JSON with an error event", async () => {
      const streamInvoker: StreamInvoker = async (_options, observer) => {
        observer.onChunk({ chunk: "a" });
        return ok({ result: 10n });
      };
      const handler = createLambdaRemoteHandler(() => server({ streamInvoker, invoker: async () => ok({ result: 10n }) }));

      const event = await lastEvent(await handler(request({ mode: "stream" })));
      expect(event).toEqual({ type: "error", error: { code: "LAMBDA_PROVIDER_ERROR", message: "The Lambda result could not be serialized to JSON" } });
      expect((await handler(request())).status).toBe(500);
    });
  });
});

import { hasFunctionPolicy } from "../pinPolicy.js";
import { hasPublicMessage, LambdaPackageError, toLambdaError } from "../raiseError.js";
import type { LambdaCore } from "../core/LambdaCore.js";
import type { LambdaError, LambdaErrorCode, LambdaInvokeOptions, LambdaInvokeResponse, LambdaRemoteInvokeRequest, LambdaRemoteInvokeResponse, LambdaRemoteStreamEvent, LambdaStreamObserver } from "../types.js";

export type LambdaRemoteHandler = (request: Request) => Promise<Response>;
export type LambdaRemoteCoreSource = LambdaCore | ((request: Request) => LambdaCore | Promise<LambdaCore>);
export interface LambdaRemoteHandlerOptions {
  /** Only `true` lets the request in. `false` answers 401; anything else is a mistake and answers 500. */
  authenticate?: (request: Request) => boolean | Promise<boolean>;
  /** Judges the payload after authentication. Only `true` lets it reach the Core. */
  validatePayload?: (payload: unknown, request: Request) => boolean | Promise<boolean>;
  /**
   * Receives every failure whose original text is withheld from the browser, with the
   * original throwable on `error.cause`. Defaults to `console.error`.
   */
  onError?: (error: LambdaError, request: Request) => void;
  /** How long one invocation may take, in milliseconds. Default: 900000, the longest a Lambda function may run. */
  timeoutMs?: number;
  /** The same limit for a shared Core, where one stuck invocation blocks every caller. Default: `timeoutMs`, or 300000. */
  sharedCoreTimeoutMs?: number;
}

const NDJSON_CONTENT_TYPE = "application/x-ndjson";
const DEFAULT_TIMEOUT_MS = 900_000;
const DEFAULT_SHARED_CORE_TIMEOUT_MS = 300_000;
const MAX_TIMER_MS = 2_147_483_647;

type Report = (error: LambdaError) => void;

/**
 * @throws a `LAMBDA_CONFIG_ERROR` for a timeout that is not a usable number of
 * milliseconds, and for a shared Core whose policy does not say which functions may run.
 */
export function createLambdaRemoteHandler(coreSource: LambdaRemoteCoreSource, options: LambdaRemoteHandlerOptions = {}): LambdaRemoteHandler {
  let sharedCoreBusy = false;
  const isSharedCore = typeof coreSource !== "function";

  const invocationTimeoutMs = readTimeout("timeoutMs", options.timeoutMs);
  const sharedTimeoutMs = readTimeout("sharedCoreTimeoutMs", options.sharedCoreTimeoutMs);
  const timeoutMs = isSharedCore
    ? sharedTimeoutMs ?? invocationTimeoutMs ?? DEFAULT_SHARED_CORE_TIMEOUT_MS
    : invocationTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (isSharedCore && !hasFunctionPolicy(coreSource.pinPolicy)) {
    throw toLambdaError(missingFunctionPolicy(), "LAMBDA_CONFIG_ERROR");
  }

  return async (request) => {
    const report = createReport(options.onError, request);

    if (request.method !== "POST") {
      return errorResponse(new LambdaPackageError("Method not allowed"), "LAMBDA_CONFIG_ERROR", 405, report);
    }

    try {
      const authenticated: unknown = options.authenticate ? await options.authenticate(request) : true;
      if (isMistakenVerdict(authenticated)) {
        // A hook that returns its user object, or a 401 Response, has not said "yes".
        throw new TypeError("authenticate must return a boolean");
      }
      if (authenticated !== true) {
        return errorResponse(new LambdaPackageError("Unauthorized"), "LAMBDA_AUTH_ERROR", 401, report);
      }
    } catch (error) {
      return errorResponse(error, "LAMBDA_AUTH_ERROR", 500, report);
    }

    // A browser sends `text/plain` and form types cross-site without a preflight, with
    // the user's cookies. Requiring JSON keeps the endpoint out of that reach.
    if (!isJsonRequest(request)) {
      return errorResponse(new LambdaPackageError("Content-Type must be application/json"), "LAMBDA_INPUT_ERROR", 415, report);
    }

    let body: LambdaRemoteInvokeRequest;

    try {
      body = await request.json() as LambdaRemoteInvokeRequest;
    } catch {
      return errorResponse(new LambdaPackageError("Request body is not valid JSON"), "LAMBDA_INPUT_ERROR", 400, report);
    }

    if (!isLambdaRemoteInvokeRequest(body)) {
      return errorResponse(new LambdaPackageError("Unsupported Lambda remote command"), "LAMBDA_INPUT_ERROR", 400, report);
    }

    if (options.validatePayload) {
      try {
        const accepted: unknown = await options.validatePayload(body.options.payload ?? null, request);
        if (isMistakenVerdict(accepted)) {
          throw new TypeError("validatePayload must return a boolean");
        }
        if (accepted !== true) {
          return errorResponse(new LambdaPackageError("payload was rejected by the server"), "LAMBDA_INPUT_ERROR", 400, report);
        }
      } catch (error) {
        return errorResponse(error, "LAMBDA_CONFIG_ERROR", 500, report);
      }
    }

    let core: LambdaCore;

    try {
      core = typeof coreSource === "function" ? await coreSource(request) : coreSource;

      // Checked per request as well: a factory is only known once it has run, and a
      // shared Core can lose its policy after the handler was created.
      if (!hasFunctionPolicy(core.pinPolicy)) {
        report(toLambdaError(missingFunctionPolicy(), "LAMBDA_CONFIG_ERROR"));
        return errorResponse(new LambdaPackageError(publicMessage("LAMBDA_CONFIG_ERROR")), "LAMBDA_CONFIG_ERROR", 500, report);
      }
    } catch (error) {
      return errorResponse(error, "LAMBDA_CONFIG_ERROR", 500, report);
    }

    if (isSharedCore) {
      if (sharedCoreBusy) {
        return errorResponse(new LambdaPackageError("Shared LambdaCore is already handling an invocation; pass a Core factory for concurrent requests"), "LAMBDA_CONFIG_ERROR", 409, report);
      }

      sharedCoreBusy = true;
    }

    // Idempotent, single-owner release of the shared-core lock. The stream path
    // can reach release from two directions — the ReadableStream `start` finally
    // and a consumer-triggered `cancel()` (and the timeout path aborts then the
    // finally runs) — so a naive `sharedCoreBusy = false` could fire twice. The
    // second firing would clear a lock a *different*, newer request has since
    // acquired, letting two requests run against the shared Core at once. The
    // `released` flag scopes the release to this request: only the first call
    // frees the lock; later calls are no-ops.
    let released = false;
    const releaseSharedCore = () => {
      if (!isSharedCore || released) {
        return;
      }
      released = true;
      sharedCoreBusy = false;
    };

    const invokeOptions = toInvokeOptions(body.options, core);

    // Stream mode returns an NDJSON body so chunks reach the browser as the
    // Lambda response streams in, instead of being buffered into one JSON
    // response and replayed after completion.
    if (invokeOptions.mode === "stream") {
      return streamInvocation(core, invokeOptions, {
        timeoutMs,
        releaseSharedCore,
        report,
        signal: request.signal,
      });
    }

    try {
      const response = await runInvocation(core, invokeOptions, { timeoutMs, signal: request.signal });
      if (!response) {
        return errorResponse(invocationError(core), "LAMBDA_INVOKE_FAILED", undefined, report);
      }

      const json = serialize({ ok: true, response: withoutDetails(response, report) } satisfies LambdaRemoteInvokeResponse);
      return new Response(json, { headers: { "content-type": "application/json" } });
    } catch (error) {
      return errorResponse(error, "LAMBDA_INVOKE_FAILED", undefined, report);
    } finally {
      releaseSharedCore();
    }
  };
}

interface StreamInvocationContext {
  timeoutMs: number;
  releaseSharedCore: () => void;
  report: Report;
  signal: AbortSignal;
}

function streamInvocation(core: LambdaCore, options: Partial<LambdaInvokeOptions>, context: StreamInvocationContext): Response {
  const encoder = new TextEncoder();
  const client = new AbortController();
  const onRequestAbort = (): void => client.abort();
  if (context.signal.aborted) {
    client.abort();
  } else {
    context.signal.addEventListener("abort", onRequestAbort, { once: true });
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      let wroteChunk = false;
      // Serializing is not part of the guarded write: a value that is not JSON has to
      // fail the invocation, not pass for a consumer that went away — that would leave
      // the stream open without a terminal event.
      const write = (event: LambdaRemoteStreamEvent): void => {
        const line = encoder.encode(`${serialize(event)}\n`);
        if (!open) {
          return;
        }
        try {
          controller.enqueue(line);
        } catch {
          // Consumer cancelled; stop trying to write.
          open = false;
        }
      };

      try {
        const response = await runInvocation(core, options, {
          timeoutMs: context.timeoutMs,
          signal: client.signal,
          observer: {
            onChunk: (chunk) => {
              write({
                type: "chunk",
                chunk: chunk.chunk,
                textDelta: chunk.textDelta,
                firstByteLatency: chunk.firstByteLatency,
              });
              wroteChunk = true;
            },
          },
        });

        if (!response) {
          write({ type: "error", error: toWireError(invocationError(core), "LAMBDA_INVOKE_FAILED", context.report) });
        } else {
          write({ type: "result", response: withoutDetails(wroteChunk ? withoutStreamed(response) : response, context.report) });
        }
      } catch (error) {
        write({ type: "error", error: toWireError(error, "LAMBDA_INVOKE_FAILED", context.report) });
      } finally {
        context.signal.removeEventListener("abort", onRequestAbort);
        context.releaseSharedCore();
        if (open) {
          try {
            controller.close();
          } catch {
            // Already closed by a cancel.
          }
        }
      }
    },
    cancel() {
      // The consumer (browser) disconnected. This stops the invocation only while it is
      // ours: once it has settled, runInvocation no longer listens, so cancelling a body
      // that was left unread cannot abort the invocation another request has since
      // started on a shared Core.
      client.abort();
      context.releaseSharedCore();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "content-type": NDJSON_CONTENT_TYPE },
  });
}

interface RunInvocationContext {
  timeoutMs: number;
  signal: AbortSignal;
  observer?: LambdaStreamObserver;
}

/**
 * Run one invocation until it settles, the deadline passes, or the client goes away —
 * whichever comes first. In the last two cases the Core is aborted and this settles at
 * once, even when the provider ignores its signal, so a shared Core is free again.
 */
function runInvocation(
  core: LambdaCore,
  options: Partial<LambdaInvokeOptions>,
  { timeoutMs, signal, observer }: RunInvocationContext,
): Promise<LambdaInvokeResponse | undefined> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(clientGoneError());
      return;
    }

    let settled = false;
    const settle = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      action();
    };
    const stop = (error: unknown): void => settle(() => {
      core.abort();
      reject(error);
    });
    const onAbort = (): void => stop(clientGoneError());
    const timer = setTimeout(() => stop(new LambdaRemoteTimeoutError(`Lambda invocation timed out after ${timeoutMs}ms; the function may still be running`)), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    core.invoke(options, observer).then(
      (response) => settle(() => resolve(response)),
      (error) => settle(() => reject(error)),
    );
  });
}

class LambdaRemoteTimeoutError extends LambdaPackageError {}

function clientGoneError(): LambdaError {
  return { code: "LAMBDA_ABORTED", message: "The client closed the request" };
}

function missingFunctionPolicy(): LambdaPackageError {
  return new LambdaPackageError("The server-owned LambdaCore needs a pin policy that says which functions may run: set pinnedFunctionName or allowedFunctionNames (check that the environment variable behind it is set), or allowFunctionNameOverride: true to allow any name");
}

/**
 * Every input of the request, with the omitted ones spelled out. `core.invoke()` keeps
 * the previous value of an input it is not given, and on a shared Core the previous
 * value is another caller's: an omitted payload would run the function on their data.
 */
function toInvokeOptions(options: LambdaRemoteInvokeRequest["options"], core: LambdaCore): Partial<LambdaInvokeOptions> {
  return {
    functionName: options.functionName,
    payload: options.payload ?? null,
    qualifier: options.qualifier ?? null,
    clientContext: options.clientContext ?? null,
    logType: options.logType ?? core.pinPolicy.pinnedLogType ?? "None",
    mode: options.mode ?? "buffered",
  };
}

function readTimeout(name: string, value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  // setTimeout turns NaN, Infinity and anything above 2^31 - 1 into 1 ms.
  if (typeof value !== "number" || !(value >= 1 && value <= MAX_TIMER_MS)) {
    throw toLambdaError(new LambdaPackageError(`${name} must be a number of milliseconds between 1 and ${MAX_TIMER_MS}`), "LAMBDA_CONFIG_ERROR");
  }

  return value;
}

/** Neither a boolean nor an empty value: the hook returned something else by mistake. */
function isMistakenVerdict(value: unknown): boolean {
  return value !== undefined && value !== null && typeof value !== "boolean";
}

function isJsonRequest(request: Request): boolean {
  const contentType = request.headers.get("content-type") ?? "";
  return contentType.split(";")[0]!.trim().toLowerCase() === "application/json";
}

function isLambdaRemoteInvokeRequest(value: unknown): value is LambdaRemoteInvokeRequest {
  if (!isRecord(value) || value.command !== "invoke" || !isRecord(value.options)) {
    return false;
  }

  const { options } = value;
  return hasString(options, "functionName")
    && hasOptionalStringOrNull(options, "qualifier")
    && hasOptionalStringOrNull(options, "clientContext")
    && hasOptionalLogType(options)
    && hasOptionalMode(options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasString(value: Record<string, unknown>, key: string): boolean {
  return typeof value[key] === "string";
}

function hasOptionalStringOrNull(value: Record<string, unknown>, key: string): boolean {
  return value[key] === undefined || value[key] === null || typeof value[key] === "string";
}

function hasOptionalLogType(value: Record<string, unknown>): boolean {
  return value.logType === undefined || value.logType === "None" || value.logType === "Tail";
}

function hasOptionalMode(value: Record<string, unknown>): boolean {
  return value.mode === undefined || value.mode === "buffered" || value.mode === "stream";
}

function invocationError(core: LambdaCore): LambdaError {
  return core.error ?? toLambdaError(new LambdaPackageError("Remote Lambda invocation failed"), "LAMBDA_INVOKE_FAILED");
}

function errorResponse(error: unknown, code: LambdaErrorCode, status: number | undefined, report: Report): Response {
  const wireError = toWireError(error, code, report);
  return Response.json(
    { ok: false, error: wireError } satisfies LambdaRemoteInvokeResponse,
    { status: status ?? invocationStatus(error, wireError.code) },
  );
}

/** The HTTP status of an invocation that was accepted and then failed (SPEC 13.1). */
function invocationStatus(error: unknown, code: LambdaErrorCode): number {
  if (error instanceof LambdaRemoteTimeoutError) {
    return 504;
  }

  switch (code) {
    case "LAMBDA_INPUT_ERROR":
    case "LAMBDA_POLICY_DENIED":
      return 400;
    case "LAMBDA_ABORTED":
      return 499;
    default:
      return 500;
  }
}

/**
 * Normalize an error for transmission across the network boundary. Two things stay on
 * the server (SPEC 13.2):
 *
 * - `cause`. `toLambdaError` keeps the original throwable on it, and AWS SDK v3 errors
 *   are Error subclasses carrying enumerable `$metadata` / `$fault` / `$response`
 *   properties that JSON.stringify would leak.
 * - the text of an error this package did not write. AWS puts the account ID, the role
 *   and the function ARN into `message` itself, so dropping `cause` is not enough. The
 *   browser gets a fixed sentence per code, and `report` gets the original.
 */
function toWireError(error: unknown, code: LambdaErrorCode, report: Report): LambdaError {
  const normalized = toLambdaError(error, code);
  if (hasPublicMessage(normalized)) {
    return { code: normalized.code, message: normalized.message };
  }

  report(normalized);
  return { code: normalized.code, message: publicMessage(normalized.code) };
}

function publicMessage(code: LambdaErrorCode): string {
  switch (code) {
    case "LAMBDA_AUTH_ERROR":
      return "Authentication could not be completed";
    case "LAMBDA_CONFIG_ERROR":
      return "The Lambda endpoint is not configured correctly";
    case "LAMBDA_INPUT_ERROR":
      return "The request was not accepted";
    case "LAMBDA_POLICY_DENIED":
      return "The request is not allowed by policy";
    case "LAMBDA_ABORTED":
      return "Invocation was aborted";
    default:
      return "Lambda invocation failed; the function may or may not have run";
  }
}

function withoutDetails(response: LambdaInvokeResponse, report: Report): LambdaInvokeResponse {
  const { functionErrorDetails, ...rest } = response;
  if (functionErrorDetails) {
    report({ code: "LAMBDA_FUNCTION_ERROR", message: `Lambda function returned ${response.functionError}`, cause: functionErrorDetails });
  }
  return rest;
}

/** The reader rebuilds both from the chunk events; repeating them would send the stream twice more. */
function withoutStreamed(response: LambdaInvokeResponse): LambdaInvokeResponse {
  const { chunks: _chunks, text: _text, ...rest } = response;
  return rest;
}

function serialize(value: LambdaRemoteInvokeResponse | LambdaRemoteStreamEvent): string {
  try {
    return JSON.stringify(value);
  } catch {
    throw toLambdaError(new LambdaPackageError("The Lambda result could not be serialized to JSON"), "LAMBDA_PROVIDER_ERROR");
  }
}

function createReport(onError: LambdaRemoteHandlerOptions["onError"], request: Request): Report {
  return (error) => {
    try {
      if (onError) {
        const outcome: unknown = onError(error, request);
        // A failing reporter must not change the response or become an unhandled rejection.
        if (outcome instanceof Promise) {
          outcome.catch(() => {});
        }
      } else {
        console.error(`[@csbc-dev/lambda] ${error.code}: ${error.message}`, error.cause);
      }
    } catch {
      // Same.
    }
  };
}

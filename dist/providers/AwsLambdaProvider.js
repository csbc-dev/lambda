var __classPrivateFieldSet = (this && this.__classPrivateFieldSet) || function (receiver, state, value, kind, f) {
    if (kind === "m") throw new TypeError("Private method is not writable");
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
    return (kind === "a" ? f.call(receiver, value) : f ? f.value = value : state.set(receiver, value)), value;
};
var __classPrivateFieldGet = (this && this.__classPrivateFieldGet) || function (receiver, state, kind, f) {
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
    return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state.get(receiver);
};
var _AwsLambdaProvider_instances, _AwsLambdaProvider_invoker, _AwsLambdaProvider_streamInvoker, _AwsLambdaProvider_policy, _AwsLambdaProvider_client, _AwsLambdaProvider_sdkClient, _AwsLambdaProvider_normalizeOptions, _AwsLambdaProvider_invokeWithSdk, _AwsLambdaProvider_invokeStreamWithSdk;
import { InvokeCommand, InvokeWithResponseStreamCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { LambdaPackageError, toLambdaError } from "../raiseError.js";
import { clonePinPolicy, resolveFunctionName, resolveLogType, resolveQualifier } from "../pinPolicy.js";
export class AwsLambdaProvider {
    constructor(options = {}) {
        _AwsLambdaProvider_instances.add(this);
        // The provider applies its own policy, so a Core without one may leave the name to it.
        this.resolvesFunctionName = true;
        _AwsLambdaProvider_invoker.set(this, void 0);
        _AwsLambdaProvider_streamInvoker.set(this, void 0);
        // `null` when the provider owns no policy: the values of the Core in front pass as
        // they are.
        _AwsLambdaProvider_policy.set(this, void 0);
        _AwsLambdaProvider_client.set(this, void 0);
        // Lazily create the SDK client only when an SDK code path is actually hit.
        // An injected sdkClient is used as-is; otherwise the client stays null until
        // #client (the getter below) first needs it. This avoids constructing a
        // LambdaClient — which initializes the AWS credential provider chain — when
        // the provider is fully driven by injected invoker/streamInvoker (e.g. tests
        // or a custom transport), including the common "invoker only" case.
        __classPrivateFieldSet(this, _AwsLambdaProvider_client, options.sdkClient ?? null, "f");
        __classPrivateFieldSet(this, _AwsLambdaProvider_invoker, options.invoker ?? ((invokeOptions) => __classPrivateFieldGet(this, _AwsLambdaProvider_instances, "m", _AwsLambdaProvider_invokeWithSdk).call(this, invokeOptions)), "f");
        __classPrivateFieldSet(this, _AwsLambdaProvider_streamInvoker, options.streamInvoker ?? null, "f");
        __classPrivateFieldSet(this, _AwsLambdaProvider_policy, options.policy ? clonePinPolicy(options.policy) : null, "f");
    }
    async invoke(options) {
        const normalizedOptions = __classPrivateFieldGet(this, _AwsLambdaProvider_instances, "m", _AwsLambdaProvider_normalizeOptions).call(this, options);
        try {
            return await __classPrivateFieldGet(this, _AwsLambdaProvider_invoker, "f").call(this, normalizedOptions);
        }
        catch (error) {
            throw toLambdaError(error, "LAMBDA_PROVIDER_ERROR");
        }
    }
    async invokeStream(options, observer) {
        const normalizedOptions = __classPrivateFieldGet(this, _AwsLambdaProvider_instances, "m", _AwsLambdaProvider_normalizeOptions).call(this, {
            ...options,
            mode: "stream",
        });
        try {
            return __classPrivateFieldGet(this, _AwsLambdaProvider_streamInvoker, "f")
                ? await __classPrivateFieldGet(this, _AwsLambdaProvider_streamInvoker, "f").call(this, normalizedOptions, observer)
                : await __classPrivateFieldGet(this, _AwsLambdaProvider_instances, "m", _AwsLambdaProvider_invokeStreamWithSdk).call(this, normalizedOptions, observer);
        }
        catch (error) {
            throw toLambdaError(error, "LAMBDA_PROVIDER_ERROR");
        }
    }
}
_AwsLambdaProvider_invoker = new WeakMap(), _AwsLambdaProvider_streamInvoker = new WeakMap(), _AwsLambdaProvider_policy = new WeakMap(), _AwsLambdaProvider_client = new WeakMap(), _AwsLambdaProvider_instances = new WeakSet(), _AwsLambdaProvider_sdkClient = function _AwsLambdaProvider_sdkClient() {
    // The SDK would try three times by default. It retries when the connection drops
    // before the response, and by then the function may have run: one invoke() would
    // become up to three executions with nothing on the surface to show it.
    return (__classPrivateFieldSet(this, _AwsLambdaProvider_client, __classPrivateFieldGet(this, _AwsLambdaProvider_client, "f") ?? new LambdaClient({ maxAttempts: 1 }), "f"));
}, _AwsLambdaProvider_normalizeOptions = function _AwsLambdaProvider_normalizeOptions(options) {
    const functionName = resolveFunctionName(options.functionName, __classPrivateFieldGet(this, _AwsLambdaProvider_policy, "f") ?? {});
    const qualifier = resolveQualifier(options.qualifier ?? null, __classPrivateFieldGet(this, _AwsLambdaProvider_policy, "f"));
    const logType = resolveLogType(options.logType, __classPrivateFieldGet(this, _AwsLambdaProvider_policy, "f"));
    return {
        ...options,
        functionName,
        qualifier,
        logType,
    };
}, _AwsLambdaProvider_invokeWithSdk = async function _AwsLambdaProvider_invokeWithSdk(options) {
    const response = await __classPrivateFieldGet(this, _AwsLambdaProvider_instances, "m", _AwsLambdaProvider_sdkClient).call(this).send(new InvokeCommand({
        FunctionName: options.functionName,
        Payload: serializePayload(options.payload),
        Qualifier: options.qualifier ?? undefined,
        ClientContext: options.clientContext ?? undefined,
        LogType: options.logType,
    }), {
        abortSignal: options.signal,
    });
    return {
        result: parsePayload(response.Payload),
        statusCode: response.StatusCode ?? null,
        functionError: response.FunctionError ?? null,
        executedVersion: response.ExecutedVersion ?? null,
        requestId: response.$metadata.requestId ?? null,
        logResult: decodeLogResult(response.LogResult ?? null),
    };
}, _AwsLambdaProvider_invokeStreamWithSdk = async function _AwsLambdaProvider_invokeStreamWithSdk(options, observer) {
    const startedAt = now();
    const chunks = [];
    let text = "";
    let firstByteLatency = null;
    let functionError = null;
    let functionErrorDetails = null;
    let logResult = null;
    let aborted = false;
    let completed = false;
    // One decoder for the whole stream. Lambda cuts the payload at arbitrary bytes, so
    // a multi-byte character can span two chunks; decoding each chunk on its own would
    // turn both halves into U+FFFD and still report success.
    const decoder = new TextDecoder();
    let latencyReported = false;
    const emit = (chunk) => {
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
    const response = await __classPrivateFieldGet(this, _AwsLambdaProvider_instances, "m", _AwsLambdaProvider_sdkClient).call(this).send(new InvokeWithResponseStreamCommand({
        FunctionName: options.functionName,
        Payload: serializePayload(options.payload),
        Qualifier: options.qualifier ?? undefined,
        ClientContext: options.clientContext ?? undefined,
        LogType: options.logType,
    }), {
        abortSignal: options.signal,
    });
    for await (const event of response.EventStream ?? []) {
        if (options.signal?.aborted) {
            aborted = true;
            break;
        }
        if (event.PayloadChunk) {
            firstByteLatency ?? (firstByteLatency = now() - startedAt);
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
};
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
function serializePayload(payload) {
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
function parsePayload(payload) {
    if (!payload || payload.byteLength === 0) {
        return null;
    }
    return parseTextPayload(textDecoder.decode(payload));
}
function parseTextPayload(text) {
    if (!text) {
        return null;
    }
    try {
        return JSON.parse(text);
    }
    catch {
        return text;
    }
}
function decodeLogResult(logResult) {
    if (!logResult) {
        return null;
    }
    const nodeBuffer = Reflect.get(globalThis, "Buffer");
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
function now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
}
//# sourceMappingURL=AwsLambdaProvider.js.map
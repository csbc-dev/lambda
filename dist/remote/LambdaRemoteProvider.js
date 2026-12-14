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
var _LambdaRemoteProvider_instances, _LambdaRemoteProvider_url, _LambdaRemoteProvider_fetch, _LambdaRemoteProvider_headers, _LambdaRemoteProvider_post, _LambdaRemoteProvider_parseJsonResponse, _LambdaRemoteProvider_readStreamResponse;
import { toLambdaError } from "../raiseError.js";
export class LambdaRemoteProvider {
    constructor(options) {
        _LambdaRemoteProvider_instances.add(this);
        // The server owns the pin policy, so it can complete a request without a name.
        this.resolvesFunctionName = true;
        _LambdaRemoteProvider_url.set(this, void 0);
        _LambdaRemoteProvider_fetch.set(this, void 0);
        _LambdaRemoteProvider_headers.set(this, void 0);
        if (!options.url) {
            throw toLambdaError(new Error("Remote Lambda core URL is required"), "LAMBDA_CONFIG_ERROR");
        }
        __classPrivateFieldSet(this, _LambdaRemoteProvider_url, options.url, "f");
        __classPrivateFieldSet(this, _LambdaRemoteProvider_fetch, options.fetch ?? globalThis.fetch?.bind(globalThis), "f");
        __classPrivateFieldSet(this, _LambdaRemoteProvider_headers, options.headers ?? {}, "f");
        if (!__classPrivateFieldGet(this, _LambdaRemoteProvider_fetch, "f")) {
            throw toLambdaError(new Error("fetch is not available for LambdaRemoteProvider"), "LAMBDA_CONFIG_ERROR");
        }
    }
    async invoke(options) {
        const response = await __classPrivateFieldGet(this, _LambdaRemoteProvider_instances, "m", _LambdaRemoteProvider_post).call(this, options);
        return __classPrivateFieldGet(this, _LambdaRemoteProvider_instances, "m", _LambdaRemoteProvider_parseJsonResponse).call(this, response);
    }
    async invokeStream(options, observer) {
        const startedAt = now();
        const response = await __classPrivateFieldGet(this, _LambdaRemoteProvider_instances, "m", _LambdaRemoteProvider_post).call(this, { ...options, mode: "stream" });
        const contentType = response.headers.get("content-type") ?? "";
        if (response.body && isNdjson(contentType)) {
            return __classPrivateFieldGet(this, _LambdaRemoteProvider_instances, "m", _LambdaRemoteProvider_readStreamResponse).call(this, response.body, observer, startedAt, options.signal);
        }
        // Backward-compatible fallback: a server that returns one buffered JSON
        // response rather than the NDJSON stream. Replay the returned chunks after
        // completion so the observer still sees them. `firstByteLatency` here is the
        // server-measured value, not browser-perceived.
        const buffered = await __classPrivateFieldGet(this, _LambdaRemoteProvider_instances, "m", _LambdaRemoteProvider_parseJsonResponse).call(this, response);
        replayBufferedChunks(buffered, observer);
        return buffered;
    }
}
_LambdaRemoteProvider_url = new WeakMap(), _LambdaRemoteProvider_fetch = new WeakMap(), _LambdaRemoteProvider_headers = new WeakMap(), _LambdaRemoteProvider_instances = new WeakSet(), _LambdaRemoteProvider_post = async function _LambdaRemoteProvider_post(options) {
    const { signal, ...serializableOptions } = options;
    const body = {
        command: "invoke",
        options: serializableOptions,
    };
    // Normalize user headers through `Headers` so all three HeadersInit forms
    // (plain object, [k,v][] array, Headers instance) merge correctly — object
    // spread would silently drop the array/Headers forms, losing Authorization
    // etc. The request body is always JSON (and the response is JSON/NDJSON by
    // contract), so we pin content-type AFTER merging user headers: the fixed
    // value wins and a stray user content-type cannot break the wire format.
    const headers = new Headers(__classPrivateFieldGet(this, _LambdaRemoteProvider_headers, "f"));
    headers.set("content-type", "application/json");
    const response = await __classPrivateFieldGet(this, _LambdaRemoteProvider_fetch, "f").call(this, __classPrivateFieldGet(this, _LambdaRemoteProvider_url, "f"), {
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
}, _LambdaRemoteProvider_parseJsonResponse = async function _LambdaRemoteProvider_parseJsonResponse(response) {
    let payload;
    try {
        payload = await response.json();
    }
    catch (error) {
        throw toLambdaError(new Error(`Remote Lambda invoke returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`), "LAMBDA_PROVIDER_ERROR");
    }
    if (isRecord(payload) && payload.ok === true && isRecord(payload.response)) {
        return payload.response;
    }
    throw toWireError(payload)
        ?? toLambdaError(new Error("Remote Lambda invoke returned an unexpected response"), "LAMBDA_PROVIDER_ERROR");
}, _LambdaRemoteProvider_readStreamResponse = async function _LambdaRemoteProvider_readStreamResponse(body, observer, startedAt, signal) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    let text = "";
    let firstByteLatency = null;
    let buffer = "";
    let result;
    let failure;
    const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
            return;
        }
        let event;
        try {
            event = JSON.parse(trimmed);
        }
        catch (error) {
            throw toLambdaError(new Error(`Remote Lambda stream returned invalid NDJSON: ${error instanceof Error ? error.message : String(error)}`), "LAMBDA_PROVIDER_ERROR");
        }
        if (!isRecord(event)) {
            throw toLambdaError(new Error("Remote Lambda stream returned invalid NDJSON: not an event"), "LAMBDA_PROVIDER_ERROR");
        }
        if (event.type === "chunk") {
            // `firstByteLatency` is what this side waited for, network included (SPEC 7.2).
            // The event carries the server's own measurement, which is not that.
            const isFirst = chunks.length === 0;
            firstByteLatency ?? (firstByteLatency = now() - startedAt);
            chunks.push(event.chunk);
            text += event.textDelta ?? event.chunk;
            observer.onChunk({ chunk: event.chunk, textDelta: event.textDelta, firstByteLatency: isFirst ? firstByteLatency : undefined });
        }
        else if (event.type === "result") {
            result = event.response;
        }
        else if (event.type === "error") {
            failure = event.error;
        }
        // Any other type is ignored, so that a newer server can add event types.
    };
    // The first terminal event ends the invocation. Waiting for the connection to close
    // would leave the caller pending behind a proxy that keeps it open, and would let a
    // later event replace an outcome that was already complete.
    const isTerminated = () => result !== undefined || failure !== undefined;
    try {
        while (!isTerminated()) {
            // Stop reading and projecting as soon as the invocation is aborted.
            // fetch's own abort also rejects reader.read(), but checking the signal
            // explicitly guarantees we never emit a chunk after abort and frees the
            // reader promptly — symmetric with the AWS SDK stream path, which checks
            // `options.signal?.aborted` per event. The Core's #isCurrentInvocation
            // guard is a second line of defense, not the only one.
            if (signal?.aborted) {
                await reader.cancel().catch(() => { });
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
                    await reader.cancel().catch(() => { });
                    throw toLambdaError(new Error("Remote Lambda stream aborted"), "LAMBDA_ABORTED");
                }
                handleLine(buffer.slice(0, newlineIndex));
                buffer = buffer.slice(newlineIndex + 1);
                newlineIndex = buffer.indexOf("\n");
            }
        }
        if (isTerminated()) {
            void reader.cancel().catch(() => { });
        }
        else {
            buffer += decoder.decode();
            handleLine(buffer);
        }
    }
    catch (error) {
        await reader.cancel().catch(() => { });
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
};
async function readWireError(response) {
    try {
        return toWireError(await response.json());
    }
    catch {
        return null;
    }
}
function toWireError(payload) {
    if (!isRecord(payload) || payload.ok !== false || !isRecord(payload.error) || typeof payload.error.message !== "string") {
        return null;
    }
    return toLambdaError(payload.error, "LAMBDA_PROVIDER_ERROR");
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
}
function isNdjson(contentType) {
    return contentType.includes("ndjson") || contentType.includes("jsonl");
}
function replayBufferedChunks(response, observer) {
    (response.chunks ?? []).forEach((chunk, index) => {
        observer.onChunk({
            chunk,
            textDelta: chunk,
            firstByteLatency: index === 0 ? response.firstByteLatency : undefined,
        });
    });
}
//# sourceMappingURL=LambdaRemoteProvider.js.map
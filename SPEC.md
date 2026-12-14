# Lambda Component SPEC

This document is the contract of the `@csbc-dev/lambda` package. It was first written before the implementation; since then it is kept in step with the code, and where the two differ, one of them is a bug. How the points it used to leave open were found and decided is recorded in [docs/branch-ledger-v0.2.0.md](docs/branch-ledger-v0.2.0.md).

The package target is a declarative AWS Lambda invocation component built with CSBC and `wc-bindable-protocol`. The package is **remote-first**: invocation authority stays in a privileged runtime, while browser-side custom elements expose bindable state and commands.

## 1. Scope

This SPEC covers:

- the public component model
- Core and Shell responsibilities
- the parent and child tag relationship
- bindable state and command contracts
- transport and security invariants
- error, cancellation, and lifecycle expectations

This SPEC does not cover:

- exact file layout or build tooling
- AWS SDK implementation details
- packaging and release workflow
- job orchestration beyond direct Lambda invocation

## 2. Problem statement

The package should let application code invoke AWS Lambda functions declaratively without exposing AWS credentials or framework-specific async orchestration to the browser layer.

The design goals are:

1. keep invocation decisions in a remote Core
2. expose a stable bindable surface for framework adapters
3. support both buffered and streaming results without fragmenting the package into unrelated top-level tags
4. preserve a strict authorization boundary around `functionName` and `qualifier`

## 3. Quality priorities

The intended priority order is:

1. security of the invocation boundary
2. evolvability of the public bindable contract
3. transport flexibility
4. rendering efficiency for streaming output
5. implementation convenience

Design decisions in this document should be read through that ordering.

## 4. Architectural model

`@csbc-dev/lambda` is a **CSBC Case B1** package.

- The **Core** runs in a privileged runtime and owns all invocation decisions.
- The **parent Shell** is the browser-facing invocation surface.
- The **child Shell** is an optional projection of a specialized result mode, not an authority-bearing component.

The package therefore uses a **parent and child tag** model:

```html
<lambda-invoke mode="buffered"></lambda-invoke>

<lambda-invoke mode="stream">
  <lambda-stream></lambda-stream>
</lambda-invoke>
```

The parent tag is always the source of truth. Child tags never own invocation authority.

## 5. Component roles

### 5.1 Parent tag: `<lambda-invoke>`

`<lambda-invoke>` is the authoritative custom element for Lambda invocation.

It is responsible for:

- exposing the public input surface
- exposing common invocation state
- owning the remote Core proxy connection
- starting commands such as `invoke()` and `abort()`
- holding the active invocation mode
- enforcing the parent-child relationship for subordinate tags

The parent may support multiple result modes, but those modes do not change the rule that the parent owns inputs and commands.

### 5.2 Child tag: `<lambda-stream>`

`<lambda-stream>` is an optional specialized Shell attached to the nearest or explicitly targeted `<lambda-invoke>`.

It is responsible for:

- exposing streaming-specific output state
- coalescing high-frequency chunk updates to avoid render thrash
- projecting stream-oriented state from the same invocation authority already owned by the parent

It is not responsible for:

- choosing the Lambda function
- choosing the transport
- issuing `invoke()` directly against AWS
- carrying credentials
- owning common request lifecycle state

`<lambda-stream>` is therefore a **projection shell**, not a peer invocation tag.

## 6. Source of truth

The package must maintain a single source of truth for invocation state.

- Inputs live on the parent.
- Commands live on the parent.
- Common request metadata lives on the parent.
- Streaming projection state lives on the child.
- Business decisions always live in the Core.

The following state must not be duplicated as independently writable state across parent and child:

- `functionName`
- `qualifier`
- `payload`
- `loading` or `invoking`
- `error`
- request identifiers

Child components may mirror read-only derived values but must not become a second authority.

## 7. Public contract

### 7.1 Parent bindable surface

The initial public contract for `<lambda-invoke>` should be:

| Kind | Name | Notes |
|---|---|---|
| property | `invoking` | `true` while an invocation is active from the parent's perspective. This is the single liveness property; `loading` is intentionally **not** exposed (decided to avoid two bindable surfaces for the same state) |
| property | `result` | Buffered result payload for non-streaming mode |
| property | `error` | Normalized package-level error object or `null` |
| property | `duration` | End-to-end measured duration from the package perspective |
| property | `requestId` | Invocation-correlated identifier when available |
| property | `statusCode` | Lambda response status when available |
| property | `functionError` | Lambda function error indicator when available |
| property | `executedVersion` | Executed alias or version when available |
| property | `logResult` | Tail log data when explicitly requested and available |
| property | `mode` | Effective invocation mode, such as `buffered` or `stream` |
| input | `functionName` | Publicly settable only if the server-side Core policy allows it. May stay empty when the server pins the function (§14.2) |
| input | `payload` | Invocation payload (§7.3) |
| input | `qualifier` | Publicly settable only if the server-side Core policy allows it |
| input | `clientContext` | Optional metadata, in both modes (§7.3) |
| input | `logType` | `None` or `Tail`. `Tail` needs an opt-in on the server (§10.4) |
| input | `mode` | `buffered` or `stream`, for the next invocation. An invocation keeps the mode it started in |
| command | `invoke` | Starts an invocation asynchronously. Its promise never rejects: it resolves to the response, or to `undefined` when the invocation was refused, failed, was aborted, or was superseded |
| command | `abort` | Aborts local delivery and active forwarding where possible |
| command | `reset` | Clears local surfaced state |

The final set may be trimmed during implementation, but new surfaces should be added only with an explicit compatibility decision.

### 7.2 Child bindable surface

The initial public contract for `<lambda-stream>` should be:

| Kind | Name | Notes |
|---|---|---|
| property | `streaming` | `true` while stream chunks are still arriving |
| property | `chunks` | Ordered chunk list. A character that Lambda cut across two payload chunks is held back until it is complete, so the boundaries can differ from Lambda's by a few bytes |
| property | `text` | Accumulated text. The stream is read as UTF-8; binary streams are not supported |
| property | `done` | `true` once the stream has arrived in full. It stays `false` when the stream fails or is aborted — `streamError` reports those. A function error that Lambda reports at the end of the stream sets both |
| property | `firstByteLatency` | Time from the start of the invocation to the first streamed chunk, as measured by whichever runtime owns the live stream. With a real streaming transport (the default NDJSON remote transport, or a co-located Core) this is browser-/consumer-perceived first-byte; with a buffer-and-replay fallback transport it is the server-measured value replayed after completion, not browser-perceived. The property's meaning is contract-stable; its fidelity depends on the transport (see §9.2) |
| property | `streamError` | Streaming-specific projection error if the child exposes one |

The child should avoid re-exposing parent-owned fields unless they are clearly read-only projections.

### 7.3 Input values

- `payload` must be a JSON value. It crosses the network as JSON, so anything else arrives as whatever `JSON.stringify` makes of it (a `Uint8Array` becomes an object with numeric keys), and a value that cannot be serialized fails the invocation before it is sent.
- A string `payload` is sent to Lambda as it is, as an already serialized body: `"{\"a\":1}"` arrives as an object and `"123"` as a number. Wrap it with `JSON.stringify` to send a string.
- `clientContext` is passed to AWS unchanged, and AWS expects base64-encoded JSON of at most 3,583 bytes. The package neither encodes nor checks it.
- Assigning an input never fails and reports nothing. The policy judges the inputs at every `invoke()` (§14.2).

## 8. Parent-child connection contract

By default, `<lambda-stream>` attaches to the nearest ancestor `<lambda-invoke>`.

The package may additionally support explicit targeting, for example through `for` or `target`, but the semantics must be defined as an alternative connection mechanism, not a second source of truth.

If the child cannot find a valid parent:

- it must not invoke AWS directly
- it must enter a safe inert state
- it should publish a normal package error state rather than crashing the page

The attachment failure is surfaced **on the child only**, through the child's `streamError` projection with error code `LAMBDA_PARENT_REQUIRED`. The parent is intentionally not involved: a missing parent means there is no authoritative surface to carry the error, and the failure is local to the orphaned child. A child that later attaches to a valid parent re-syncs from the parent and clears this state. This is the single decided behavior; it is not surfaced on the parent or duplicated across both.

A child that loses its parent returns its projection to the initial state (`streaming: false`, no chunks) together with that error: it must not keep reporting a stream it can no longer see. The error event fires once, when the property already holds the error.

The child looks for its parent when it is connected to the document. The parent element must therefore be defined before the child, which is the order `bootstrapLambda()` uses. A child defined first stays in the `LAMBDA_PARENT_REQUIRED` state until it is connected again.

### 8.1 Multiple children on one parent

A single `<lambda-invoke>` may have more than one `<lambda-stream>` child. Because children are read-only projections, this is well-defined: every child independently subscribes to the parent's streaming events and mirrors the same parent-owned state. Children do not coordinate with each other, do not compete for authority, and cannot diverge from the parent. No child is privileged over the others.

### 8.2 Child detachment during an active stream

If a child is removed from the DOM while a stream is in flight, it must unsubscribe from the parent and stop projecting. This does not affect the invocation: the Core forwards state to the **parent**, which keeps accumulating chunks and terminal state regardless of whether any child is attached. A child re-attached later re-syncs from the parent's current state, so detaching and re-attaching mid-stream is safe and lossless from the parent's perspective. The child only ever loses the chunk-by-chunk projection it was disconnected for, not the parent's authoritative accumulation.

## 9. Invocation modes

The package distinguishes **result modes**, not separate authority-bearing top-level products.

### 9.1 Buffered mode

Buffered mode is the baseline.

- The parent invokes the remote Core.
- The Core returns a buffered result.
- The parent exposes `result`, `error`, `duration`, `requestId`, and related metadata.
- No child tag is required.

### 9.2 Stream mode

Stream mode is an extension of the same invocation family.

- The parent still owns inputs, commands, and common metadata.
- The child exposes the stream-oriented output surface.
- The Core chooses the transport strategy.
- The child must treat transport as an implementation detail.

Examples of acceptable transport strategies include:

- a server-proxied stream
- a direct browser stream against a presigned endpoint
- a buffer-and-replay fallback where a non-streaming server returns one response and the browser replays its chunks

The public contract must not depend on which one is selected.

The shipped baseline is a **server-proxied stream over NDJSON**: the remote handler emits one JSON event per line (`chunk` events terminated by a single `result` or `error` event), and the browser provider projects each chunk as it arrives. The browser provider falls back to buffer-and-replay when the endpoint returns a non-NDJSON JSON response. A presigned direct browser stream remains an allowed future optimization (see [ADR 0001](docs/adr/0001-stream-transport.md)). None of these change the bindable surface.

Rules of the NDJSON stream:

- The first terminal event ends the invocation. The reader does not wait for the connection to close, and ignores anything after that event.
- A stream that closes without a terminal event has failed, however much of it arrived. The same holds one hop earlier: a Lambda response stream that ends without `InvokeComplete` is a failure, not a short answer. What had arrived stays in `chunks` and `text`.
- A `result` that follows `chunk` events leaves out `chunks` and `text`, which the reader already has. Without `chunk` events (the provider does not stream) it carries them, and the reader replays them.
- The handler always ends the stream with a terminal event. A result that cannot be serialized to JSON ends it with an `error`.
- A reader ignores event types it does not know.
- There is no back-pressure. A chunk is forwarded when Lambda delivers it, so the server holds what a slow reader has not taken yet, up to Lambda's own response limit.

### 9.3 Async fire-and-forget mode

Async fire-and-forget invocation is not the primary shape of this package.

If later required, it should be treated as a separate orchestration problem and evaluated independently. It must not distort the core parent-child design for buffered and streaming invocation.

## 10. Security invariants

The following rules are mandatory.

### 10.1 Credentials never reach the browser

AWS credentials, SigV4 signing keys, and provider-specific secrets must remain in the privileged runtime.

### 10.2 Function pinning is the default safety posture

`functionName` and `qualifier` are security-sensitive inputs.

The server-side Core must support policy-based pinning so that clients cannot freely select any Lambda function reachable by the server's IAM role.

A safe deployment should default to one of these models:

- pinned `functionName` and optional pinned `qualifier`
- server-side allowlist with explicit validation

Unbounded client selection of arbitrary function names is not a safe default.

The server entry points therefore fail closed. `bootstrapLambdaServer()` and `createLambdaRemoteHandler()` refuse a Core whose policy does not say which functions may run — no policy, or a `pinnedFunctionName` that came out `undefined` or empty because an environment variable was not set. The policy must hold one of:

- `pinnedFunctionName`
- `allowedFunctionNames`
- `allowFunctionNameOverride: true`, which leaves the choice open on purpose

How the axes are read:

- An `allow…Override` flag opens an axis only when it is exactly `true`. Any other value, the string `"false"` included, leaves it closed.
- An omitted or blank `qualifier` is a choice too: AWS runs the unpublished `$LATEST` version for it. With `allowedQualifiers` it is judged as `"$LATEST"`, so it is denied unless the list contains that name or `pinnedQualifier` supplies a default.
- A policy that does not mention qualifiers — no `pinnedQualifier`, no `allowedQualifiers`, no `allowQualifierOverride: true` — permits the unqualified function alone. Naming another version or alias is denied with `LAMBDA_POLICY_DENIED`. It is not ignored, as a client-supplied `logType` is: ignoring it would run the unpublished code for a caller that asked for a published version.
- A policy is judged at every `invoke()`. A value that was set earlier and that the current policy excludes does not run.

A Core that was never given a policy forwards the inputs as they are, `qualifier` and `logType` included. That is the position of the browser-side Core: the server decides.

### 10.3 Payload is the intended caller-controlled input

In the general case, `payload` is the main user-controlled input surface. It must still be validated by the Core or provider layer according to deployment policy.

The remote handler is where a deployment does that: `validatePayload(payload, request)` runs after authentication and before any Core is chosen, and only `true` lets the payload through. The package itself sets no limit on the size of a request; the HTTP layer in front of the handler must.

The handler accepts only `application/json` requests (`415` otherwise). Browsers send other content types across sites without a preflight and with the user's cookies.

### 10.3.1 One request never uses another request's inputs

The handler hands the Core every input of a request. An input the request leaves out is empty for that invocation — `null`, `"buffered"`, or the policy's log type — and never the value that an earlier request left on a shared Core.

### 10.4 Log type is server-pinnable

`logType` is security-sensitive in the same way as `functionName` and `qualifier`. `Tail` returns the last 4 KB of the function execution log, which can expose runtime environment details that a browser caller should not necessarily be able to request.

The pin policy must therefore support `logType` on the same opt-in axis as function selection:

- the server may pin `logType`; a policy that does not mention it pins `None`
- without the explicit override flag, a client-supplied `logType` is ignored
- a deployment that genuinely needs client-selected tail logging opts in with `allowLogTypeOverride: true`

A safe deployment that surfaces tail logs to the browser should treat that as a deliberate choice, not a default.

## 11. Core responsibilities

The Core owns all decisions, including:

- validating inputs
- applying pinning and authorization policy
- selecting the invocation strategy
- selecting the transport strategy for stream mode
- starting and tracking invocations
- normalizing Lambda and transport errors
- capturing response metadata
- publishing bindable state transitions
- executing post-invocation hooks

The Core must remain the only component allowed to make business or security decisions.

## 12. Shell responsibilities

### 12.1 Parent Shell responsibilities

- DOM lifecycle
- attribute and property reflection
- Core proxy attachment
- command exposure
- common bindable state exposure
- child coordination

### 12.2 Child Shell responsibilities

- subscribing to the parent's invocation family
- projecting streaming output
- coalescing chunk updates for rendering efficiency
- surfacing child-local derived state

Neither Shell may own authorization policy.

## 13. Error contract

The package should expose a normalized package-level error shape rather than leaking raw AWS SDK errors directly as the public contract.

At minimum, errors should distinguish:

- configuration or precondition failures
- authorization or policy failures
- invocation transport failures
- Lambda service failures
- Lambda function failures
- local attachment failures such as a missing parent for `<lambda-stream>`

The codes:

| `error.code` | Meaning |
|---|---|
| `LAMBDA_CONFIG_ERROR` | No provider is attached, or the server is set up wrongly |
| `LAMBDA_INPUT_ERROR` | The request itself is wrong: no `functionName` where one is needed, a malformed request, a payload the server rejected |
| `LAMBDA_AUTH_ERROR` | The request was not authenticated |
| `LAMBDA_POLICY_DENIED` | The policy excludes `functionName` or `qualifier` |
| `LAMBDA_INVOKE_FAILED` | The connection to the endpoint failed or broke off, or the deadline passed |
| `LAMBDA_PROVIDER_ERROR` | The Lambda service refused or lost the invocation, or something other than the handler answered the request. In the second case the message names the HTTP status |
| `LAMBDA_FUNCTION_ERROR` | The function ran and reported an error. `result` holds its payload |
| `LAMBDA_ABORTED` | `abort()` was called |
| `LAMBDA_PARENT_REQUIRED` | A `<lambda-stream>` has no parent |

After `LAMBDA_INVOKE_FAILED` and `LAMBDA_PROVIDER_ERROR` the function may or may not have run: a response that was lost looks the same as a request that never arrived. Invoking again can run it a second time (§14.5).

The parent owns the common invocation error surface. The child may expose a streaming-specific projection error if needed, but must not create a second incompatible error taxonomy.

### 13.1 Error transport is mode-dependent, but the error code is not

How a remote error reaches the browser differs by result mode, but the normalized error code is the same authoritative classification in both:

- **Buffered mode** returns a single JSON body `{ ok: false, error }` with an HTTP status that mirrors the failure class: `504` for a passed deadline, `400` for input and policy, `499` when the client went away, `500` for any other failure of the invocation.
- **Stream mode** must commit an HTTP `200` and the NDJSON content type before the outcome is known (a stream header cannot be retracted once bytes flow). It therefore conveys failures **in band**, as the terminal `{"type":"error","error":...}` NDJSON event, not through the HTTP status.

A request that is turned away before any invocation starts gets the buffered answer in both modes, because no stream has begun: `405` for the method, `401` for authentication, `415` for the content type, `400` for a malformed request or a rejected payload, `409` when a shared Core is busy, `500` when a server-side hook or the Core factory fails.

In both modes the `error.code` carried on the wire is the normalized package code produced by the Core/handler (`LAMBDA_INVOKE_FAILED`, `LAMBDA_POLICY_DENIED`, etc.). The browser provider preserves that code verbatim — neither a terminal stream error nor the JSON body of a failed HTTP response is reclassified to `LAMBDA_PROVIDER_ERROR`. Consumers must read `error.code`, not the HTTP status, for error classification, so the same failure is classified identically regardless of mode. The HTTP status is a convenience, and the outcome of a started stream is never in it.

### 13.2 Only `{ code, message }` crosses the network boundary

The normalized error shape may carry a `cause` (the original throwable) for **server-side** diagnostics, but the privileged runtime must never serialize it to the browser. The remote handler emits only `{ code, message }` over the wire — for both the buffered JSON response and the NDJSON terminal `error` event. This upholds §10.1 and the §13 requirement that raw provider errors not become part of the public contract: AWS SDK errors are `Error` subclasses carrying enumerable internal fields (`$metadata`, `$fault`, `$response`, function ARN, region, request IDs) that JSON serialization would otherwise leak. `cause` is a server-log concern, not a wire field.

Dropping `cause` is not enough, because the sensitive part is often in the text: AWS writes the account ID, the role and the function ARN into `message`, and an application hook may name an internal host. So `message` crosses only when this package wrote it, or when a server author threw a `LambdaError`-shaped object (`{ code, message }` without a `cause`) to have the text shown. For any other error the browser receives a fixed sentence for the code.

What is withheld is not lost: the handler passes the original to `onError(error, request)`, with the original throwable on `error.cause`, and writes it to `console.error` when no `onError` is given. The same goes for `functionErrorDetails`, Lambda's description of a stream that failed after its first byte.

The payload of a function error is not an error text in this sense. It is the function's response, it reaches `result` in the browser, and for an unhandled exception it includes the stack trace. A function whose errors are sensitive must catch them itself.

## 14. Cancellation contract

`abort()` does not imply that an already accepted Lambda execution will stop on the AWS side.

The package contract should define `abort()` as:

- cancelling local forwarding where possible
- stopping local state updates for the active consumer where appropriate
- moving the surfaced UI state out of the active invocation state

The package must not imply cost-saving cancellation semantics that AWS Lambda does not actually provide.

Over the remote transport `abort()` closes the request, and the server-side invocation ends with it in both modes: the handler aborts the Core as soon as `request.signal` fires or the response body is cancelled, and a shared Core is free again even if its provider ignores the signal. This needs an HTTP adapter that passes the disconnect on (see the README). The handler ends only the invocation that belongs to that request.

### 14.1 `reset()` during an active invocation

`reset()` and `abort()` share the same cancellation core — both stop forwarding the active invocation and guarantee that a late-arriving provider result cannot overwrite newer surfaced state. They differ only in the state they leave behind:

- `abort()` moves the surface into an explicit aborted state: `error` (and `streamError` in stream mode) is set to a `LAMBDA_ABORTED` error.
- `reset()` clears the surface to its initial empty state: outputs return to `null` / empty and **no** error is set.

Calling `reset()` mid-invocation is therefore a silent cancel-and-clear. A result from the cancelled invocation that arrives afterward is discarded; it never overwrites the post-reset state. This is the single decided behavior — `reset()` is not a no-op during an active invocation, and late results do not win.

### 14.2 When outputs are cleared on a new `invoke()`

A new `invoke()` always supersedes any in-flight invocation: the prior call is aborted and can no longer win. Output state is cleared only once the new invocation actually starts.

The decided ordering is:

1. abort and supersede any in-flight invocation (its late result/finally can never win)
2. resolve security-sensitive inputs — `functionName` and `qualifier` pin policy — from what the caller asked for, including values assigned before this call
3. **if and only if** input resolution succeeds: clear the surfaced outputs, enter the `invoking` state, and run the invocation

A `invoke()` that is rejected at step 2 (a `LAMBDA_POLICY_DENIED`) surfaces only the policy error. It does **not** clear previously surfaced outputs (a prior successful `result`/`requestId` stays visible) and does **not** toggle `invoking`. This keeps a rejected, never-started invocation from destroying valid state, while still guaranteeing the prior in-flight call was superseded. Output clearing belongs to a started invocation, not a rejected one. The liveness of the superseded call does end with it: `invoking` and `streaming` are `false` afterwards.

A refused value stays assigned, and the next `invoke()` is refused again until it is replaced. The previously accepted value is never used in its place.

An empty `functionName` is refused with `LAMBDA_INPUT_ERROR` unless someone behind this Core decides the name: `LambdaRemoteProvider` (the server's policy) and `AwsLambdaProvider` (its own policy) both do.

**In remote mode the server's denial is not a step-2 rejection.** The browser-side Core owns no policy, so the invocation has started, and the outputs are cleared, when the request is sent. A denial that comes back surfaces `LAMBDA_POLICY_DENIED` on an empty surface. An application that wants to keep showing the previous result must hold on to it itself.

An invocation keeps the mode and the provider it started with. Changing `mode`, calling `setProvider()`, or clearing `remote-url` while it runs applies to the next one.

### 14.2.1 Calling commands from a listener

Every state change dispatches its event synchronously, and a listener may call `invoke()`, `abort()` or `reset()` from it — retrying from `lambda-invoke:error` is the ordinary case. From that moment the new operation owns the surfaced state, and the older one writes nothing more. An invocation that a listener ends before its provider was called does not reach the provider.

### 14.3 DOM disconnection does not abort

Removing `<lambda-invoke>` from the DOM does **not** abort an in-flight invocation. The Core, not the DOM lifecycle, owns invocation state; a transient detach/re-attach (common during framework re-renders) must not cancel work. Callers that want disconnection to cancel must call `abort()` (or `reset()`) explicitly. This mirrors the parent-owned accumulation model: a detached `<lambda-stream>` child stops projecting but the parent keeps accumulating (§8.2), and the same principle applies to the parent itself.

### 14.4 Deadline

The server ends an invocation that takes too long. The default is 15 minutes, the longest a Lambda function may run (`timeoutMs`), and 5 minutes on a shared Core, where one stuck invocation blocks every caller (`sharedCoreTimeoutMs`). Both must be a number of milliseconds from 1 to 2,147,483,647; anything else is a configuration error, because a timer would silently turn it into 1 ms. There is no way to ask for no deadline.

A passed deadline surfaces `LAMBDA_INVOKE_FAILED`. It ends the waiting, not the function, and the message says so.

The deadline covers the invocation. It does not cover `authenticate`, `validatePayload` or the Core factory, which belong to the application, and the browser side has no timer of its own: an application that cannot wait for the server's answer calls `abort()`.

### 14.5 No automatic retry

One `invoke()` sends one invocation. The bundled provider turns the AWS SDK's retries off, because the SDK also retries when the connection drops before the response, and by then the function may have run. A deployment that prefers retries passes its own `sdkClient`, and then its functions must be idempotent.

## 15. Post-invocation hook contract

The package may support a post-invocation hook such as `registerPostInvoke`.

Its purpose is to support server-side follow-up work such as:

- audit logging
- usage recording
- result caching
- billing and metering side effects
- retry observation

The hook context must distinguish between:

- fields the package can always know authoritatively
- fields that are available only when the invocation path or function response explicitly supplies them

A safe baseline context is:

```ts
type PostInvokeContext = {
  functionName: string;
  qualifier: string | null;
  requestId: string | null;
  duration: number | null;
  statusCode: number | null;
  functionError: string | null;
  mode: "buffered" | "stream";
  resultAvailable: boolean;
  error: unknown | null;
};
```

Fields such as billed duration, cold start, token usage, or business audit metadata should be treated as optional extensions rather than guaranteed base fields.

## 16. Performance expectations

Streaming output can produce high-frequency updates. The child Shell should therefore batch or coalesce updates before notifying the framework layer.

The coalescing policy must preserve:

- chunk order
- terminal completion visibility
- error visibility

The optimization must not change the semantic order of the underlying stream.

## 17. Compatibility and evolution

The public bindable contract should evolve conservatively.

- Adding a new property is a compatibility decision.
- Renaming or removing public properties, inputs, or commands is a breaking change.
- Changing whether a field lives on the parent or child is a breaking change.
- Switching streaming transport internals is not a breaking change if the public contract remains stable.

## 18. Non-goals

The package is not intended to be:

- a generic job orchestration framework
- a Step Functions state viewer
- a browser-side Lambda credential holder
- a direct substitute for arbitrary event-driven workflow systems

## 19. Implementation guidance

The implementation should begin with buffered mode on the parent tag, then add the streaming child once the parent contract is stable.

Recommended order:

1. implement `LambdaCore` and the parent `<lambda-invoke>` contract
2. fix the security model for `functionName` and `qualifier`
3. define the normalized error contract
4. add the `<lambda-stream>` projection shell
5. add optional streaming transport optimizations without changing the public contract

This ordering keeps the authority boundary stable before adding transport-specific optimizations.
import { getConfig } from "../config.js";
import { LambdaPackageError, toLambdaError } from "../raiseError.js";
import { LambdaCore } from "../core/LambdaCore.js";
import type { LambdaError } from "../types.js";
import type { LambdaInvoke } from "./LambdaInvoke.js";

const HTMLElementBase = (globalThis.HTMLElement ?? class extends EventTarget {}) as typeof HTMLElement;

const parentEvents = [
  "lambda-invoke:streaming-changed",
  "lambda-invoke:chunks-changed",
  "lambda-invoke:text-changed",
  "lambda-invoke:done-changed",
  "lambda-invoke:first-byte-latency-changed",
  "lambda-invoke:stream-error",
] as const;

export class LambdaStream extends HTMLElementBase {
  static wcBindable = {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      { name: "streaming", event: "lambda-stream:streaming-changed" },
      { name: "chunks", event: "lambda-stream:chunks-changed" },
      { name: "text", event: "lambda-stream:text-changed" },
      { name: "done", event: "lambda-stream:done-changed" },
      { name: "firstByteLatency", event: "lambda-stream:first-byte-latency-changed" },
      { name: "streamError", event: "lambda-stream:error" },
    ],
  } as const;

  #parent: LambdaInvoke | null = null;
  #streaming = false;
  #chunks: string[] = [];
  #text = "";
  #done = false;
  #firstByteLatency: number | null = null;
  #streamError: LambdaError | null = null;
  #syncQueued = false;
  #boundSync = () => this.#queueSyncFromParent();

  connectedCallback(): void {
    this.#attachToParent();
  }

  disconnectedCallback(): void {
    this.#detachFromParent();
  }

  get streaming(): boolean { return this.#streaming; }
  get chunks(): string[] { return [...this.#chunks]; }
  get text(): string { return this.#text; }
  get done(): boolean { return this.#done; }
  get firstByteLatency(): number | null { return this.#firstByteLatency; }
  get streamError(): LambdaError | null { return this.#streamError; }

  #attachToParent(): void {
    this.#detachFromParent();

    const tagName = getConfig().tagNames.lambdaInvoke;
    // The configured parent tag name is fed to closest() as a CSS selector. A
    // misconfigured name (empty, whitespace, or otherwise selector-invalid)
    // makes closest() throw a SyntaxError. Treat that exactly like "no valid
    // parent" instead of letting the exception escape connectedCallback and
    // break the page — the child enters the same safe inert LAMBDA_PARENT_REQUIRED
    // state (SPEC 8).
    let candidate: Element | null = null;
    try {
      candidate = this.closest(tagName);
    } catch {
      candidate = null;
    }

    if (!(candidate instanceof HTMLElement) || !isLambdaInvokeHost(candidate)) {
      // Drop what a former parent projected: an orphan that still says
      // `streaming: true` would wait for a stream it can no longer see.
      this.#setStreaming(false);
      this.#setChunks([]);
      this.#setText("");
      this.#setDone(false);
      this.#setFirstByteLatency(null);
      this.#setStreamError(toLambdaError(new LambdaPackageError("lambda-stream requires a parent lambda-invoke"), "LAMBDA_PARENT_REQUIRED"));
      return;
    }

    this.#parent = candidate as LambdaInvoke;

    for (const eventName of parentEvents) {
      this.#parent.addEventListener(eventName, this.#boundSync);
    }

    this.#syncFromParent();
  }

  #detachFromParent(): void {
    if (!this.#parent) {
      return;
    }

    for (const eventName of parentEvents) {
      this.#parent.removeEventListener(eventName, this.#boundSync);
    }

    this.#parent = null;
  }

  #syncFromParent(): void {
    if (!this.#parent) {
      return;
    }

    this.#setStreaming(this.#parent.streaming);
    this.#setChunks(this.#parent.chunks);
    this.#setText(this.#parent.text);
    this.#setDone(this.#parent.done);
    this.#setFirstByteLatency(this.#parent.firstByteLatency);
    this.#setStreamError(this.#parent.streamError);
  }

  #queueSyncFromParent(): void {
    if (this.#syncQueued) {
      return;
    }

    this.#syncQueued = true;
    queueMicrotask(() => {
      this.#syncQueued = false;
      this.#syncFromParent();
    });
  }

  #setStreaming(value: boolean): void {
    if (this.#streaming === value) {
      return;
    }

    this.#streaming = value;
    this.dispatchEvent(new CustomEvent("lambda-stream:streaming-changed", { detail: value, bubbles: true }));
  }

  #setChunks(value: string[]): void {
    if (stringArraysEqual(this.#chunks, value)) {
      return;
    }

    this.#chunks = [...value];
    this.dispatchEvent(new CustomEvent("lambda-stream:chunks-changed", { detail: this.chunks, bubbles: true }));
  }

  #setText(value: string): void {
    if (this.#text === value) {
      return;
    }

    this.#text = value;
    this.dispatchEvent(new CustomEvent("lambda-stream:text-changed", { detail: value, bubbles: true }));
  }

  #setDone(value: boolean): void {
    if (this.#done === value) {
      return;
    }

    this.#done = value;
    this.dispatchEvent(new CustomEvent("lambda-stream:done-changed", { detail: value, bubbles: true }));
  }

  #setFirstByteLatency(value: number | null): void {
    if (this.#firstByteLatency === value) {
      return;
    }

    this.#firstByteLatency = value;
    this.dispatchEvent(new CustomEvent("lambda-stream:first-byte-latency-changed", { detail: value, bubbles: true }));
  }

  #setStreamError(value: LambdaError | null): void {
    if (this.#streamError === value) {
      return;
    }

    this.#streamError = value;
    this.dispatchEvent(new CustomEvent("lambda-stream:error", { detail: value, bubbles: true }));
  }
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isLambdaInvokeHost(value: HTMLElement): value is LambdaInvoke {
  // Brand check: a genuine <lambda-invoke> host exposes a `core` getter backed by
  // a real LambdaCore instance. This is far stronger than ducktyping on method/
  // property shapes — it cannot be matched by an unrelated element that merely
  // happens to define `invoke`/`chunks`/`text` (relevant when the parent tag name
  // is reconfigured to something generic). The shape checks remain as a defensive
  // fallback for hosts that proxy `core`.
  const core = (value as Partial<LambdaInvoke>).core;
  if (core instanceof LambdaCore) {
    return true;
  }

  return typeof (value as Partial<LambdaInvoke>).invoke === "function"
    && Array.isArray((value as Partial<LambdaInvoke>).chunks)
    && typeof (value as Partial<LambdaInvoke>).text === "string";
}
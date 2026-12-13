// Loaded before React and Radix so older macOS WKWebView (10.13+) and WebKitGTK runtimes
// have the ES2018-ES2022, ResizeObserver, and AbortController APIs expected by the UI and charts.
import "core-js/es/object/from-entries.js";
import "core-js/es/object/has-own.js";
import "core-js/es/promise/all-settled.js";
import "core-js/es/promise/finally.js";
import "core-js/es/array/flat-map.js";
import "core-js/es/array/flat.js";
import "core-js/es/array/at.js";
import "core-js/es/string/replace-all.js";
import "core-js/web/queue-microtask.js";
import ResizeObserverFallback from "resize-observer-polyfill";

export function installLegacyWebkitShims(target: Record<string, unknown>) {
  if (!target.ResizeObserver) {
    target.ResizeObserver = ResizeObserverFallback;
  }
  if (!target.globalThis) {
    Object.defineProperty(target, "globalThis", {
      value: target,
      writable: true,
      configurable: true,
    });
  }
  // AbortController / AbortSignal shipped in Safari 12.1 (macOS 10.14.4).
  // Radix / floating-ui (`signal instanceof AbortSignal`) and Recharts / RTK (`new AbortController`)
  // require both globals on macOS 10.13 (Safari 11.1).
  if (!target.AbortSignal || !target.AbortController) {
    type AbortListener =
      | ((event: Event) => void)
      | { handleEvent(event: Event): void };

    class FallbackAbortSignal {
      aborted = false;
      reason: unknown = undefined;
      onabort: ((event: Event) => void) | null = null;
      private readonly _listeners = new Set<AbortListener>();

      addEventListener(type: string, listener: AbortListener | null) {
        if (type === "abort" && listener) {
          this._listeners.add(listener);
        }
      }

      removeEventListener(type: string, listener: AbortListener | null) {
        if (type === "abort" && listener) {
          this._listeners.delete(listener);
        }
      }

      dispatchEvent(event: Event) {
        if (event.type !== "abort") return true;
        if (typeof this.onabort === "function") {
          this.onabort(event);
        }
        for (const listener of Array.from(this._listeners)) {
          if (typeof listener === "function") {
            listener(event);
          } else if (listener && typeof listener.handleEvent === "function") {
            listener.handleEvent(event);
          }
        }
        return true;
      }

      throwIfAborted() {
        if (this.aborted) {
          throw this.reason;
        }
      }

      static abort(reason?: unknown) {
        const signal = new FallbackAbortSignal();
        signal._triggerAbort(reason);
        return signal;
      }

      _triggerAbort(reason?: unknown) {
        if (this.aborted) return;
        this.aborted = true;
        if (reason !== undefined) {
          this.reason = reason;
        } else {
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          this.reason = err;
        }
        const event =
          typeof Event === "function"
            ? new Event("abort")
            : ({ type: "abort" } as Event);
        this.dispatchEvent(event);
      }
    }

    class FallbackAbortController {
      readonly signal = new FallbackAbortSignal();

      abort(reason?: unknown) {
        this.signal._triggerAbort(reason);
      }
    }

    if (!target.AbortSignal) {
      target.AbortSignal = FallbackAbortSignal;
    }
    if (!target.AbortController) {
      target.AbortController = FallbackAbortController;
    }
  }
}

if (typeof window !== "undefined") {
  installLegacyWebkitShims(window as unknown as Record<string, unknown>);
}

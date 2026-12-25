import {
  bindMessagePortFetch,
  createMessagePortFetch,
  type PortableMessagePort,
  type ServerFetch,
} from "../core/message-port";
import type {
  ElectronIpcInvokeEvent,
  ElectronIpcSenderValidator,
} from "@foxworth/boundary/electron/ipc";

function watchPortClose(port: ElectronMessagePortLike, cleanup: () => void) {
  if (port instanceof EventTarget) {
    port.addEventListener("close", cleanup);
    return () => port.removeEventListener("close", cleanup);
  }
  // Electron MessagePortMain emits close through EventEmitter.
  const emitter = port as unknown as {
    on?(kind: "close", callback: () => void): void;
    off?(kind: "close", callback: () => void): void;
    removeListener?(kind: "close", callback: () => void): void;
  };
  emitter.on?.("close", cleanup);
  return () => (emitter.off ?? emitter.removeListener)?.call(emitter, "close", cleanup);
}

/** Structural subset of Electron's `MessagePortMain` (EventEmitter) or Web `MessagePort`. */
export type ElectronMessagePortLike = Readonly<{
  postMessage(message: unknown): void;
  start?: () => void;
  close?: () => void;
  on?: (type: "message", listener: (event: { readonly data: unknown }) => void) => void;
  off?: (type: "message", listener: (event: { readonly data: unknown }) => void) => void;
  removeListener?: (type: "message", listener: (event: { readonly data: unknown }) => void) => void;
  addEventListener?: (type: "message", listener: (event: { readonly data: unknown }) => void) => void;
  removeEventListener?: (type: "message", listener: (event: { readonly data: unknown }) => void) => void;
}>;

export type ElectronMessagePortEvent = ElectronIpcInvokeEvent &
  Readonly<{
    readonly ports: readonly ElectronMessagePortLike[];
  }>;

export type ElectronIpcPortReceiver = Readonly<{
  on(
    channel: string,
    listener: (event: ElectronMessagePortEvent) => void,
  ): void;
  off?(
    channel: string,
    listener: (event: ElectronMessagePortEvent) => void,
  ): void;
  removeListener?(
    channel: string,
    listener: (event: ElectronMessagePortEvent) => void,
  ): void;
}>;

export type ElectronMessagePortBridgeOptions = Readonly<{
  /** Must validate exact WebContents + mainFrame + URL (e.g. `allowElectronSender`). */
  validateSender: ElectronIpcSenderValidator;
  /** Optional per-request guard after port attachment. */
  validateRequest?: (request: Request, event: ElectronMessagePortEvent) => boolean | Promise<boolean>;
  /** Optional lifecycle hook fired after a validated sender attaches its port. */
  onPortConnected?: (event: ElectronMessagePortEvent) => void;
  /** Optional hook fired when an untrusted sender's port handoff is rejected. */
  onSenderRejected?: (event: ElectronMessagePortEvent) => void;
}>;

export type ElectronMessagePortBridge = Readonly<{
  readonly channel: string;
  readonly activePorts: number;
  dispose(): void;
}>;

export function ipcMessagePortChannel(channel: string): string {
  if (!channel.trim()) {
    throw new TypeError("@foxworth/boundary/harness/electron: IPC channel must be non-empty");
  }
  return `${channel}:port`;
}

/**
 * Adapt either an Electron main-process `MessagePortMain` (`.on`/`.off`) or a
 * standard Web/Node `MessagePort` (`.addEventListener`) into `PortableMessagePort`.
 */
export function adaptElectronMessagePort(
  port: ElectronMessagePortLike,
): PortableMessagePort {
  if (
    typeof port.addEventListener === "function" &&
    typeof port.removeEventListener === "function"
  ) {
    return {
      postMessage: (message) => port.postMessage(message),
      addEventListener: (type, listener) => port.addEventListener!(type, listener),
      removeEventListener: (type, listener) => port.removeEventListener!(type, listener),
      ...(port.start ? { start: () => port.start!() } : {}),
    };
  }
  if (typeof port.on === "function") {
    const remove = port.off ?? port.removeListener;
    return {
      postMessage: (message) => port.postMessage(message),
      addEventListener: (type, listener) => port.on!(type, listener),
      removeEventListener: (type, listener) => {
        remove?.call(port, type, listener);
      },
      ...(port.start ? { start: () => port.start!() } : {}),
    };
  }
  throw new TypeError(
    "@foxworth/boundary/harness/electron: port must implement addEventListener or on('message', ...)",
  );
}

/**
 * Main-process single-`MessagePort` binder over one `ServerFetch`. Validates
 * every sender via `options.validateSender` (e.g. `allowElectronSender`) before
 * attaching the port, and re-checks sender liveness on every request.
 */
export function installElectronMessagePortBridge(
  ipc: ElectronIpcPortReceiver,
  serverFetch: ServerFetch,
  channel: string,
  options: ElectronMessagePortBridgeOptions,
): ElectronMessagePortBridge {
  const portChannel = ipcMessagePortChannel(channel);
  const active = new Set<() => void>();
  let disposed = false;

  const listener = (event: ElectronMessagePortEvent) => {
    void (async () => {
      const port = event.ports?.[0];
      if (!port) return;

      let allowed = false;
      try {
        allowed = (await options.validateSender(event)) === true;
      } catch {
        allowed = false;
      }

      if (!allowed || disposed) {
        try {
          port.close?.();
        } catch {
          // Ignore close errors on rejected ports.
        }
        options.onSenderRejected?.(event);
        return;
      }

      const adapted = adaptElectronMessagePort(port);
      const unbind = bindMessagePortFetch(adapted, serverFetch, {
        validateRequest: async (request) => {
          if ((await options.validateSender(event)) !== true) return false;
          if (options.validateRequest) {
            return (await options.validateRequest(request, event)) === true;
          }
          return true;
        },
      });

      const cleanup = () => {
        if (!active.delete(cleanup)) return;
        detachClose();
        unbind();
        try {
          port.close?.();
        } catch {
          // Port may already be closed.
        }
      };
      const detachClose = watchPortClose(port, cleanup);
      active.add(cleanup);
      options.onPortConnected?.(event);
    })();
  };

  ipc.on(portChannel, listener);

  return Object.freeze({
    channel: portChannel,
    get activePorts() {
      return active.size;
    },
    dispose() {
      disposed = true;
      const remove = ipc.off ?? ipc.removeListener;
      remove?.call(ipc, portChannel, listener);
      for (const cleanup of Array.from(active)) cleanup();
    },
  });
}

export type ElectronIpcPostMessage = (
  channel: string,
  message: unknown,
  transfer?: readonly unknown[],
) => void;

/**
 * Preload/renderer helper that creates a `MessageChannel`, transfers one port
 * to main via `ipcRenderer.postMessage`, and returns a `ServerFetch` ready for
 * `createHarnessClient`.
 */
export function connectElectronMessagePortFetch(
  postMessage: ElectronIpcPostMessage,
  options: Readonly<{
    channel: string;
    baseUrl?: string;
    timeoutMs?: number;
  }>,
): Readonly<{ fetch: ServerFetch; dispose: () => void }> {
  const portChannel = ipcMessagePortChannel(options.channel);
  const pair = new MessageChannel();
  const bridge = createMessagePortFetch(pair.port1, {
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
  });
  postMessage(portChannel, null, [pair.port2]);
  return Object.freeze({
    fetch: bridge.fetch,
    dispose() {
      bridge.dispose();
      pair.port1.close();
      pair.port2.close();
    },
  });
}

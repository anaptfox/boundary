import { describe, expect, it, vi } from "vitest";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { allowElectronSender } from "@foxworth/boundary/electron";
import {
  adaptElectronMessagePort,
  connectElectronMessagePortFetch,
  installElectronMessagePortBridge,
  ipcMessagePortChannel,
  type ElectronIpcPortReceiver,
  type ElectronMessagePortEvent,
  type ElectronMessagePortLike,
} from "../../../packages/harness/electron/index";
import {
  bindMessagePortFetch,
  createMessagePortFetch,
  createHarnessClient,
  createHarnessServer,
  trustedLocalAccess,
} from "../../../packages/harness/core/index";
import { fakeElectron } from "./helpers/electron";

const ping = defineInteraction({
  id: "desktop.ping",
  input: b.object({ msg: b.string() }),
  output: b.object({ reply: b.string() }),
  reads: [],
  changes: [],
});

function createFakeIpcReceiver() {
  const listeners = new Map<string, Set<(event: ElectronMessagePortEvent) => void>>();
  const ipc: ElectronIpcPortReceiver = {
    on(channel, listener) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
    },
    off(channel, listener) {
      listeners.get(channel)?.delete(listener);
    },
  };
  return {
    ipc,
    emit(channel: string, event: ElectronMessagePortEvent) {
      for (const fn of listeners.get(channel) ?? []) fn(event);
    },
  };
}

describe("Electron single-MessagePort sender-validated binder (@foxworth/boundary/electron)", () => {
  it("validates sender with allowElectronSender, serves HarnessClient RPCs, and re-validates on sender destruction", async () => {
    const host = createHost(
      { ping },
      {
        installationId: "installation:electron:port",
        realizationVersion: "1",
        handlers: { ping: (input) => ({ reply: `pong:${input.msg}` }) },
        callers: { main: { direct: ["ping"], admit: () => true } },
      },
    );
    const harness = createHarnessServer({
      app: "desktop-app",
      version: "1.0.0",
      binding: host.bindings.main,
      access: trustedLocalAccess("desktop-owner"),
      context: () => undefined,
    });

    const trusted = fakeElectron();
    const untrusted = fakeElectron();
    const { ipc, emit } = createFakeIpcReceiver();
    const rejectedSpy = vi.fn();
    const connectedSpy = vi.fn();

    const bridge = installElectronMessagePortBridge(ipc, harness.fetch, "studio", {
      validateSender: allowElectronSender({
        sender: trusted.event.sender,
        frame: trusted.event.senderFrame!,
        url: trusted.event.senderFrame!.url,
      }),
      onPortConnected: connectedSpy,
      onSenderRejected: rejectedSpy,
    });

    expect(bridge.channel).toBe(ipcMessagePortChannel("studio"));

    // 1. Untrusted sender's transferred port is immediately rejected and closed.
    const spoofClosed = vi.fn();
    const spoofPort: ElectronMessagePortLike = {
      postMessage: vi.fn(),
      on: vi.fn(),
      close: spoofClosed,
    };
    emit(bridge.channel, {
      ...untrusted.event,
      ports: [spoofPort],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rejectedSpy).toHaveBeenCalledTimes(1);
    expect(spoofClosed).toHaveBeenCalledTimes(1);
    expect(bridge.activePorts).toBe(0);

    // 2. Trusted sender connects via connectElectronMessagePortFetch and invokes RPCs.
    const renderer = connectElectronMessagePortFetch(
      (channel, _msg, transfer) => {
        emit(channel, {
          ...trusted.event,
          ports: (transfer ?? []) as ElectronMessagePortLike[],
        });
      },
      { channel: "studio" },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(connectedSpy).toHaveBeenCalledTimes(1);
    expect(bridge.activePorts).toBe(1);

    const client = createHarnessClient({
      app: "desktop-app",
      fetch: renderer.fetch,
    });
    const res = await client.invoke<{ reply: string }>("desktop.ping", { msg: "hello" });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toEqual({ reply: "pong:hello" });

    // 3. Once sender WebContents is destroyed, further requests on the open port return 403.
    trusted.event.sender.isDestroyed = () => true;
    const afterDestroy = await renderer.fetch(new Request("http://harness.local/health"));
    expect(afterDestroy.status).toBe(403);

    renderer.dispose();
    bridge.dispose();
    expect(bridge.activePorts).toBe(0);
  });

  it("adapts EventEmitter-style MessagePortMain (.on/.off) cleanly", () => {
    const handlers = new Set<(event: { readonly data: unknown }) => void>();
    const mainPort: ElectronMessagePortLike = {
      postMessage: vi.fn(),
      on: (_type, fn) => handlers.add(fn),
      off: (_type, fn) => handlers.delete(fn),
      start: vi.fn(),
    };
    const adapted = adaptElectronMessagePort(mainPort);
    const fn = vi.fn();
    adapted.addEventListener("message", fn);
    expect(handlers.size).toBe(1);
    adapted.removeEventListener("message", fn);
    expect(handlers.size).toBe(0);
  });
});

it("rejects open SSE and cancels outstanding finite calls on abort and disposal", async () => {
  const pair = new MessageChannel();
  const cancelled = vi.fn();
  const started: Request[] = [];
  const unbind = bindMessagePortFetch(pair.port1, async request => {
    if (request.url.endsWith("/events")) {
      return new Response(new ReadableStream({ cancel: cancelled }), { headers: { "content-type": "text/event-stream" } });
    }
    started.push(request);
    return new Promise<Response>(resolve => request.signal.addEventListener("abort", () => resolve(new Response())));
  });
  const port = createMessagePortFetch(pair.port2);
  try {
    const unsupported = await port.fetch(new Request("http://test/events"));
    expect(unsupported.status).toBe(501);
    expect(cancelled).toHaveBeenCalledOnce();
    for (const dispose of [false, true]) {
      const controller = new AbortController();
      const wait = port.fetch(new Request("http://test/wait", { signal: controller.signal }));
      await vi.waitFor(() => expect(started).toHaveLength(dispose ? 2 : 1));
      if (dispose) port.dispose();
      else controller.abort();
      await expect(wait).rejects.toThrow();
      await vi.waitFor(() => expect(started.at(-1)?.signal.aborted).toBe(true));
    }
    await expect(port.fetch(new Request("http://test/wait"))).rejects.toThrow("disposed");
  } finally {
    unbind();
    port.dispose();
    pair.port1.close();
    pair.port2.close();
  }
});

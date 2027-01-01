/**
 * What {@link Ax25Listener} does around a dial that is abandoned, a link that
 * drops during an XID exchange, and FRMRs that are or are not about our XID.
 * Mirrors packet.net's `Ax25ListenerDisconnectWhileDiallingTests`,
 * `Ax25ListenerHeldInputsConnectTests`, `Ax25ListenerAbandonedDialXidTests`,
 * `Ax25ListenerXidGuardTests` and `Ax25ListenerDataBeforeConfirmTests`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Callsign } from "../src/callsign.js";
import { type Ax25Frame, classify, frmr, isCommand, sabme, ua, xid } from "../src/frame.js";
import { Ax25Listener, type Ax25ListenerOptions, type Ax25ListenerSession } from "../src/listener.js";
import { encodeXid } from "../src/xid.js";
import { LoopbackTransport } from "./listener-test-support.js";

const Local = Callsign.parse("M0LTE");
const Peer = Callsign.parse("G7XYZ-7");
const T1 = 1000;

const toUs = { destination: Local, source: Peer };
const uaFrame = (): Ax25Frame => ua({ ...toUs, finalBit: true });
const xidResponse = (windowSizeRx: number): Ax25Frame =>
  xid({ ...toUs, info: encodeXid({ windowSizeRx }), isCommand: false, pollFinal: true });

function kinds(transport: LoopbackTransport): string[] {
  return Array.from({ length: transport.sentFrames.count }, (_, i) =>
    classify(transport.decodedSent(i)),
  );
}

async function started(options: Partial<Ax25ListenerOptions> = {}) {
  vi.useFakeTimers();
  const transport = new LoopbackTransport();
  let session: Ax25ListenerSession | undefined;
  const listener = new Ax25Listener(transport, {
    myCall: Local,
    t1Ms: T1,
    n2: 3,
    preConnectXidNegotiatesSrej: false,
    configureSession: (s) => {
      session = s;
    },
    ...options,
  });
  await listener.start();
  return { transport, listener, session: () => session! };
}

/** Let promise continuations run without moving the clock. */
const tick = () => vi.advanceTimersByTimeAsync(0);

afterEach(() => vi.useRealTimers());

describe.each([false, true])("a disconnect asked for while dialling (mod-128: %s)", (extended) => {
  it("is acted on when the dial succeeds, with no XID ahead of the DISC or after it", async () => {
    const { transport, listener, session } = await started();
    const dial = listener.connect(Peer, extended);
    const down = session().disconnect();
    transport.injectInbound(uaFrame());
    await dial;
    expect(session().state).toBe("AwaitingRelease");
    transport.injectInbound(uaFrame());
    await down;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(kinds(transport)).toEqual([extended ? "SABME" : "SABM", "DISC"]);
    await listener.dispose();
  });

  it("resolves when the dial fails", async () => {
    const { transport, listener, session } = await started({ n2: 1 });
    const dial = listener.connect(Peer, extended).then(
      () => "up",
      () => "failed",
    );
    const down = session().disconnect();
    await vi.advanceTimersByTimeAsync(10 * T1);
    await down;
    expect(await dial).toBe("failed");
    expect(kinds(transport)).not.toContain("DISC");
    await listener.dispose();
  });
});

describe("a dial while an earlier one is settling", () => {
  it("waits for the held disconnect and the release, then dials afresh", async () => {
    const { transport, listener, session } = await started();
    const first = listener.connect(Peer, false);
    void session().disconnect();
    let secondUp = false;
    const second = listener.connect(Peer, false).then((s) => {
      secondUp = true;
      return s;
    });
    transport.injectInbound(uaFrame()); // the first dial comes up and goes down
    await first;
    await tick();
    expect(kinds(transport)).toEqual(["SABM", "DISC"]);
    expect(secondUp).toBe(false);

    transport.injectInbound(uaFrame()); // the release
    await tick();
    expect(kinds(transport)).toEqual(["SABM", "DISC", "SABM"]);
    expect(secondUp).toBe(false);

    transport.injectInbound(uaFrame());
    expect((await second).state).toBe("Connected");
    await listener.dispose();
  });

  it("fails promptly when the listener is disposed", async () => {
    const { listener, session } = await started();
    void listener.connect(Peer, false).catch(() => {});
    void session().disconnect();
    const second = listener.connect(Peer, false);
    const outcome = expect(second).rejects.toThrow(/session was dropped/);
    await listener.dispose();
    await outcome;
  });

  it("fails promptly when the session is evicted", async () => {
    const { listener, session } = await started({ maxCachedPeers: 1 });
    void listener.connect(Peer, false).catch(() => {});
    void session().disconnect();
    const outcome = expect(listener.connect(Peer, false)).rejects.toThrow(/session was dropped/);
    void listener.connect("G0AAA", false).catch(() => {});
    await outcome;
    await listener.dispose();
  });

  it("gives up after its budget if nothing ever settles", async () => {
    const { listener, session } = await started();
    void listener.connect(Peer, false).catch(() => {});
    void session().disconnect();
    await listener.stop(); // timers off: the first dial will never settle
    (listener as unknown as { startedFlag: boolean }).startedFlag = true;
    const outcome = expect(listener.connect(Peer, false)).rejects.toThrow(/waiting for an earlier link to settle/);
    await vi.advanceTimersByTimeAsync(4 * (2 * T1 + 125 * 3) + 10);
    await outcome;
    await listener.dispose();
  });
});

describe("the XID exchange and the link", () => {
  async function negotiating() {
    const rig = await started();
    const dial = rig.listener.connect(Peer, true);
    rig.transport.injectInbound(uaFrame());
    await dial;
    expect(kinds(rig.transport)).toEqual(["SABME", "XID"]);
    return rig;
  }

  it("a link that goes down stops it, and a late response changes nothing", async () => {
    const { transport, listener, session } = await negotiating();
    void session().disconnect();
    transport.injectInbound(uaFrame());
    expect(session().state).toBe("Disconnected");
    const k = session().context.k;
    transport.injectInbound(xidResponse(2));
    expect(session().context.k).toBe(k);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(kinds(transport).filter((c) => c === "XID")).toHaveLength(1);
    await listener.dispose();
  });

  it("stopping the listener stops it", async () => {
    const { transport, listener } = await negotiating();
    await listener.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(kinds(transport)).toEqual(["SABME", "XID"]);
    await listener.dispose();
  });

  it("a reset keeps the exchange, and the UA does not start a second one", async () => {
    const { transport, listener, session } = await negotiating();
    transport.injectInbound(frmr({ ...toUs, info: Uint8Array.from([0x00, 0x00, 0x01]) }));
    expect(session().state).toBe("AwaitingV22Connection");
    transport.injectInbound(uaFrame());
    expect(session().state).toBe("Connected");
    transport.injectInbound(xidResponse(2));
    expect(session().context.k).toBe(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(kinds(transport).filter((c) => c === "XID")).toHaveLength(1);
    await listener.dispose();
  });

  it("a FRMR of the XID installs version 2.0 and leaves the link up", async () => {
    const { transport, listener, session } = await negotiating();
    transport.injectInbound(frmr({ ...toUs, info: Uint8Array.from([0xbf, 0x00, 0x01]) }));
    expect(session().state).toBe("Connected");
    expect(session().context).toMatchObject({ isExtended: false, k: 7 });
    await listener.dispose();
  });

  it("an inbound XID command with P=0 is not answered", async () => {
    const { transport, listener } = await started();
    transport.injectInbound(sabme(toUs));
    const command = (pollFinal: boolean) =>
      xid({ ...toUs, info: encodeXid({ windowSizeRx: 4 }), isCommand: true, pollFinal });
    transport.injectInbound(command(false));
    expect(kinds(transport)).toEqual(["UA"]);
    transport.injectInbound(command(true));
    expect(kinds(transport)).toEqual(["UA", "XID"]);
    expect(isCommand(transport.decodedSent(1))).toBe(false);
    await listener.dispose();
  });

  it("a second pre-connect probe joins the one already running", async () => {
    const { transport, listener } = await started({ preConnectXidNegotiatesSrej: true });
    const first = listener.connect(Peer, false);
    const second = listener.connect(Peer, false);
    await tick();
    expect(kinds(transport)).toEqual(["XID"]);
    transport.injectInbound(xidResponse(2));
    await vi.advanceTimersByTimeAsync(50);
    expect(kinds(transport).filter((c) => c === "XID")).toHaveLength(1);
    transport.injectInbound(uaFrame());
    await Promise.all([first, second]);
    await listener.dispose();
  });
});

it("write() and sendData() from the connect confirm are sent once the link is up", async () => {
  const { transport, listener, session } = await started();
  listener.onSessionAccepted((s) => {
    void s.write(Uint8Array.from([1]));
    listener.sendData(s, Uint8Array.from([2]));
  });
  const dial = listener.connect(Peer, false);
  transport.injectInbound(uaFrame());
  await dial;
  expect(session().state).toBe("Connected");
  expect(kinds(transport)).toEqual(["SABM", "I", "I"]);
  await listener.dispose();
});

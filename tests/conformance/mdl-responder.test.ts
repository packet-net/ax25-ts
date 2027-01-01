import { describe, expect, it } from "vitest";
import { type Ax25Frame, classify, frmr, isCommand, pollFinal, xid } from "../../src/frame.js";
import { Ax25ManagementDataLink } from "../../src/sdl/management-data-link.js";
import {
  type Ax25SessionQuirks,
  defaultSessionQuirks,
} from "../../src/sdl/session-quirks.js";
import { createSessionContext } from "../../src/sdl/session-context.js";
import { applyNegotiated } from "../../src/sdl/xid-negotiator.js";
import { encodeXid, tryParseXid } from "../../src/xid.js";
import { type Endpoint, TwoStationHarness } from "./two-station-harness.js";

/**
 * Figures C5.1 and C5.2 of AX.25 2.3 run from the tables: the XID command built
 * box by box, the responder, what Negotiating saves, and the four open figure
 * defects each behind a quirk. Mirrors packet.net's `MdlXidResponderTests` and
 * the later part of `MdlXidNegotiationConformanceTests`.
 */
const from = (e: Endpoint, f: Ax25Frame): boolean =>
  f.source.callsign.toString() === e.context.local.toString();
const isXid = (f: Ax25Frame): boolean => classify(f) === "XID";

const xidCommandTo = (t: Endpoint, pf: boolean): Ax25Frame =>
  xid({
    destination: t.context.local,
    source: t.context.remote,
    info: encodeXid({
      hdlcOptionalFunctions: {
        reject: "implicit",
        modulo128: true,
        srejMultiframe: false,
        segmenterReassembler: false,
      },
      windowSizeRx: 5,
      retries: 20,
    }),
    isCommand: true,
    pollFinal: pf,
  });

function build(quirks: Partial<Ax25SessionQuirks> = {}, n2 = 3): TwoStationHarness {
  const h = TwoStationHarness.build({
    extended: true,
    srej: true,
    k: 8,
    n2,
    quirks: { ...defaultSessionQuirks, ...quirks },
  });
  h.checkAfterEachStep = false;
  return h;
}

/** A's XID commands, which never arrive. */
function dropCommandsFromA(h: TwoStationHarness): Ax25Frame[] {
  const sent: Ax25Frame[] = [];
  h.dropWhen((f) => {
    if (!(isXid(f) && isCommand(f) && from(h.a, f))) return false;
    sent.push(f);
    return true;
  });
  return sent;
}

const errors = (e: Endpoint, code: string): number =>
  e.mdlSignals.filter((s) => s.type === "MDL_ERROR_indicate" && s.code === code).length;
const sentBy = (h: TwoStationHarness, e: Endpoint): Ax25Frame[] =>
  h.link.log.filter((f) => from(e, f));

describe("the XID command (figure C5.1)", () => {
  it("built one parameter at a time, equals the whole offer, with P set", () => {
    const h = build();
    const expected = encodeXid(Ax25ManagementDataLink.defaultOfferFor(h.a.context));
    const sent = dropCommandsFromA(h);
    h.startNegotiation(h.a);
    expect(sent).toHaveLength(1);
    expect([...sent[0]!.info]).toEqual([...expected]);
    expect(pollFinal(sent[0]!)).toBe(true);
  });

  it("is retransmitted byte for byte, and merged against as sent, if the link changes meanwhile", () => {
    const h = build();
    const sent = dropCommandsFromA(h);
    h.startNegotiation(h.a);
    h.a.context.k = 3;
    h.advanceTm201();
    expect(sent).toHaveLength(2);
    expect([...sent[1]!.info]).toEqual([...sent[0]!.info]);
    h.a.mdl.onXidReceived(
      xid({
        destination: h.a.context.local,
        source: h.a.context.remote,
        info: encodeXid({ windowSizeRx: 6 }),
        isCommand: false,
        pollFinal: true,
      }),
    );
    expect(h.a.context.k).toBe(6); // min(8 offered, 6), not min(3, 6)
  });
});

it("a response that arrives after the peer reset the link to mod-8 leaves it mod-8", () => {
  const h = build();
  dropCommandsFromA(h);
  h.startNegotiation(h.a);
  h.a.context.isExtended = false; // the peer's SABM
  h.a.mdl.onXidReceived(
    xid({
      destination: h.a.context.local,
      source: h.a.context.remote,
      info: encodeXid(Ax25ManagementDataLink.defaultOfferFor(h.b.context)),
      isCommand: false,
      pollFinal: true,
    }),
  );
  expect(h.a.mdlState).toBe("Ready");
  expect(h.a.context.isExtended).toBe(false);
});

describe("the XID responder (figure C5.1, XID Command)", () => {
  it("merges every parameter against the offer it had when the command came", () => {
    const h = build();
    const ours = Ax25ManagementDataLink.defaultOfferFor(h.a.context);
    const expected = createSessionContext(h.a.context.local, h.a.context.remote);
    Object.assign(expected, { isExtended: true, srejEnabled: true, k: h.a.context.k, n2: h.a.context.n2, t1vMs: h.a.context.t1vMs, srtMs: h.a.context.srtMs });
    const command = xidCommandTo(h.a, true);
    const theirs = tryParseXid(command.info);
    if (!theirs.ok) throw new Error("bad test XID");
    applyNegotiated(expected, ours, theirs.parameters);
    h.a.mdl.respondToXidCommand(command);
    expect(Ax25ManagementDataLink.defaultOfferFor(h.a.context)).toEqual(
      Ax25ManagementDataLink.defaultOfferFor(expected),
    );
  });

  it("P=1: applies the merge and answers the agreed values with F=1", () => {
    const h = build();
    h.a.mdl.respondToXidCommand(xidCommandTo(h.a, true));
    const [reply, ...rest] = sentBy(h, h.a);
    expect(rest).toEqual([]);
    expect(isCommand(reply!)).toBe(false);
    expect(pollFinal(reply!)).toBe(true);
    const parsed = tryParseXid(reply!.info);
    expect(parsed.ok && parsed.parameters).toMatchObject({
      hdlcOptionalFunctions: { reject: "implicit", modulo128: true },
      windowSizeRx: 5,
      retries: 20,
    });
    expect(h.a.context).toMatchObject({ srejEnabled: false, isExtended: true, k: 5, n2: 20 });
  });

  it("P=0: raises MDL-ERROR A, answers nothing and leaves the link alone (ax25spec#129)", () => {
    const h = build();
    const before = Ax25ManagementDataLink.defaultOfferFor(h.a.context);
    h.a.mdl.respondToXidCommand(xidCommandTo(h.a, false));
    expect(sentBy(h, h.a)).toEqual([]);
    expect(h.a.mdlSignals).toEqual([{ type: "MDL_ERROR_indicate", code: "A" }]);
    expect(Ax25ManagementDataLink.defaultOfferFor(h.a.context)).toEqual(before);
  });
});

describe("crossed XID commands (ax25spec#132)", () => {
  it("on (default): answered at once, and our own exchange carries on", () => {
    const h = build();
    dropCommandsFromA(h);
    h.startNegotiation(h.a);
    h.a.mdl.respondToXidCommand(xidCommandTo(h.a, true));
    expect(sentBy(h, h.a).filter((f) => !isCommand(f))).toHaveLength(1);
    expect(h.a.mdlState).toBe("Negotiating");
    expect(h.a.scheduler.isRunning("TM201")).toBe(true);
  });

  it("off: saved, and answered once our own exchange ends", () => {
    const h = build({ ax25Spec132MdlAnswersXidCommandWhileNegotiating: false });
    dropCommandsFromA(h);
    h.startNegotiation(h.a);
    h.a.mdl.respondToXidCommand(xidCommandTo(h.a, true));
    const responses = () => sentBy(h, h.a).filter((f) => !isCommand(f));
    expect(responses()).toHaveLength(0);
    h.a.mdl.onXidReceived(
      xid({
        destination: h.a.context.local,
        source: h.a.context.remote,
        info: encodeXid({ windowSizeRx: 4 }),
        isCommand: false,
        pollFinal: true,
      }),
    );
    expect(h.a.mdlState).toBe("Ready");
    expect(responses()).toHaveLength(1);
  });
});

describe("what Negotiating saves, and stop()", () => {
  it("a second negotiate request is held and runs after the first exchange", () => {
    const h = build();
    const sent = dropCommandsFromA(h);
    h.startNegotiation(h.a);
    h.startNegotiation(h.a);
    expect(sent).toHaveLength(1);
    h.dropWhen(undefined);
    h.advanceTm201(); // the retry gets through; the held request then runs
    expect(h.a.mdlSignals.filter((s) => s.type === "MDL_NEGOTIATE_confirm")).toHaveLength(2);
    expect(h.a.mdlState).toBe("Ready");
  });

  it("stop() abandons the exchange and everything held, silently", () => {
    const h = build();
    const sent = dropCommandsFromA(h);
    h.startNegotiation(h.a);
    h.startNegotiation(h.a);
    h.a.mdl.stop();
    expect(h.a.mdlState).toBe("Ready");
    expect(h.a.scheduler.isRunning("TM201")).toBe(false);
    for (let i = 0; i < 5; i++) h.advanceTm201();
    expect(sent).toHaveLength(1);
    expect(h.a.mdlSignals).toEqual([]);
    h.startNegotiation(h.a); // and it can start again, with a fresh retry count
    for (let i = 0; i < 5; i++) h.advanceTm201();
    expect(sent).toHaveLength(1 + 4);
  });

  it("stop() from a signal handler sticks", () => {
    const h = build({}, 0);
    dropCommandsFromA(h);
    h.a.mdl.onMdlSignal(() => h.a.mdl.stop());
    h.startNegotiation(h.a);
    h.startNegotiation(h.a); // held; stop() in the error C handler drops it
    h.advanceTm201();
    expect(h.a.mdlState).toBe("Ready");
    expect(h.a.scheduler.isRunning("TM201")).toBe(false);
  });
});

describe("figure C5.2's open defects, each behind a quirk", () => {
  it("ax25spec#126: the XID command goes out NM201 + 1 times; as drawn there is no limit", () => {
    const h = build();
    const sent = dropCommandsFromA(h);
    h.startNegotiation(h.a);
    for (let i = 0; i < 8; i++) h.advanceTm201();
    expect(sent).toHaveLength(4); // NM201 = 3
    expect(errors(h.a, "C")).toBe(1);

    const g = build({ ax25Spec126MdlRetryCountIsOneCounter: false });
    const asDrawn = dropCommandsFromA(g);
    g.startNegotiation(g.a);
    for (let i = 0; i < 8; i++) g.advanceTm201();
    expect(asDrawn).toHaveLength(9);
    expect(errors(g.a, "C")).toBe(0);
  });

  it("ax25spec#127: the retry stays in Negotiating; as drawn it goes to Ready", () => {
    for (const [on, state] of [[true, "Negotiating"], [false, "Ready"]] as const) {
      const h = build({ ax25Spec127MdlRetryStaysNegotiating: on });
      const sent = dropCommandsFromA(h);
      h.startNegotiation(h.a);
      h.advanceTm201();
      expect(sent).toHaveLength(2);
      expect(h.a.mdlState).toBe(state);
    }
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])("ax25spec#128: quirk %s, FRMR of our XID %s", (quirk, rejectsXid) => {
    const h = build({ ax25Spec128MdlFrmrStopsTm201: quirk });
    dropCommandsFromA(h);
    h.startNegotiation(h.a);
    h.a.mdl.onFrmrReceived(
      frmr({
        destination: h.a.context.local,
        source: h.a.context.remote,
        info: Uint8Array.from([rejectsXid ? 0xbf : 0x00, 0x00, 0x01]),
      }),
    );
    expect(h.a.mdlState).toBe("Ready");
    expect(h.a.scheduler.isRunning("TM201")).toBe(!quirk);
    expect(errors(h.a, "E")).toBe(rejectsXid ? 1 : 0);
    expect(h.a.context.isExtended).toBe(!rejectsXid);
  });
});

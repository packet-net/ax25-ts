import { describe, expect, it } from "vitest";
import { type Ax25Frame, classify, frmr, ua } from "../../src/frame.js";
import { type Endpoint, TwoStationHarness } from "./two-station-harness.js";

/**
 * Saves (AX.25 2.2 C1.2, drawn for the awaiting states in 2.3), the order a
 * dispatch runs in, and what the awaiting states do with data. Mirrors
 * packet.net's `Ax25SessionSavedInputTests` and the 2.3 cases of
 * `ConnectionLifecycleConformanceTests`.
 */
const uaTo = (t: Endpoint): Ax25Frame =>
  ua({ destination: t.context.local, source: t.context.remote, finalBit: true });

function build(extended: boolean, n2?: number): TwoStationHarness {
  const h = TwoStationHarness.build({ extended, k: extended ? 8 : 4, n2 });
  h.checkAfterEachStep = false;
  return h;
}

/** A dialling B, whose UAs are lost. */
function dialling(extended: boolean, n2?: number): TwoStationHarness {
  const h = build(extended, n2);
  h.dropWhen((f) => classify(f) === "UA");
  h.a.driver.postEvent({ name: "DL_CONNECT_request" });
  h.settle();
  expect(h.a.state).toBe(extended ? "AwaitingV22Connection" : "AwaitingConnection");
  return h;
}

const kinds = (h: TwoStationHarness, e: Endpoint): string[] =>
  h.link.log
    .filter((f) => f.source.callsign.toString() === e.context.local.toString())
    .map((f) => classify(f));
const signals = (e: Endpoint): string[] => e.signals.map((s) => s.type);

describe.each([false, true])("a disconnect asked for while dialling (mod-128: %s)", (extended) => {
  it("is held, and sends DISC as soon as the link comes up", () => {
    const h = dialling(extended);
    h.a.driver.postEvent({ name: "DL_DISCONNECT_request" });
    h.settle();
    expect(h.a.driver.hasHeldInputs).toBe(true);
    expect(kinds(h, h.a)).not.toContain("DISC");

    h.dropWhen(undefined);
    h.injectFrameBytes(h.a, uaTo(h.a));
    expect(h.a.driver.hasHeldInputs).toBe(false);
    expect(kinds(h, h.a)).toContain("DISC");
    expect(h.a.state).toBe("Disconnected");
    expect(signals(h.a)).toEqual(["DL_CONNECT_confirm", "DL_DISCONNECT_confirm"]);
  });

  it("is confirmed from Disconnected when the dial fails", () => {
    const h = dialling(extended, 2);
    h.a.driver.postEvent({ name: "DL_DISCONNECT_request" });
    for (let i = 0; i < 6; i++) h.advanceT1();
    expect(h.a.state).toBe("Disconnected");
    expect(kinds(h, h.a)).not.toContain("DISC");
    expect(signals(h.a)).toEqual([
      "DL_ERROR_indication",
      "DL_DISCONNECT_indication",
      "DL_DISCONNECT_confirm",
    ]);
  });
});

it("a held disconnect survives the version 2.0 fallback", () => {
  const h = dialling(true);
  h.a.driver.postEvent({ name: "DL_DISCONNECT_request" });
  h.injectFrameBytes(
    h.a,
    frmr({ destination: h.a.context.local, source: h.a.context.remote, info: Uint8Array.from([0x7f, 0, 1]) }),
  );
  expect(h.a.state).toBe("AwaitingConnection");
  expect(h.a.driver.isHeld("DL_DISCONNECT_request")).toBe(true);
});

describe("data and the connect confirm", () => {
  const data = (b: number) => ({ name: "DL_DATA_request", data: Uint8Array.from([b]), pid: 0xf0 });

  it.each([false, true])("offered before the confirm of a dial, it is dropped (mod-128: %s)", (extended) => {
    const h = dialling(extended);
    h.a.driver.postEvent(data(0x42));
    expect(h.a.context.iFrameQueue).toHaveLength(0);
    h.dropWhen(undefined);
    h.injectFrameBytes(h.a, uaTo(h.a));
    expect(h.a.state).toBe("Connected");
    expect(h.b.delivered).toEqual([]);
  });

  it.each([false, true])("offered from the confirm's own handler, it is sent (mod-128: %s)", (extended) => {
    const h = build(extended);
    const emit = h.a.signals.push.bind(h.a.signals);
    let stateAtConfirm = "";
    h.a.signals.push = (...sigs) => {
      if (sigs.some((s) => s.type === "DL_CONNECT_confirm")) {
        stateAtConfirm = h.a.state;
        h.a.driver.postEvent(data(0x42));
      }
      return emit(...sigs);
    };
    h.a.driver.postEvent({ name: "DL_CONNECT_request" });
    h.settle();
    expect(stateAtConfirm).toBe("Connected");
    expect(h.b.delivered.map((d) => [...d])).toEqual([[0x42]]);
  });

  it.each([false, true])(
    "offered while the data link re-establishes itself, it is sent once, in order (mod-128: %s)",
    (extended) => {
      const h = build(extended);
      h.connect();
      h.dropWhen((f) => classify(f) === "UA");
      h.injectFrameBytes(
        h.a,
        frmr({ destination: h.a.context.local, source: h.a.context.remote, info: Uint8Array.from([0, 0, 1]) }),
      );
      expect(h.a.state).toBe(extended ? "AwaitingV22Connection" : "AwaitingConnection");
      h.a.driver.postEvent(data(0x51));
      h.a.driver.postEvent(data(0x52));
      h.dropWhen(undefined);
      h.injectFrameBytes(h.a, uaTo(h.a));
      expect(h.b.delivered.map((d) => [...d])).toEqual([[0x51], [0x52]]);
    },
  );
});

it("an action that throws puts the state back", () => {
  const h = build(false);
  h.connect();
  // A UI command with no payload throws part-way through its arm.
  expect(() => h.a.driver.postEvent({ name: "DL_UNIT_DATA_request" })).toThrow();
  expect(h.a.state).toBe("Connected");
  h.submit(h.a, 0x01);
  expect(h.b.delivered).toHaveLength(1);
});

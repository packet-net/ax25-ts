import {
  DataLinkAwaitingConnection,
  DataLinkAwaitingRelease,
  DataLinkAwaitingV22Connection,
  DataLinkConnected,
  DataLinkDisconnected,
  DataLinkSubroutines,
  DataLinkTimerRecovery,
  ManagementDataLinkNegotiating,
  ManagementDataLinkReady,
  type ActionStep,
  type Ax25Guard,
  type GuardTerm,
  type LoopRange,
} from "ax25sdl";
import { describe, expect, it } from "vitest";
import { Callsign } from "../src/callsign.js";
import { xid } from "../src/frame.js";
import { ActionDispatcher, UnknownActionError } from "../src/sdl/action-dispatcher.js";
import { createSessionBindings, frmrRejectsXid } from "../src/sdl/session-bindings.js";
import { createSessionContext } from "../src/sdl/session-context.js";
import {
  defaultSessionQuirks,
  strictlyFaithfulSessionQuirks,
} from "../src/sdl/session-quirks.js";
import { ManualScheduler } from "./conformance/two-station-harness.js";

/**
 * What the tables this runtime runs ask of it. `ax25sdl` also carries machines we
 * do not run (the physical layer, the link multiplexer, the segmenter), so its
 * verb and guard unions are wider than what we bind and the compiler cannot say
 * whether a new table version needs code here. These tests can: each computes
 * what the run tables use and names anything that has no counterpart. Mirrors
 * packet.net's `TableSurfaceTests`.
 */
const dataLink = [
  DataLinkDisconnected,
  DataLinkAwaitingConnection,
  DataLinkAwaitingV22Connection,
  DataLinkAwaitingRelease,
  DataLinkConnected,
  DataLinkTimerRecovery,
];
const management = [ManagementDataLinkReady, ManagementDataLinkNegotiating];

interface Arm {
  readonly guard: readonly GuardTerm[];
  readonly actions: readonly ActionStep[];
  readonly loops: readonly LoopRange[];
}
const arms: Arm[] = [
  ...[...dataLink, ...management].flatMap((p) => [...p.transitions]),
  ...DataLinkSubroutines.subroutines.flatMap((s) => [...s.paths]),
];

const local = Callsign.parse("M0LTEA");
const remote = Callsign.parse("M0LTEB");

describe("the run tables ask for nothing this runtime lacks", () => {
  it("every action verb has a case in the dispatcher", () => {
    const verbs = [...new Set(arms.flatMap((a) => a.actions.map((s) => s.verb)))];
    expect(verbs.length).toBeGreaterThan(100);
    const unhandled = verbs.filter((verb) => {
      const context = createSessionContext(local, remote);
      const scheduler = new ManualScheduler();
      try {
        new ActionDispatcher(3000, 1500, 30000, () => {}).execute(
          [{ verb, kind: "processing" }],
          {
            context,
            scheduler,
            event: { name: "none" },
            pending: { nr: null, ns: null, pfBit: null },
            sendFrame: () => {},
            emitUpward: () => {},
            subroutines: { invoke: () => {} },
            postEvent: () => {},
          },
          "Connected",
        );
        return false;
      } catch (e) {
        // Many verbs need a frame or a payload and say so; only "no such verb"
        // is a gap.
        return e instanceof UnknownActionError;
      }
    });
    expect(unhandled).toEqual([]);
  });

  it.each([
    ["default", defaultSessionQuirks],
    ["strictly faithful", strictlyFaithfulSessionQuirks],
  ])("every guard atom is bound and callable under the %s quirks", (_label, preset) => {
    const atoms = [
      ...new Set<Ax25Guard>(
        arms.flatMap((a) => [
          ...a.guard.map((g) => g.atom),
          ...a.loops.map((l) => l.predicate.atom),
        ]),
      ),
    ];
    expect(atoms.length).toBeGreaterThan(30);
    const context = createSessionContext(local, remote);
    context.quirks = { ...preset };
    const bindings = createSessionBindings(context, new ManualScheduler(), () => null);
    expect(atoms.filter((a) => !bindings.has(a))).toEqual([]);
    // Bound is not the same as usable: an atom that throws on a null trigger is
    // just as broken on air as one that was never bound.
    for (const atom of atoms) expect(typeof bindings.get(atom)!()).toBe("boolean");
  });

  it("the management data link answers to exactly the events its driver posts", () => {
    const on = new Set(
      management.flatMap((p) => [...p.transitions.map((t) => t.on as string), ...p.saves]),
    );
    expect([...on].sort()).toEqual([
      "FRMR_response_received",
      "MDL_NEGOTIATE_request",
      "TM201_expiry",
      "XID_command_received",
      "XID_response_received",
    ]);
  });

  it("the saves are the ones the driver and listener are written for", () => {
    const saves = [...dataLink, ...management]
      .filter((p) => p.saves.length > 0)
      .map((p) => [p.state, [...p.saves].sort()]);
    expect(saves).toEqual([
      ["AwaitingConnection", ["DL_DISCONNECT_request"]],
      ["AwaitingV22Connection", ["DL_DISCONNECT_request"]],
      ["Negotiating", ["MDL_NEGOTIATE_request", "XID_command_received"]],
    ]);
  });
});

describe("frmrRejectsXid (figure C5.2, XID Rejected?)", () => {
  const withInfo = (...info: number[]) => ({
    ...xid({ destination: local, source: remote, info: Uint8Array.from(info), isCommand: false, pollFinal: false }),
  });

  it.each([
    ["an XID with P=1", [0xbf, 0x00, 0x01], true],
    ["an XID with P=0", [0xaf, 0x00, 0x01], true],
    ["an I frame", [0x00, 0x00, 0x01], false],
    ["a SABME", [0x7f, 0x00, 0x01], false],
    ["nothing it names", [], true],
  ])("a FRMR rejecting %s", (_label, info, expected) => {
    expect(frmrRejectsXid(withInfo(...info))).toBe(expected);
  });
});

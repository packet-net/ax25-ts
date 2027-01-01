import {
  type ActionStep,
  type Ax25Guard,
  DataLinkAwaitingConnection,
  DataLinkAwaitingV22Connection,
  DataLinkAwaitingRelease,
  DataLinkConnected,
  DataLinkDisconnected,
  DataLinkTimerRecovery,
  ManagementDataLinkNegotiating,
  ManagementDataLinkReady,
  type StatePage,
  type TransitionSpec,
} from "ax25sdl";
import { type Ax25Frame, encodeFrame, getNs } from "../frame.js";
import {
  ActionDispatcher,
  type DataLinkSignal,
  type MdlDispatcherHooks,
  type PendingFrame,
  type TransitionContext,
} from "./action-dispatcher.js";
import type { Ax25Event } from "./events.js";
import { GuardEvaluator } from "./guard-evaluator.js";
import { createSessionBindings } from "./session-bindings.js";
import {
  type Ax25SessionContext,
  modulus as ctxModulus,
  effectiveWindow,
} from "./session-context.js";
import { executeWithLoops } from "./sdl-loop-executor.js";
import {
  DefaultSubroutineRegistry,
  type SubroutineRegistry,
} from "./subroutine-registry.js";
import type { TimerName, TimerScheduler } from "./timer-scheduler.js";

// Keyed by the SDL state name (the `state` field on each generated page, and
// the `next` field every transition targets). The figc4.6 page's own name is
// `AwaitingV22Connection`, and its transitions target `AwaitingV22Connection` /
// `AwaitingConnection` / `Connected` / `Disconnected` — so the key MUST be the
// SDL spelling for a `match.next` lookup to resolve once a session routes into
// it (which the ax25Spec44 redirect below now makes reachable for the first
// time). Mirrors the C# TransitionMap keying (`["AwaitingV22Connection"] =
// DataLink_AwaitingV22Connection.Transitions`).
const STATE_PAGES: Record<string, StatePage> = {
  Disconnected: DataLinkDisconnected,
  AwaitingConnection: DataLinkAwaitingConnection,
  AwaitingV22Connection: DataLinkAwaitingV22Connection,
  AwaitingRelease: DataLinkAwaitingRelease,
  Connected: DataLinkConnected,
  TimerRecovery: DataLinkTimerRecovery,
};

/**
 * The management data-link (MDL) machine's state pages (ax25sdl 0.9.0+,
 * figc5.1 `Ready` / figc5.2 `Negotiating`). The TS codegen exports these as
 * `ManagementDataLinkReady` / `ManagementDataLinkNegotiating` (the C# runtime's
 * `ManagementDataLink_Ready` / `_Negotiating`). Passed to
 * {@link SdlSessionDriver} via its `statePages` option by
 * {@link Ax25ManagementDataLink}, so the 2-state MDL FSM runs through the same
 * driver/dispatcher/guard machinery the data-link uses rather than a second
 * interpreter. Keyed by the SDL state name (the `next` targets are `Ready` /
 * `Negotiating`).
 */
export const MDL_STATE_PAGES: Record<string, StatePage> = {
  Ready: ManagementDataLinkReady,
  Negotiating: ManagementDataLinkNegotiating,
};

/**
 * Optional hook fired when an event arrives that has no matching
 * transition. Defaults to dropping silently — matches SDL semantics
 * ("events in states that don't handle them are ignored").
 */
export type UnhandledEventHook = (event: Ax25Event, state: string) => void;

/**
 * Optional hook fired when a transition matches and is about to execute,
 * carrying the matched {@link TransitionSpec}. The TS analogue of the C#
 * `Ax25Session.TransitionFired` event — lets the conformance harness build a
 * behavioural transition-coverage ledger (`(spec.from, spec.id)`). Fired with
 * the *real* matched spec (its figc4.x `from`/`id`), before any quirk rewrites
 * the target state, so the ledger records the figure transition that actually
 * fired. Default: nothing observes transitions.
 */
export type TransitionFiredHook = (spec: TransitionSpec, state: string) => void;

/**
 * Optional hook fired once a transition has committed: its actions have run and
 * the driver is in `to`. Inputs held by a save are released after it returns.
 */
export type TransitionCommittedHook = (from: string, to: string) => void;

/** Hooks the session driver into the surrounding stack. */
export interface SessionDriverHooks {
  readonly sendFrame: (frame: Ax25Frame) => void;
  readonly emitUpward: (signal: DataLinkSignal) => void;
  readonly onUnhandledEvent?: UnhandledEventHook;
  readonly onTransitionFired?: TransitionFiredHook;
  readonly onTransitionCommitted?: TransitionCommittedHook;
  readonly subroutines?: SubroutineRegistry;
  /** Timer durations in milliseconds. */
  readonly t1Ms?: number;
  readonly t2Ms?: number;
  readonly t3Ms?: number;
  /**
   * Suppress the SDL's SRT / T1V mutations so the dispatcher honours
   * the caller-supplied t1Ms. See {@link ActionDispatcher.freezeT1V}.
   */
  readonly freezeT1V?: boolean;
  /**
   * MDL (figc5.x) dispatcher hooks, supplied by {@link Ax25ManagementDataLink}
   * when this driver runs the management data-link machine. Inert on a
   * data-link driver (the data-link tables never emit the MDL verbs). See
   * {@link MdlDispatcherHooks}.
   */
  readonly mdl?: MdlDispatcherHooks;
  /**
   * Extra guard bindings merged over the standard {@link createSessionBindings}
   * table, replacing the standard binding for the same atom.
   */
  readonly extraBindings?: ReadonlyMap<Ax25Guard, () => boolean>;
  /**
   * TM201 (management retry timer) duration in ms. Only the MDL driver sets it;
   * defaults to the dispatcher's 3000 ms. See {@link ActionDispatcher.tm201Ms}.
   */
  readonly tm201Ms?: number;
}

/**
 * Drives one connection through the SDL-generated transition tables.
 *
 * For each posted event:
 *   1. Look up the transitions for the current state.
 *   2. Filter by `on:` matching the event name.
 *   3. For each matching transition, evaluate its `guard:` against the
 *      bindings; pick the first whose guard is true.
 *   4. Run the action chain against the dispatcher, accumulating frame
 *      emissions and context mutations.
 *   5. Advance the current state to `next:`.
 *
 * Mirrors the C# `Ax25Session.PostEvent` line-for-line, with one
 * deliberate reduction: figc4.7 subroutines route through a no-op
 * registry. See {@link SubroutineRegistry}.
 */
export class SdlSessionDriver {
  readonly context: Ax25SessionContext;
  private state: string;
  private currentTrigger: Ax25Event | null = null;
  private readonly dispatcher: ActionDispatcher;
  private readonly guards: GuardEvaluator;
  private readonly subroutines: SubroutineRegistry;
  private readonly hooks: SessionDriverHooks;
  /** Events posted from outside, waiting their turn. */
  private readonly pendingEvents: Ax25Event[] = [];
  /** Events the running transition's own actions posted; they go first. */
  private readonly derivedEvents: Ax25Event[] = [];
  /** True while {@link postEvent} is working through the queue. */
  private dispatching = false;
  /**
   * Inputs the current state saved (the figure's Save symbol), head first in
   * arrival order. They wait for a state that does not save them. Mirrors the
   * C# `Ax25Session.HeldInputs`.
   */
  private readonly heldInputs: Ax25Event[] = [];
  private releasingHeldInputs = false;
  /**
   * ax25spec#9 (`ax25Spec9AckProgressResetsRc`): set when a committed transition
   * advances V(A) (the peer acknowledged NEW data); consumed at the next
   * `T1_expiry` to clamp RC to 1 before the figures' `RC === N2` guard. See the
   * quirk doc on {@link Ax25SessionQuirks.ax25Spec9AckProgressResetsRc} and the
   * two-step handling in {@link dispatchOne}.
   */
  private vaAdvancedSinceT1Expiry = false;
  /**
   * `ax25Spec114RepeatedConnectUaIgnored` (packet-net/packet.net#842): the encoded UA that
   * took this link to Connected, kept only while it is still the last frame
   * the peer sent. A byte-identical UA arriving next is a second delivery of
   * it, not the figure's unexpected UA. See {@link isRepeatedConnectUa}.
   */
  private connectingUa: Uint8Array | null = null;
  /**
   * `ax25Spec114UnexpectedUaIgnored` (packet-net/packet.net#874): the last UA dropped on
   * the up link, kept until the peer shows it carried on (an in-sequence I
   * frame) or the link leaves the connected states. If the peer's next I frame
   * instead restarts at N(S) = 0 while V(r) is not 0, the peer reset on the
   * SABM(E) that UA answered, and this UA was the figure's unexpected UA after
   * all: it is dispatched then, so the reset is run and reported rather than
   * the peer's resent frames being taken for duplicates. See
   * {@link isUaOnUpLink} and {@link peerSequenceRestarted}.
   */
  private droppedUa: Ax25Event | null = null;
  /**
   * The information field (with its PID) of the last I frame numbered 0 taken
   * from the peer, for {@link peerSequenceRestarted}: a duplicated or
   * retransmitted 0 carries the same bytes as the one already delivered, a
   * restarted sequence brings new ones.
   */
  private lastFrameZero: Uint8Array | null = null;
  /**
   * `ax25Spec50RepeatedConnectSabmReacknowledged` (packet-net/packet.net#856): true once
   * this driver has answered a SABM(E) from the peer (figc4.1 accepting its
   * call, figc4.2 / figc4.6 answering it while our own dial waited, or the
   * figure's reset on one), until the peer sends anything that moves a
   * sequence variable (an I or S frame) or the link leaves the connecting and
   * connected states; this end re-establishing the link itself does not end
   * it. A SABM(E) of the link's modulo arriving then is the peer still
   * waiting for our UA, not the figure's reset: both ends are at
   * V(a) = V(r) = 0 either way. See {@link isRepeatedConnectSabm}.
   */
  private peerCallAnswered = false;
  /**
   * The state→page map this driver walks. Defaults to the data-link
   * {@link STATE_PAGES}; the MDL driver passes {@link MDL_STATE_PAGES} so the
   * same driver/dispatcher/guard machinery runs the 2-state management FSM.
   */
  private readonly statePages: Record<string, StatePage>;

  constructor(
    context: Ax25SessionContext,
    private readonly scheduler: TimerScheduler,
    hooks: SessionDriverHooks,
    initialState = "Disconnected",
    statePages: Record<string, StatePage> = STATE_PAGES,
  ) {
    this.context = context;
    this.state = initialState;
    this.hooks = hooks;
    this.statePages = statePages;
    this.subroutines = hooks.subroutines ?? new DefaultSubroutineRegistry();

    const bindings = new Map<Ax25Guard, () => boolean>(
      createSessionBindings(context, scheduler, () => this.currentTrigger),
    );
    // Merge any caller-supplied extra bindings.
    if (hooks.extraBindings) {
      for (const [key, value] of hooks.extraBindings) bindings.set(key, value);
    }
    this.guards = new GuardEvaluator(bindings);

    this.dispatcher = new ActionDispatcher(
      hooks.t1Ms ?? 3000,
      hooks.t2Ms ?? 1500,
      hooks.t3Ms ?? 30000,
      (name: TimerName) => this.onTimerExpiry(name),
      hooks.mdl ?? {},
    );
    if (hooks.freezeT1V) this.dispatcher.freezeT1V = true;
    if (hooks.tm201Ms !== undefined) this.dispatcher.tm201Ms = hooks.tm201Ms;

    // Upgrade the default registry's no-op subroutine stubs to figc4.7 table
    // walkers now that the dispatcher + guards exist. A caller-supplied
    // registry is left as-is (the caller is responsible for wiring it). This is
    // what makes Enquiry_Response / Select_T1 / Check_I_Frame_Acknowledged etc.
    // actually run rather than no-op — ax25-ts#12.
    if (this.subroutines instanceof DefaultSubroutineRegistry) {
      this.subroutines.wire(this.dispatcher, this.guards);
    }

    // Apply any caller-supplied T1 override to the context's T1V so
    // `start_T1` arms for the requested duration. The dispatcher reads
    // ctx.t1vMs each time it arms T1 — this gives tests a single knob.
    if (hooks.t1Ms !== undefined) {
      context.t1vMs = hooks.t1Ms;
    }
  }

  /** The current SDL state name. */
  get currentState(): string {
    return this.state;
  }

  /** Force the state machine into a specific state. Used at session creation. */
  setState(state: string): void {
    if (!this.statePages[state]) {
      throw new Error(
        `unknown SDL state '${state}'. Known: ${Object.keys(this.statePages).join(", ")}.`,
      );
    }
    this.state = state;
  }

  /**
   * Put the machine in `state` without dispatching an input, forgetting
   * everything it was holding: saved inputs, queued events and what the quirks
   * had noted. Used to stop an XID exchange when the link goes down, and to
   * drop a session whose transport has stopped. Timers are the caller's.
   * Mirrors the C# `Ax25Session.StopToState`.
   */
  stopToState(state: string): void {
    this.setState(state);
    this.heldInputs.length = 0;
    this.pendingEvents.length = 0;
    this.derivedEvents.length = 0;
    this.droppedUa = null;
    this.connectingUa = null;
    this.lastFrameZero = null;
    this.peerCallAnswered = false;
    this.vaAdvancedSinceT1Expiry = false;
  }

  /** True while any input is held by a save. */
  get hasHeldInputs(): boolean {
    return this.heldInputs.length > 0;
  }

  /** True while an input named `name` is held by a save. */
  isHeld(name: string): boolean {
    return this.heldInputs.some((e) => e.name === name);
  }

  /** True while an input named `name` is held, or queued behind a running dispatch. */
  isWaiting(name: string): boolean {
    return this.isHeld(name) || this.pendingEvents.some((e) => e.name === name);
  }

  /**
   * Drive one event through the state machine and any synthetic derivatives.
   * An event posted from inside a dispatch (by a signal handler, or by a frame
   * sink that loops straight back) is queued and runs once the transition in
   * progress has committed, never in the middle of it. Mirrors the C#
   * `Ax25Session.PostEvent`.
   */
  postEvent(event: Ax25Event): void {
    this.pendingEvents.push(event);
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      this.drain();
    } finally {
      this.dispatching = false;
      // Empty unless a dispatch threw; then what was queued behind it goes too.
      this.pendingEvents.length = 0;
      this.derivedEvents.length = 0;
    }
  }

  /**
   * Work through the queue. Each event is finished completely - what its
   * actions posted, then whatever I frames may now be sent - before the next,
   * so data posted ahead of a disconnect is on the air before the DISC.
   */
  private drain(): void {
    while (this.pendingEvents.length > 0) {
      this.dispatchWithDerived(this.pendingEvents.shift()!);
      // The synthetic-event drain the figures rely on: figc4.4 t18 pushes onto
      // IFrameQueue; t19/t20 handle the synthetic pop event by emitting the
      // I-frame on the wire. Without this, DL-DATA-request would silently sit on
      // the queue.
      this.drainIFrameQueue();
    }
  }

  /** Dispatch `event`, then the events its actions posted (LM-SEIZE confirm). */
  private dispatchWithDerived(event: Ax25Event): void {
    this.dispatchOne(event);
    while (this.derivedEvents.length > 0) this.dispatchOne(this.derivedEvents.shift()!);
  }

  private dispatchOne(event: Ax25Event): void {
    // SDL save (AX.25 2.2 C1.2): an input the current state saves causes nothing
    // in this state. It joins the held inputs and waits for a state that does not
    // save it. A save takes precedence over any arm and the unhandled path.
    // Mirrors the C# Ax25Session.DispatchEvent.
    if (this.isSavedHere(event)) {
      this.heldInputs.push(event);
      return;
    }

    // ax25spec#9 (ax25Spec9AckProgressResetsRc), step 2 of 2: the figures only
    // reset RC on the fully-acked Timer-Recovery checkpoint (…_yes_yes_yes →
    // Connected re-initialises RC), so a sustained transfer that lives in Timer
    // Recovery with frames always in flight ratchets RC across a WORKING link
    // and dies (t21_t1_expiry_yes_no: DL-ERROR I → DM) at the N2'th lifetime T1
    // hiccup — reproduced by packet.net's tools/Packet.LinkBench over net-sim.
    // If V(A) advanced since the last T1 expiry, the link is demonstrably alive,
    // so this expiry is the FIRST of a new consecutive-failure run: clamp RC to
    // 1 before the RC === N2 guard is evaluated (the guard runs inside the
    // TimerRecovery page's transition selection below). Clamping (not zeroing)
    // keeps Select_T1's RC==0 Karn branch meaning what the figures intend ("no
    // retransmission in progress, round-trip sample is clean"). Mirrors the C#
    // Ax25Session.DispatchEvent pre-clamp (m0lte/packet.net feat/link-bench).
    if (event.name === "T1_expiry" && this.context.quirks.ax25Spec9AckProgressResetsRc) {
      if (this.vaAdvancedSinceT1Expiry && this.context.rc > 1) {
        this.context.rc = 1;
      }
      this.vaAdvancedSinceT1Expiry = false;
    }

    if (this.isRepeatedConnectSabm(event)) {
      this.reacknowledgeConnectSabm(event);
      return;
    }

    if (this.isUaOnUpLink(event)) {
      this.droppedUa = event;
      return;
    }

    if (this.isRepeatedConnectUa(event)) {
      return;
    }

    let committed = false;
    const droppedUa = this.droppedUa;
    if (droppedUa !== null && this.peerSequenceRestarted(event)) {
      // The peer's sequence starts over: it reset on the SABM(E) this UA
      // answered. Run the figure's UA arm now (DL-ERROR, Establish Data Link),
      // before this I frame, which the establishment state then discards as the
      // figure does; the peer resets again on our SABM(E) and both ends start
      // from zero, told.
      this.droppedUa = null;
      committed = this.dispatchFigure(droppedUa);
    } else if (droppedUa !== null && this.isInSequenceIFrame(event)) {
      this.droppedUa = null;
    }

    committed = this.dispatchFigure(event) || committed;
    if (committed) this.releaseHeldInputs();
  }

  /**
   * Does the current state save `event`? ax25spec#132: figure C5.2 saves an XID
   * command received while negotiating; with the quirk on it is answered at once
   * instead (see {@link findMatchingTransition}), so it is not held.
   */
  private isSavedHere(event: Ax25Event): boolean {
    if (this.answersXidCommandWhileNegotiating(event)) return false;
    const saves: readonly string[] = this.statePages[this.state]?.saves ?? [];
    return saves.includes(event.name);
  }

  private answersXidCommandWhileNegotiating(event: Ax25Event): boolean {
    return (
      this.context.quirks.ax25Spec132MdlAnswersXidCommandWhileNegotiating &&
      event.name === "XID_command_received" &&
      this.state === "Negotiating"
    );
  }

  /**
   * After a committed transition, consume the held inputs the new state does not
   * save, in arrival order, through the normal dispatch path; each may enter a
   * state that releases the next. Inputs the new state still saves keep their
   * place. Mirrors the C# `Ax25Session.ReleaseHeldInputs`.
   */
  private releaseHeldInputs(): void {
    if (this.releasingHeldInputs) return;
    this.releasingHeldInputs = true;
    try {
      for (;;) {
        const index = this.heldInputs.findIndex((e) => !this.isSavedHere(e));
        if (index < 0) return;
        const [input] = this.heldInputs.splice(index, 1);
        this.dispatchOne(input!);
      }
    } finally {
      this.releasingHeldInputs = false;
    }
  }

  /**
   * Run `event` through the figure for the current state: find the matching
   * transition, execute it, advance the state and note what the quirks need.
   * Returns whether a transition committed. Mirrors the C# `Ax25Session.DispatchFigure`.
   */
  private dispatchFigure(event: Ax25Event): boolean {
    const page = this.statePages[this.state];
    if (!page) {
      throw new Error(`no SDL page for current state '${this.state}'`);
    }

    this.currentTrigger = event;
    try {
      const rawMatch = this.findMatchingTransition(page, event);
      if (!rawMatch) {
        this.hooks.onUnhandledEvent?.(event, this.state);
        return false;
      }

      // figc4.6 DM-no-degrade gap (ax25Spec48DmRejectionDegradesToV20): a DM
      // received in AwaitingV22Connection means the peer can't do v2.2, so it
      // must degrade to v2.0/SABM exactly like the FRMR fallback — NOT honour the
      // figure-literal F=1 teardown. Substitute the matched DM transition for
      // figc4.6's own t14_frmr_received transition (the v2.0 re-establish). The
      // companion isExtended=false force (applyPreExecutionQuirks) makes
      // Establish emit SABM. See resolveDmDegradeMatch for the full rationale +
      // scope. Mirrors the C# Ax25Session.DispatchEvent ResolveDmDegradeMatch step.
      const match = this.resolveDmDegradeMatch(rawMatch, page);

      // Observability hook fires with the EXECUTED match — the FRMR-fallback
      // transition once the DM substitution above has happened — so the coverage
      // ledger records the figure transition that actually runs (t14_frmr_received
      // under the quirk; the figure-literal t11_dm_received_* only with the quirk
      // off). Matches the C# Ax25Session.TransitionFired contract, which carries
      // the post-substitution match.
      this.hooks.onTransitionFired?.(match, this.state);

      const pending: PendingFrame = { nr: null, ns: null, pfBit: null };
      const tx: TransitionContext = {
        context: this.context,
        scheduler: this.scheduler,
        event,
        pending,
        sendFrame: this.hooks.sendFrame,
        emitUpward: this.hooks.emitUpward,
        subroutines: this.subroutines,
        postEvent: (evt) => this.derivedEvents.push(evt),
      };
      const vaBefore = this.context.va;
      const stateBefore = this.state;
      this.applyPreExecutionQuirks(match);
      // The state advances before the actions run, as in C#: the chain raises the
      // upward signals callers act on, so a DL-CONNECT confirm must find the
      // session already Connected. Guards were matched above, and no action reads
      // the state. An action that throws puts the old state back.
      this.state = this.resolveNextState(match);
      try {
        executeWithLoops(
          match.actions,
          match.loops,
          this.dispatcher,
          this.guards,
          tx,
          stateBefore,
        );
      } catch (e) {
        this.state = stateBefore;
        throw e;
      }
      this.noteConnectingUa(event, stateBefore);
      this.notePeerCall(event);
      this.noteFrameZero(event, stateBefore);

      // ax25spec#9 (ax25Spec9AckProgressResetsRc), step 1 of 2: note that this
      // transition advanced V(A) — the peer acknowledged NEW data. The RC clamp
      // itself happens at the next T1 expiry (step 2 above); RC is deliberately
      // NOT reset here because RC==0 is also the figures' Karn signal to
      // Select_T1 ("no retransmission in progress — safe to sample the round
      // trip"), and a mid-recovery zero would feed retransmit-polluted samples
      // into the SRT estimator. Mirrors the C# Ax25Session.DispatchEvent
      // post-commit V(A) note (m0lte/packet.net feat/link-bench).
      if (this.context.va !== vaBefore) {
        this.vaAdvancedSinceT1Expiry = true;
      }
      this.hooks.onTransitionCommitted?.(stateBefore, this.state);
      return true;
    } finally {
      this.currentTrigger = null;
    }
  }

  /**
   * `ax25Spec114UnexpectedUaIgnored`: true when `event` is a UA received while the link
   * is up, which is then dropped before the figure can read it as the §6.5
   * unexpected UA (figc4.4 `t17_ua_received_*`, figc4.5 `t11_ua_received`)
   * and reset the link. With no SABM(E) or DISC of ours outstanding, it can
   * only be a late or repeated answer to the one that set the link up. The
   * windows of the two narrower quirks are left as they are: a UA closes
   * neither. The dropped UA is kept in {@link droppedUa} in case the peer's
   * sequence turns out to have restarted. Mirrors the C#
   * `Ax25Session.IsUaOnUpLink`.
   */
  private isUaOnUpLink(event: Ax25Event): boolean {
    return (
      this.context.quirks.ax25Spec114UnexpectedUaIgnored &&
      event.name === "UA_received" &&
      (this.state === "Connected" || this.state === "TimerRecovery")
    );
  }

  /**
   * True when `event` is an I frame from the peer numbered 0 while this end
   * has already received frames on the link (V(r) is not 0), carrying bytes
   * other than the frame 0 already taken: the peer's send sequence has started
   * over. After a dropped UA that is the sign of a peer that reset on the
   * SABM(E) the UA answered, as a figure-following peer does (direwolf, rax25,
   * the Linux kernel), rather than re-acknowledging it (LinBPQ). A plain drop
   * took its restarted frames for duplicates, discarded them and acknowledged
   * them to nobody; running the figure's reset instead costs what the peer's
   * own reset already cost, and tells both ends. A 0 with the bytes already
   * taken is a duplicate or a retransmission. Mirrors the C#
   * `Ax25Session.PeerSequenceRestarted`.
   */
  private peerSequenceRestarted(event: Ax25Event): boolean {
    if (
      event.name !== "I_received" ||
      event.frame === undefined ||
      (this.state !== "Connected" && this.state !== "TimerRecovery") ||
      getNs(event.frame) !== 0 ||
      this.context.vr === 0
    ) {
      return false;
    }
    const seen = this.lastFrameZero;
    return seen === null || !sameBytes(seen, infoWithPid(event.frame));
  }

  /**
   * Remember the bytes of an I frame numbered 0 the figure has just taken in
   * sequence, so a later copy of it is known for what it is. Forgotten when
   * the link leaves the connected states. Mirrors the C#
   * `Ax25Session.NoteFrameZero`.
   */
  private noteFrameZero(event: Ax25Event, stateBefore: string): void {
    if (this.state !== "Connected" && this.state !== "TimerRecovery") {
      this.lastFrameZero = null;
    } else if (
      event.name === "I_received" &&
      event.frame !== undefined &&
      getNs(event.frame) === 0 &&
      (stateBefore === "Connected" || stateBefore === "TimerRecovery")
    ) {
      this.lastFrameZero = infoWithPid(event.frame);
    }
  }

  /**
   * True when `event` is an I frame carrying the N(S) this end expects next,
   * other than 0: the peer's sequence carried on past the start, so the UA
   * dropped before it was a repeat. An in-sequence 0 proves nothing: with
   * V(r) = 0 it is as much a restarted sequence as a continued one, and the
   * frames after it tell. Mirrors the C# `Ax25Session.IsInSequenceIFrame`.
   */
  private isInSequenceIFrame(event: Ax25Event): boolean {
    if (event.name !== "I_received" || event.frame === undefined) return false;
    const ns = getNs(event.frame);
    return ns !== 0 && ns === this.context.vr;
  }

  /**
   * `ax25Spec114RepeatedConnectUaIgnored`: true when `event` is a second delivery of the
   * UA that just connected this link, which is then dropped before the figure
   * can read it as an unexpected UA (figc4.4 `t17_ua_received_*`) and reset
   * the link. Any other frame from the peer ends the window, so only the frame
   * straight after the connecting UA, and further identical copies of it, can
   * be dropped. Mirrors the C# `Ax25Session.IsRepeatedConnectUa`.
   */
  private isRepeatedConnectUa(event: Ax25Event): boolean {
    const connecting = this.connectingUa;
    if (connecting === null || !FRAME_EVENT_NAMES.has(event.name)) {
      return false;
    }
    if (
      event.name === "UA_received" &&
      event.frame !== undefined &&
      this.context.quirks.ax25Spec114RepeatedConnectUaIgnored &&
      this.state === "Connected" &&
      sameBytes(encodeFrame(event.frame), connecting)
    ) {
      return true;
    }
    this.connectingUa = null;
    return false;
  }

  /**
   * Keep the UA that took a dial from AwaitingConnection or
   * AwaitingV22Connection to Connected (for {@link isRepeatedConnectUa}), and
   * forget it once the link leaves Connected by any route. Mirrors the C#
   * `Ax25Session.NoteConnectingUa`.
   */
  private noteConnectingUa(event: Ax25Event, stateBefore: string): void {
    if (this.state !== "Connected" && this.state !== "TimerRecovery") {
      this.droppedUa = null;
    }

    if (this.state !== "Connected") {
      this.connectingUa = null;
    } else if (
      this.context.quirks.ax25Spec114RepeatedConnectUaIgnored &&
      event.name === "UA_received" &&
      event.frame !== undefined &&
      (stateBefore === "AwaitingConnection" || stateBefore === "AwaitingV22Connection")
    ) {
      this.connectingUa = encodeFrame(event.frame);
    }
  }

  /**
   * `ax25Spec50RepeatedConnectSabmReacknowledged`: true when `event` is a SABM(E) of the
   * link's modulo arriving on the connected link from a peer whose SABM(E)
   * this driver has answered, while the peer has sent nothing since that moved
   * a sequence variable. The peer is still waiting for that UA and has
   * retried; the figure would read the retry as the §6.5 reset (figc4.4 /
   * figc4.5 `t1x_sabm(e)_received_*`) and discard what this end has queued.
   * Re-acknowledging keeps the two ends in step: the peer is at
   * V(s) = V(r) = 0, and so are this end's V(a) and V(r), since nothing from
   * the peer has moved them; what this end has outstanding is sent from
   * N(S) = 0 by the usual recovery. A SABM(E) of the other modulo, or one
   * after an I or S frame from the peer, runs the figure: that peer has moved
   * on and may really mean a reset. Frames that move no sequence variable
   * (UA, XID, UI, TEST) leave the window open. A SABM(E) on a link this end
   * dialled, from a peer whose call it never answered, runs the figure too: on
   * the wire that is the same frame as a peer that started over, and the node
   * hands such a link to a fresh owner. Mirrors the C#
   * `Ax25Session.IsRepeatedConnectSabm`.
   */
  private isRepeatedConnectSabm(event: Ax25Event): boolean {
    if (
      !this.context.quirks.ax25Spec50RepeatedConnectSabmReacknowledged ||
      !this.peerCallAnswered ||
      (this.state !== "Connected" && this.state !== "TimerRecovery")
    ) {
      return false;
    }
    if (event.name === "SABM_received") return !this.context.isExtended;
    if (event.name === "SABME_received") return this.context.isExtended;
    return false;
  }

  /**
   * Answer the peer's repeated connecting SABM(E) as the figure answers a
   * SABM(E) it does not act on (figc4.2 `t16_sabm_received`: `F := P`, `UA`),
   * and change nothing else: no reset, no signal to layer 3, the I-frame queue
   * and timers left as they are. Mirrors the C#
   * `Ax25Session.ReacknowledgeConnectSabm`.
   */
  private reacknowledgeConnectSabm(event: Ax25Event): void {
    this.currentTrigger = event;
    try {
      const tx: TransitionContext = {
        context: this.context,
        scheduler: this.scheduler,
        event,
        pending: { nr: null, ns: null, pfBit: null },
        sendFrame: this.hooks.sendFrame,
        emitUpward: this.hooks.emitUpward,
        subroutines: this.subroutines,
        postEvent: (evt) => this.derivedEvents.push(evt),
      };
      this.dispatcher.execute(REACKNOWLEDGE_STEPS, tx, this.state);
    } finally {
      this.currentTrigger = null;
    }
  }

  /**
   * Track whether this driver has answered a SABM(E) from the peer and heard
   * nothing from it since that moved a sequence variable (for
   * {@link isRepeatedConnectSabm}). Set by a SABM(E) the figure answered with
   * UA and that left the link at V(s) = V(a) = V(r) = 0: one that took the
   * link from Disconnected to Connected, one that crossed our own dial in
   * AwaitingConnection or AwaitingV22Connection, or one that reset a connected
   * link. Cleared by any I or S frame from the peer, and by leaving the
   * connecting and connected states. This end re-establishing the link itself
   * (a DL-CONNECT request on a link the peer's call had just brought up,
   * packet-net/packet.net#862) does not clear it: that puts this end at zero
   * too, so the peer's retry is still safe to answer, and the figure's reset on
   * it would discard what this end queued on the new link with nothing said to
   * its owner (seen on a simulated AFSK channel). Mirrors the C#
   * `Ax25Session.NotePeerCall`.
   */
  private notePeerCall(event: Ax25Event): void {
    const connected = this.state === "Connected" || this.state === "TimerRecovery";
    const connecting =
      this.state === "AwaitingConnection" || this.state === "AwaitingV22Connection";
    if (!this.context.quirks.ax25Spec50RepeatedConnectSabmReacknowledged || !(connected || connecting)) {
      this.peerCallAnswered = false;
      return;
    }

    const answered =
      (event.name === "SABM_received" && (connected || this.state === "AwaitingConnection")) ||
      (event.name === "SABME_received" && (connected || this.state === "AwaitingV22Connection"));

    if (answered) {
      // Only when the answer left the link at zero: re-acknowledging a retry from
      // anywhere else would leave this end's V(r) ahead of a peer at zero. Every
      // arm of the 2.3 tables that answers a SABM(E) on an up link does.
      this.peerCallAnswered =
        this.context.vs === 0 && this.context.va === 0 && this.context.vr === 0;
    } else if (SEQUENCE_EVENT_NAMES.has(event.name)) {
      this.peerCallAnswered = false;
    }
  }

  /**
   * Apply quirks that must take effect *before* a transition's actions run.
   * Chiefly the figc4.6 t14 FRMR-fallback ordering fix
   * (`ax25Spec45FrmrFallbackReestablishesV20`).
   *
   * figc4.6's `FRMR received` handler (t14) draws `Establish Data Link`
   * *before* `set_version_2_0`. The dispatcher's inlined `Establish_Data_Link`
   * branches on `ctx.isExtended` (mirroring figc4.7's `mod_128` test), so while
   * the link is still extended the §975 v2.0 fallback re-establishes with a
   * *SABME* — the opposite of what a FRMR (which only a pre-v2.2 peer sends)
   * calls for. Forcing version 2.0 (`isExtended = false`) up front — before the
   * actions — makes `Establish_Data_Link` emit a *SABM*; the figure's own later
   * `set_version_2_0` action then re-applies it as a no-op. Mirrors direwolf's
   * FRMR handler, which calls `set_version_2_0` before `establish_data_link`
   * ("Erratum: Need to force v2.0. This is not in flow chart."). Scoped to the
   * `AwaitingV22Connection` `FRMR_received` transition; inert otherwise. Mirrors
   * the C# `Ax25Session.ApplyPreExecutionQuirks` (m0lte/packet.net #269).
   */
  private applyPreExecutionQuirks(match: TransitionSpec): void {
    // ax25spec#128: both FRMR arms of figure C5.2 leave Negotiating with TM201
    // still running. Stop it first.
    if (
      this.context.quirks.ax25Spec128MdlFrmrStopsTm201 &&
      match.from === "Negotiating" &&
      match.on === "FRMR_response_received"
    ) {
      this.scheduler.cancel("TM201");
    }

    if (
      this.context.quirks.ax25Spec45FrmrFallbackReestablishesV20 &&
      this.context.isExtended &&
      match.from === "AwaitingV22Connection" &&
      match.on === "FRMR_received"
    ) {
      this.context.isExtended = false;
    }

    // figc4.6 DM-no-degrade gap (ax25Spec48DmRejectionDegradesToV20): a DM in
    // AwaitingV22Connection has had its match substituted for t14_frmr_received
    // (resolveDmDegradeMatch), so match.on is now FRMR_received and the Spec45
    // branch above already forces v2.0 when Spec45 is on. Key this companion
    // force on the actual DM trigger so Spec48 stays self-contained even if
    // Spec45 is off — without it, Establish_Data_Link would re-send a SABME
    // (still extended) and the degrade would loop against the non-v2.2 peer.
    // Mirrors the C# Ax25Session.ApplyPreExecutionQuirks DM-trigger branch.
    if (
      this.context.quirks.ax25Spec48DmRejectionDegradesToV20 &&
      this.context.isExtended &&
      this.currentTrigger?.name === "DM_received" &&
      match.from === "AwaitingV22Connection"
    ) {
      this.context.isExtended = false;
    }
  }

  /**
   * figc4.6 DM-no-degrade gap (`ax25Spec48DmRejectionDegradesToV20`): when a
   * `DM received` fires in `AwaitingV22Connection` and the quirk is on,
   * substitute the matched DM transition (either F-branch — the F=1
   * `t11_dm_received_yes` teardown *or* the F=0 `t11_dm_received_no` passive
   * drop) for figc4.6's `FRMR received` transition (`t14_frmr_received`), so a DM
   * degrades the link to v2.0 and actively re-establishes via SABM — exactly as
   * the FRMR fallback ({@link Ax25SessionQuirks.ax25Spec45FrmrFallbackReestablishesV20})
   * does for a peer that signals "no v2.2" with an FRMR instead of a DM. The
   * companion {@link applyPreExecutionQuirks} step forces `ctx.isExtended = false`
   * before the actions run, so `Establish_Data_Link` (branches on `isExtended`)
   * emits a SABM.
   *
   * Scope is deliberately tight: only a `DM_received` trigger, only from
   * `AwaitingV22Connection`, only while the link is still extended. A DM received
   * in `AwaitingConnection` (in response to a later SABM) stays a genuine v2.0
   * refusal → `Disconnected` (figc4.2 t03), untouched. If the FRMR transition is
   * somehow absent from the page the original DM match is returned unchanged
   * (defensive — every figc4.6 page carries t14_frmr_received). Mirrors the C#
   * `Ax25Session.ResolveDmDegradeMatch` (m0lte/packet.net Ax25Spec48).
   */
  private resolveDmDegradeMatch(
    match: TransitionSpec,
    page: StatePage,
  ): TransitionSpec {
    if (
      !this.context.quirks.ax25Spec48DmRejectionDegradesToV20 ||
      !this.context.isExtended ||
      match.on !== "DM_received" ||
      match.from !== "AwaitingV22Connection"
    ) {
      return match;
    }

    for (const t of page.transitions) {
      if (t.on === "FRMR_received") return t;
    }

    return match; // defensive: figc4.6 always carries t14_frmr_received
  }

  /**
   * Compute the state a just-committed transition advances to — normally
   * `match.next`, but with the figc4.1/figc4.2 connect-routing defect corrected
   * when `ax25Spec44Mod128ConnectRoutesToV22` is on.
   *
   * figc4.2 routes the `Disconnected` `DL_CONNECT_request`
   * (`t03_dl_connect_request`) *unconditionally* to `AwaitingConnection`, with
   * no version branch — so a v2.2-preferred connect (which the inlined
   * `Establish_Data_Link` correctly sends as a *SABME*, branching on
   * `ctx.isExtended`) ends up parked in the mod-8 establishment state. That
   * state's T1 retry resends a hardcoded SABM (downgrading the link) and it has
   * no FRMR handler (so the §975 v2.0 fallback can't fire). When the quirk is on
   * (default) and the link is extended at dispatch time, the target is rewritten
   * to `AwaitingV22Connection` (figc4.6), which resends SABME on retry and
   * handles the FRMR/DM fallbacks. See {@link Ax25SessionQuirks} for the full
   * rationale, the graphml citation, and the direwolf cross-reference.
   *
   * Scope is deliberately tight: only the exact `Disconnected` DL-CONNECT
   * transition (matched on `from` + `on` + `next`, so it survives a transition-id
   * renumber), only when `ctx.isExtended`. Every other transition is returned
   * unchanged — a mod-8 connect keeps figc4.2's `AwaitingConnection` target, and
   * the figc4.6 FRMR fallback (t14) — which forces version 2.0, clearing
   * `isExtended` — routes to `AwaitingConnection` untouched, so the redirect is
   * self-consistent with the fallback (a later connect from that mod-8 state
   * stays mod-8). Unlike the guard-rewriting quirks (ax25Spec42/43) this
   * rewrites a transition's *target state*. Mirrors the C#
   * `Ax25Session.ResolveNextState` (m0lte/packet.net #268).
   */
  private resolveNextState(match: TransitionSpec): string {
    if (
      this.context.quirks.ax25Spec44Mod128ConnectRoutesToV22 &&
      this.context.isExtended &&
      match.from === "Disconnected" &&
      match.on === "DL_CONNECT_request" &&
      match.next === "AwaitingConnection"
    ) {
      return "AwaitingV22Connection";
    }

    // ax25spec#127: figure C5.2's TM201 retry (retransmit the XID command) is
    // drawn going to Ready; it stays in Negotiating. Matched on the arm's
    // content, not its id.
    if (
      this.context.quirks.ax25Spec127MdlRetryStaysNegotiating &&
      match.from === "Negotiating" &&
      match.on === "TM201_expiry" &&
      match.next === "Ready" &&
      match.actions.some((a) => a.verb === "Retransmit XID Command")
    ) {
      return "Negotiating";
    }

    // ax25spec#132: Ready's XID Command arms answer a command received while
    // negotiating, and the negotiation carries on.
    if (
      this.context.quirks.ax25Spec132MdlAnswersXidCommandWhileNegotiating &&
      this.state === "Negotiating" &&
      match.from === "Ready" &&
      match.on === "XID_command_received"
    ) {
      return "Negotiating";
    }
    return match.next;
  }

  private findMatchingTransition(
    page: StatePage,
    event: Ax25Event,
  ): TransitionSpec | null {
    // ax25spec#132: an XID command received while negotiating is answered by
    // Ready's arms (figure C5.1).
    const from =
      this.answersXidCommandWhileNegotiating(event) ? (this.statePages["Ready"] ?? page) : page;
    for (const t of from.transitions) {
      if (t.on !== event.name) continue;
      if (!this.guards.evaluate(t.guard)) continue;
      return t;
    }
    return null;
  }

  private drainIFrameQueue(): void {
    while (
      this.context.iFrameQueue.length > 0 &&
      this.canTransmitIFrame()
    ) {
      const entry = this.context.iFrameQueue.shift()!;
      this.dispatchWithDerived({
        name: "I_frame_pops_off_queue",
        data: entry.data,
        pid: entry.pid,
      });
    }
  }

  private canTransmitIFrame(): boolean {
    // Only drain the I-frame queue onto the wire from a connected state. Without
    // this gate, data submitted while still establishing (AwaitingConnection /
    // AwaitingV22Connection — figc4.3 t09 buffer-while-connecting) gets popped by
    // the post-dispatch drain and routed into `push_frame_on_queue`, which has no
    // DL_DATA_request trigger to read and throws. Mirrors C# Ax25Session.CanTransmitIFrame
    // (packet.net#263). What the figures queue there (data offered while the data
    // link re-establishes itself; a Layer 3 dial drops it) waits until Connected.
    if (this.state !== "Connected" && this.state !== "TimerRecovery") return false;
    if (this.context.peerReceiverBusy) return false;
    const m = ctxModulus(this.context);
    const outstanding =
      (this.context.vs - this.context.va + m) % m;
    return outstanding < effectiveWindow(this.context);
  }

  private onTimerExpiry(name: TimerName): void {
    this.context.t1HadExpired = name === "T1" ? true : this.context.t1HadExpired;
    this.postEvent({ name: `${name}_expiry` });
  }
}

/** figc4.2 `t16_sabm_received`'s answer: `F := P`, then UA. */
const REACKNOWLEDGE_STEPS: readonly ActionStep[] = [
  { verb: "F := P", kind: "processing" },
  { verb: "UA", kind: "signal_lower" },
];

/**
 * The events made from a frame the peer sent, as opposed to upper-layer
 * primitives, timers and the driver's own internal events. Mirrors the C#
 * `Ax25Session.IsFrameFromPeer`.
 */
const FRAME_EVENT_NAMES: ReadonlySet<string> = new Set([
  "I_received",
  "RR_received",
  "RNR_received",
  "REJ_received",
  "SREJ_received",
  "UI_received",
  "SABM_received",
  "SABME_received",
  "DISC_received",
  "UA_received",
  "DM_received",
  "FRMR_received",
  "XID_received",
  "TEST_received",
  "i_or_s_command_received",
  "all_other_commands",
  "all_other_primitives__from_lower_layer",
  "control_field_error",
  "info_not_permitted_in_frame",
  "u_or_s_frame_length_error",
]);

/**
 * The events made from the peer's I and S frames, the ones that can move a
 * sequence variable; any of them ends `peerCallAnswered`. Mirrors the type
 * test in the C# `Ax25Session.NotePeerCall`.
 */
const SEQUENCE_EVENT_NAMES: ReadonlySet<string> = new Set([
  "I_received",
  "RR_received",
  "RNR_received",
  "REJ_received",
  "SREJ_received",
  "i_or_s_command_received",
]);

/** The PID byte (0 if none) followed by the information field. */
function infoWithPid(frame: Ax25Frame): Uint8Array {
  const bytes = new Uint8Array(frame.info.length + 1);
  bytes[0] = frame.pid ?? 0;
  bytes.set(frame.info, 1);
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

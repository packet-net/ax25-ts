import { type Ax25Frame, xid as buildXid } from "../frame.js";
import {
  CLASSES_OF_PROCEDURES_FULL_DUPLEX,
  CLASSES_OF_PROCEDURES_HALF_DUPLEX,
  encodeXid,
  HDLC_OPTIONAL_FUNCTIONS_DEFAULT,
  octetsToBits,
  type RejectMode,
  tryParseXid,
  type XidParameters,
} from "../xid.js";
import type { MdlSignal, TransitionContext } from "./action-dispatcher.js";
import type { Ax25Event } from "./events.js";
import {
  type Ax25SessionContext,
  createSessionContext,
} from "./session-context.js";
import {
  MDL_STATE_PAGES,
  SdlSessionDriver,
  type TransitionFiredHook,
} from "./session-driver.js";
import type { TimerScheduler } from "./timer-scheduler.js";
import {
  applyNegotiatedParameter,
  applyVersion20Defaults,
  type XidParameter,
} from "./xid-negotiator.js";

/**
 * The runtime driver for the AX.25 v2.2 **management data-link (MDL)** state
 * machine — the XID parameter-negotiation FSM of Appendix C5 (figc5.1 `Ready` /
 * figc5.2 `Negotiating`). It consumes the `MDL-NEGOTIATE Request` poke the
 * data-link side emits after the UA on a v2.2 connect (figc4.6), and drives the
 * single XID command/response exchange that turns SREJ / segmentation / modulo
 * / window / T1 / N2 from config-flag-forced defaults into *negotiated* link
 * parameters.
 *
 * This is a small (2-state) sibling of {@link Ax25Session} / the listener
 * session. It is driven from the same generated tables ({@link MDL_STATE_PAGES})
 * through the same {@link SdlSessionDriver} / {@link ActionDispatcher} /
 * {@link GuardEvaluator} machinery the data-link uses — reusing that
 * infrastructure rather than hand-rolling a second interpreter. The
 * MDL-specific behaviour rides on the dispatcher's injectable MDL hooks (one per
 * kind of box in the figures: the six Initiate, Response and Complete boxes, the
 * XID command and response, the version 2.0 fallback, the MDL→L3 signal sink).
 *
 * **State isolation.** The MDL machine reads/writes `RC` and arms TM201; the
 * data-link session has its own `RC` and T1/T2/T3. To keep the two retry/timer
 * regimes from colliding, the MDL driver runs the generated tables against its
 * *own* {@link Ax25SessionContext} and timer scheduler. The negotiated
 * parameters are applied to the *real* data-link context ({@link linkContext}) —
 * that is the whole point of the exercise. `NM201` (the management retry limit)
 * maps onto the MDL context's `n2`.
 *
 * **Provenance.** The tables are figures C5.1 and C5.2 of AX.25 2.3, with one
 * box per parameter; the §6.3.2 rule behind each box is in
 * {@link xid-negotiator}. Four open defects of the figures are worked around by
 * the `ax25Spec126…`, `127…`, `128…` and `132…` quirks.
 *
 * The TypeScript parity leg of packet.net's
 * `Packet.Ax25.Session.Ax25ManagementDataLink` (m0lte/packet.net#271, v2.2 arc
 * V3 part 2).
 */
export class Ax25ManagementDataLink {
  private readonly driver: SdlSessionDriver;
  private readonly mdlContext: Ax25SessionContext;
  private readonly linkContext: Ax25SessionContext;
  private readonly explicitOffer: XidParameters | undefined;
  private readonly sendFrame: (frame: Ax25Frame) => void;
  private readonly scheduler: TimerScheduler;
  private readonly mdlSignalListeners: Array<(signal: MdlSignal) => void> = [];

  /** The XID command the Initiate boxes are building. */
  private commandBeingBuilt: XidParameters = {};
  /** What the last XID command offered: the response is merged against this. */
  private sentOffer: XidParameters = {};
  /** Was the link mod-128 when that command was sent? */
  private sentWhileExtended = false;
  /** The last XID command sent, for `Retransmit XID Command`. */
  private lastCommand: Ax25Frame | null = null;
  /** Our offer, fixed when the first Response box of a received command runs. */
  private responderOffer: XidParameters = {};
  /** The parameters of the XID command being answered. */
  private responderCommand: XidParameters = {};
  /** The XID response the Response boxes are building. */
  private responseBeingBuilt: XidParameters = {};

  /**
   * Subscribers to the MDL machine's transition-fired observability hook —
   * each is invoked verbatim with the matched {@link TransitionSpec} of the
   * underlying `management_data_link` (Ready/Negotiating) session, the same
   * contract as a data-link {@link SdlSessionDriver}'s `onTransitionFired`. A
   * pure coverage/tracing hook (no MDL behaviour). See {@link onTransitionFired}.
   */
  private readonly transitionFiredListeners: TransitionFiredHook[] = [];

  /**
   * Our XID offer — an explicit set if one was supplied at construction, else
   * derived from the *current* link context (so a context mutated between
   * construction and negotiation is reflected). Used as the "our offer" half of
   * the §6.3.2 merge on both the initiator and responder sides, and as the
   * payload of the XID command/response we emit.
   */
  private get offered(): XidParameters {
    return this.explicitOffer ?? Ax25ManagementDataLink.defaultOfferFor(this.linkContext);
  }

  /**
   * Construct an MDL driver bound to a data-link session's state.
   *
   * @param linkContext The data-link {@link Ax25SessionContext} whose parameters
   *   the negotiation will replace (SREJ / modulo / k / N1 / T1V / N2).
   * @param scheduler The timer scheduler used for TM201. May be shared with the
   *   data-link session's scheduler — TM201 is a distinct timer name, so it does
   *   not collide with T1/T2/T3 — or a dedicated one.
   * @param sendFrame Sink for outgoing frame bytes — the MDL uses it to put the
   *   XID command/response on the wire. Same shape as the session's frame sink.
   * @param offered Our offered XID parameter set (our Rx capability /
   *   preferences) — sent in the XID command and used as the "our offer" half of
   *   the §6.3.2 merge. When omitted, {@link defaultOfferFor} derives a sensible
   *   offer from the current `linkContext`.
   * @param nm201 Maximum number of XID-command retries (§C5.3). Defaults to the
   *   data-link N2 value of `linkContext`.
   */
  constructor(
    linkContext: Ax25SessionContext,
    scheduler: TimerScheduler,
    sendFrame: (frame: Ax25Frame) => void,
    offered?: XidParameters,
    nm201?: number,
  ) {
    this.linkContext = linkContext;
    this.explicitOffer = offered;
    this.sendFrame = sendFrame;
    this.scheduler = scheduler;

    // The MDL machine runs against its own context so its RC / NM201 / TM201
    // bookkeeping never disturbs the live data-link session. NM201 lives in
    // this context's n2; addressing mirrors the link so the XID command is
    // built with the right local/remote (digipeaters omitted — the v1 stack is
    // direct-link only).
    this.mdlContext = createSessionContext(linkContext.local, linkContext.remote);
    this.mdlContext.n2 = nm201 ?? linkContext.n2;
    this.mdlContext.quirks = linkContext.quirks;

    this.driver = new SdlSessionDriver(
      this.mdlContext,
      scheduler,
      {
        // The MDL machine emits no data-link frames; XID goes out via
        // sendXidCommand, FRMR/UA never. A bare sink satisfies the contract.
        sendFrame: () => {
          /* MDL emits no data-link supervisory/U frames directly */
        },
        // The MDL machine raises no DataLinkSignal; its upward primitives are
        // MdlSignals, routed through the mdl.sendMdl hook below.
        emitUpward: () => {
          /* MDL has no DataLinkSignal output */
        },
        // Unmatched events are SDL no-ops (e.g. an XID response in Ready that
        // isn't error-B-shaped, a FRMR in Ready) — never a throw.
        onUnhandledEvent: () => {},
        // Forward the underlying management_data_link machine's transition-fired
        // observability event verbatim so coverage instrumentation can see the
        // MDL's Ready/Negotiating transitions (the harness subscribes via
        // onTransitionFired; see TwoStationHarness / the transition-coverage
        // ledger). A pure observability hook — no MDL behaviour. Mirrors the C#
        // Ax25ManagementDataLink.TransitionFired one-line forward.
        onTransitionFired: (spec, state) => {
          for (const cb of this.transitionFiredListeners) cb(spec, state);
        },
        mdl: {
          initiateNegotiation: (parameter) => this.onInitiate(parameter),
          sendXidCommand: (tx) => this.onXidCommand(tx),
          retransmitXidCommand: () => {
            if (this.lastCommand !== null) this.sendFrame(this.lastCommand);
          },
          completeNegotiation: (parameter, tx) => this.onComplete(parameter, tx),
          respondToNegotiation: (parameter, tx) => this.onRespond(parameter, tx),
          sendXidResponse: (tx) => this.onXidResponse(tx),
          // MDL → Layer 3 primitives.
          sendMdl: (signal) => this.emitMdlSignal(signal),
          // The FRMR arm (figure C5.2) acts on the REAL link, not on the MDL's
          // own context.
          setSegmentorOff: () => {
            this.linkContext.segmenterReassemblerEnabled = false;
          },
          setVersion20Defaults: () => applyVersion20Defaults(this.linkContext),
        },
        // TM201 is left at the dispatcher default (3000 ms — the management
        // analogue of T1; §C5.3 gives no numeric default). We do NOT seed it
        // from linkContext.t1vMs: the MDL driver is built before the data-link
        // connects, and the figc4.x establishment resets T1V afterwards, so a
        // value captured now would be stale. The negotiation outcome is
        // independent of the retry cadence; only the give-up timing depends on
        // TM201, and 3000 ms is the spec's T1 default.
      },
      "Ready",
      MDL_STATE_PAGES,
    );
  }

  /** The real data-link session state the negotiated parameters are applied to. */
  get context(): Ax25SessionContext {
    return this.linkContext;
  }

  /** Current MDL state — `Ready` or `Negotiating`. */
  get state(): string {
    return this.driver.currentState;
  }

  /**
   * True while a negotiation is in progress (the MDL is in `Negotiating`,
   * awaiting the peer's XID response / FRMR / a TM201 retry). The listener /
   * harness uses this to decide whether an inbound XID/FRMR belongs to the MDL
   * or the data-link session.
   */
  get isNegotiating(): boolean {
    return this.driver.currentState === "Negotiating";
  }

  /**
   * Register a callback invoked when the MDL machine raises a Layer-3 signal —
   * `MDL-NEGOTIATE Confirm` or `MDL-ERROR Indicate (A/B/C/D/E)`. Subscribers run
   * synchronously on the posting path; keep handlers fast.
   */
  onMdlSignal(callback: (signal: MdlSignal) => void): void {
    this.mdlSignalListeners.push(callback);
  }

  /** Unregister a callback registered with {@link onMdlSignal}. */
  offMdlSignal(callback: (signal: MdlSignal) => void): void {
    const i = this.mdlSignalListeners.indexOf(callback);
    if (i !== -1) this.mdlSignalListeners.splice(i, 1);
  }

  /**
   * Register a callback fired after a transition of the underlying
   * `management_data_link` (Ready/Negotiating) machine commits — forwarded
   * verbatim from the internal {@link SdlSessionDriver}'s `onTransitionFired`
   * hook (its `spec.from` is `Ready`/`Negotiating`, `spec.id` the codegen
   * transition id). The same contract as a data-link driver's
   * `onTransitionFired`: a pure observability hook (transition-coverage
   * instrumentation, tracing) that adds no MDL behaviour. The TS analogue of the
   * C# `Ax25ManagementDataLink.TransitionFired` event. Lets the conformance
   * harness fold the MDL machine's transitions onto the same behavioural
   * transition-coverage ledger as the data-link states (the Ready/Negotiating
   * state names don't collide with the data-link state names). Subscribers run
   * synchronously on the posting path; keep handlers fast and non-throwing.
   */
  onTransitionFired(callback: TransitionFiredHook): void {
    this.transitionFiredListeners.push(callback);
  }

  /**
   * Start a negotiation — posts `MDL-NEGOTIATE Request`, which (from `Ready`)
   * sends the XID command, starts TM201, and moves to `Negotiating`. This is
   * the handler the data-link side's `MDL-NEGOTIATE Request` poke maps to.
   * Asked for while already negotiating, it is saved (figure C5.2) and starts a
   * second exchange when the first ends; check {@link isNegotiating} first if
   * that is not wanted.
   */
  negotiate(): void {
    this.post({ name: "MDL_NEGOTIATE_request" });
  }

  /**
   * Feed an inbound XID frame to the MDL machine. Routed as an
   * `XID_response_received` event — the MDL `Negotiating` state reacts only to
   * the XID *response* (§C5.3); an XID frame arriving in `Ready` (no command
   * outstanding) is the error-B "unexpected XID response" path. The listener /
   * harness hands the frame here when the MDL owns the exchange.
   */
  onXidReceived(frame: Ax25Frame): void {
    this.post({ name: "XID_response_received", frame });
  }

  /**
   * Feed an inbound FRMR frame to the MDL machine (figure C5.2): a pre-v2.2
   * peer rejecting our XID command. From `Negotiating` a FRMR that rejects the
   * XID (see `frmrRejectsXid`) installs the version 2.0 defaults (§6.3.2 ¶1) and
   * raises MDL-ERROR (E), with no confirm; one that rejects something else ends
   * the negotiation and changes nothing. In `Ready` it is ignored.
   */
  onFrmrReceived(frame: Ax25Frame): void {
    this.post({ name: "FRMR_response_received", frame });
  }

  /**
   * Handle an inbound XID *command* as the **responder** (figure C5.1, XID
   * Command). With P=1, each parameter is merged with our own offer per §6.3.2
   * and applied to our link context, and an XID *response* (F=1) carries the
   * agreed values back, so both stations land on the same result. With P=0 the
   * figure raises MDL-ERROR (A) and sends nothing (packethacking/ax25spec#129).
   * While we are negotiating ourselves the command is still answered at once
   * (`ax25Spec132MdlAnswersXidCommandWhileNegotiating`). Mirrors the C#
   * `Ax25ManagementDataLink.RespondToXidCommand`.
   */
  respondToXidCommand(command: Ax25Frame): void {
    this.post({ name: "XID_command_received", frame: command });
  }

  /**
   * Abandon any exchange: back to `Ready`, TM201 stopped, saved requests
   * forgotten, no signal raised. The listener calls this when the link goes
   * down, since a negotiation means nothing without one. Mirrors the C#
   * `Ax25ManagementDataLink.Stop`.
   */
  stop(): void {
    this.scheduler.cancel("TM201");
    this.driver.stopToState("Ready");
    this.mdlContext.rc = 0;
  }

  private post(event: Ax25Event): void {
    // A caller may replace the link's quirks after construction; follow them.
    this.mdlContext.quirks = this.linkContext.quirks;
    this.driver.postEvent(event);
  }

  /** An `Initiate … Negotiation` box. The first of a request starts afresh. */
  private onInitiate(parameter: XidParameter): void {
    if (parameter === FIRST_PARAMETER) this.commandBeingBuilt = {};
    copyParameter(parameter, this.offered, this.commandBeingBuilt);
  }

  /** `XID Command`: P is the pending bit, which `P := 1` has just set. */
  private onXidCommand(tx: TransitionContext): void {
    this.sentOffer = this.commandBeingBuilt;
    this.sentWhileExtended = this.linkContext.isExtended;
    this.lastCommand = buildXid({
      destination: this.mdlContext.remote,
      source: this.mdlContext.local,
      info: encodeXid(this.sentOffer),
      isCommand: true,
      pollFinal: tx.pending.pfBit ?? true,
    });
    this.sendFrame(this.lastCommand);
  }

  /**
   * A `Complete … Negotiation` box: what we sent against what came back. If the
   * peer has reset the link to mod-8 since (its SABM crossing our command), its
   * answer cannot put the running link back to mod-128.
   */
  private onComplete(parameter: XidParameter, tx: TransitionContext): void {
    if (parameter === FIRST_PARAMETER && this.sentWhileExtended && !this.linkContext.isExtended) {
      this.sentOffer = {
        ...this.sentOffer,
        hdlcOptionalFunctions: {
          ...(this.sentOffer.hdlcOptionalFunctions ?? HDLC_OPTIONAL_FUNCTIONS_DEFAULT),
          modulo128: false,
        },
      };
    }
    applyNegotiatedParameter(
      parameter,
      this.linkContext,
      this.sentOffer,
      parametersOf(tx.event.frame),
    );
  }

  /**
   * A `… Negotiation Response` box: merge, and put the agreed value in the
   * response. Our offer is fixed at the first box, because the merges that
   * follow change the link context it is derived from.
   */
  private onRespond(parameter: XidParameter, tx: TransitionContext): void {
    if (parameter === FIRST_PARAMETER) {
      this.responderOffer = this.offered;
      this.responderCommand = parametersOf(tx.event.frame);
      this.responseBeingBuilt = {};
    }
    applyNegotiatedParameter(
      parameter,
      this.linkContext,
      this.responderOffer,
      this.responderCommand,
    );
    copyParameter(
      parameter,
      Ax25ManagementDataLink.defaultOfferFor(this.linkContext),
      this.responseBeingBuilt,
    );
  }

  /** `XID Response`: F is the pending bit, which `P := 1` has just set. */
  private onXidResponse(tx: TransitionContext): void {
    this.sendFrame(
      buildXid({
        destination: this.mdlContext.remote,
        source: this.mdlContext.local,
        info: encodeXid(this.responseBeingBuilt),
        isCommand: false,
        pollFinal: tx.pending.pfBit ?? true,
      }),
    );
  }

  private emitMdlSignal(signal: MdlSignal): void {
    for (const cb of [...this.mdlSignalListeners]) cb(signal);
  }

  /**
   * Derive a sensible offered XID parameter set from a session context — our
   * current modulo / SREJ capability, window k, N1, T1, N2. Used when the caller
   * doesn't supply an explicit offer. We advertise our capability (mod-128 +
   * SREJ when the context is extended / SREJ-enabled) so the §6.3.2 merge can
   * revert to the lesser against the peer. Mirrors the C#
   * `Ax25ManagementDataLink.DefaultOfferFor`.
   */
  static defaultOfferFor(context: Ax25SessionContext): XidParameters {
    const reject: RejectMode = context.srejEnabled ? "selective" : "implicit";
    return {
      classesOfProcedures: context.halfDuplex
        ? CLASSES_OF_PROCEDURES_HALF_DUPLEX
        : CLASSES_OF_PROCEDURES_FULL_DUPLEX,
      hdlcOptionalFunctions: {
        reject,
        modulo128: context.isExtended,
        // Advertise SREJ-multiframe alongside SREJ. LinBPQ's XID responder
        // (L2Code.c ProcessXIDCommand case 3) REQUIRES the OPSREJMult bit in the
        // command or it rejects the whole XID (BadXID → FRMR) and never
        // negotiates SREJ; direwolf offers it as part of its SREJ "menu". We
        // recover any incoming SREJ regardless of the multi bit, so offering it
        // is the interoperable, harmless choice. Only meaningful when we are
        // actually offering SREJ. Mirrors the C# DefaultOfferFor
        // (SrejMultiframe = context.SrejEnabled).
        srejMultiframe: context.srejEnabled,
        segmenterReassembler: context.segmenterReassemblerEnabled,
      },
      iFieldLengthRxBits: octetsToBits(context.n1),
      windowSizeRx: context.k,
      ackTimerMillis: context.t1vMs,
      retries: context.n2,
    };
  }
}

/** The box the figures draw first in each run of six. */
const FIRST_PARAMETER: XidParameter = "classesOfProcedures";

/** The field of {@link XidParameters} each parameter is carried in. */
const PARAMETER_FIELDS = {
  classesOfProcedures: "classesOfProcedures",
  optionalFunctions: "hdlcOptionalFunctions",
  n1: "iFieldLengthRxBits",
  window: "windowSizeRx",
  retry: "retries",
  t1: "ackTimerMillis",
} as const satisfies Record<XidParameter, keyof XidParameters>;

function copyParameter(
  parameter: XidParameter,
  from: XidParameters,
  to: XidParameters,
): void {
  const field = PARAMETER_FIELDS[parameter];
  Object.assign(to, { [field]: from[field] });
}

/**
 * The parameters an XID frame carries. A missing, empty or malformed
 * information field means none were offered, so each falls to its default
 * (§4.3.3.7 ¶1024).
 */
function parametersOf(frame: Ax25Frame | undefined): XidParameters {
  if (frame === undefined) return {};
  const parsed = tryParseXid(frame.info);
  return parsed.ok ? parsed.parameters : {};
}

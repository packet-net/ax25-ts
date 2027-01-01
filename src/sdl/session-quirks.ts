/**
 * Per-session toggles for deliberate, documented deviations from the AX.25
 * SDL figures, used where a figure is a confirmed upstream spec defect — and,
 * distinctly, where the published *wire format* is under-specified and we match
 * the only known interoperating implementation by default (see
 * {@link Ax25SessionQuirks.segmentFirstCarriesL3Pid}).
 *
 * This is the session-layer analogue of wire-parse pragmatism options: the
 * SDL tables themselves (`ax25sdl`, from `m0lte/ax25sdl`) stay faithful to
 * the published figures — including their defects — so the canonical
 * transcription tracks the in-progress draft. Where a figure is provably
 * wrong, the runtime corrects it here, behind a named flag, rather than
 * diverging the tables.
 *
 * Philosophy mirrors the C# `Ax25SessionQuirks` record (m0lte/packet.net):
 * the {@link defaultSessionQuirks} preset does the spec-*correct* thing so
 * the stack works out of the box; {@link strictlyFaithfulSessionQuirks}
 * turns every quirk off, reproducing the figures exactly as drawn (defects
 * and all) for strict conformance testing.
 *
 * **Two flavours of quirk live here.**
 *
 * (1) **Figure-defect quirks** — name the flag `ax25Spec<issue>…` after the
 * `packethacking/ax25spec` issue it works around (so it is greppable and
 * removable once the spec is fixed), default it to the corrected behaviour,
 * document the spec prose + the de-facto implementation evidence, and open a
 * tracking issue to delete it when `ax25sdl` ships a figure carrying the
 * upstream resolution.
 *
 * (2) **De-facto-interop quirks** — where the spec text is genuinely ambiguous
 * or silent and a single real implementation establishes the de-facto wire
 * format. These are *not* tied to a filed figure-defect issue, so they do
 * **not** take the `ax25Spec<NN>` prefix; name them descriptively after what
 * they do (e.g. {@link Ax25SessionQuirks.segmentFirstCarriesL3Pid}). Default
 * them on (interoperate out of the box) and turn them off under
 * {@link strictlyFaithfulSessionQuirks} (reproduce the figure-literal reading).
 */
export interface Ax25SessionQuirks {
  /**
   * **De-facto-interop quirk (not a figure-defect — no ax25spec issue).**
   * Controls the §6.6 segmentation wire format. AX.25 v2.2 Figure 6.2 draws a
   * segmented I-frame's info field as the 0x08 segmented-PID octet plus a
   * single `FXXXXXXX` F/X octet (First-indicator + 7-bit remaining-count)
   * followed directly by the segment data — there is **no field carrying the
   * original Layer-3 PID** through a segmented series, so a figure-literal
   * reassembly has no way to recover it and must deliver the payload as
   * `PID_NO_LAYER_3` (0xF0). The §6.6 prose ("a two-octet header") is
   * ambiguous enough to admit a second reading, and **Dire Wolf (WB2OSZ) — the
   * only known v2.2 segmenter — takes it**: its *first* segment carries an
   * extra **inner-PID octet** (the original L3 PID) between the F/X octet and
   * the data, which its reassembler reads back so the reassembled payload keeps
   * its original PID (verified byte-exact against `ax25_link.c`
   * `dl_data_request` ~L1330–1410 + `dl_data_indication` ~L2010–2030, and on
   * the wire via packet.net's #177 docker stack).
   *
   * When `true` (default), the runtime emits and expects Dire Wolf's format:
   * the first segment's info field is
   * `[F/X octet][inner-PID = original L3 PID][segment data…]` and subsequent
   * segments are `[F/X octet][segment data…]`; the reassembler reads the inner
   * PID off the first segment and delivers the reassembled payload with that
   * **original L3 PID**. The inner-PID octet counts toward the segment budget —
   * it occupies one of the first segment's N1−1 payload slots, leaving N1−2 for
   * data (Dire Wolf's `DIVROUNDUP(len + 1, N1 − 1)` "+1 for the original PID").
   * This interoperates with Dire Wolf out of the box *and* fixes the
   * figure-literal limitation that the L3 PID is lost across a segmented series.
   *
   * When `false` ({@link strictlyFaithfulSessionQuirks}), the runtime emits and
   * expects the figure-literal format: every segment is
   * `[F/X octet][segment data…]` with no inner-PID octet, and a reassembled
   * payload is delivered as `PID_NO_LAYER_3` (0xF0) — Figure 6.2 exactly as
   * drawn, for strict conformance study.
   *
   * This is a wire-format de-facto-interop quirk, **not** a figc figure defect:
   * there is no filed `ax25spec` issue and it does not take the `ax25Spec<NN>`
   * prefix. The underlying spec gap (Figure 6.2 / §6.6's two-octet header drops
   * the L3 PID; Dire Wolf fills it non-standardly) is a candidate `ax25spec`
   * clarification. Mirrors `Ax25SessionQuirks.SegmentFirstCarriesL3Pid` in
   * m0lte/packet.net (PR #279).
   */
  segmentFirstCarriesL3Pid: boolean;

  /**
   * Ignore the retransmission request carried by a received SREJ sent as a
   * **command**, while still honouring the acknowledgement it carries.
   * Default `true` — matching every surveyed implementation.
   *
   * AX.25 v2.2 §4.3.2.4 says "The SREJ frame is only sent as a response", so
   * a peer that sends one as a command is already off-spec, and no deployed
   * stack acts on receiving one: direwolf omits the path outright
   * (`src/ax25_link.c` `srej_frame`: "Command path has been omitted because
   * SREJ can only be response") and linbpq gates the resend on
   * `if (MSGFLAG & RESP)` (`L2Code.c` SFRAME). Both still process the N(R)
   * acknowledgement, and so do we — this suppresses only the retransmission.
   *
   * It needed a flag because the corrected figc4.5 (`ax25sdl` 0.10.1+ ←
   * `packethacking/ax25spec#65`) gives all four SREJ paths a native
   * single-frame selective retransmit, which makes the command form
   * actionable for the first time. Before that correction the command paths
   * carried only the go-back-N `Invoke Retransmission` that
   * the then-current selective-retransmit workaround skipped, so
   * the command form retransmitted nothing *by accident*. When `false`
   * ({@link strictlyFaithfulSessionQuirks}), the corrected figure runs
   * exactly as drawn and the command form selectively retransmits N(r).
   *
   * Mirrors `Ax25SessionQuirks.SrejCommandIgnored` in packet-net/packet.net
   * (issue #674).
   */
  srejCommandIgnored: boolean;

  /**
   * Drop a repeated copy of the UA that just connected the link, rather than
   * reading it as an unexpected UA and resetting. Default `true`. A
   * de-facto-interop quirk, not a figure defect.
   *
   * figc4.4's connected-state UA arm (`t17_ua_received_*`) raises DL-ERROR and
   * runs Establish Data Link, as §6.5 asks: "A TNC initiates a reset procedure
   * whenever it receives an unexpected UA response frame." The figure keeps no
   * memory of the UA that connected the link, so it cannot tell a second
   * delivery of that UA from a genuinely unexpected one, and the spec does not
   * consider duplicate delivery. A path that delivers every frame twice then
   * never connects: the dialler resets on the copy, sends SABM(E) again, and
   * gets two UAs again. LinBPQ with two AXIP `MAP` lines for one address does
   * exactly that, and a UDP path can duplicate a datagram on its own.
   *
   * When `true`, a UA received in the connected state is dropped if it is byte
   * for byte the UA that took this link from AwaitingConnection or
   * AwaitingV22Connection to Connected, and no other frame from the peer has
   * arrived since; any number of copies are dropped. Anything else still runs
   * the figure: a UA that differs, or one that follows other traffic from the
   * peer (a peer that answered a retried SABM after sending data has really
   * reset, and the figure's reset brings the two ends back into step).
   * LinBPQ discards every UA on a link that is up (`L2Code.c` `SDUFRM`:
   * "DISCARD - PROBABLY REPEAT OF ACK OF SABM") and the Linux kernel drops
   * them too; direwolf and rax25 follow the figure, and
   * {@link ax25Spec114UnexpectedUaIgnored} (on by default) does the same as LinBPQ,
   * subsuming this quirk. When `false` ({@link strictlyFaithfulSessionQuirks})
   * and {@link ax25Spec114UnexpectedUaIgnored} is off too, every UA in the connected
   * state resets the link as drawn.
   *
   * Named after the spec issue it works around,
   * [packethacking/ax25spec#114](https://github.com/packethacking/ax25spec/issues/114),
   * so it can be found and removed once the figure is fixed; packet.net
   * tracks that removal in packet-net/packet.net#880. Called
   * `repeatedConnectUaIgnored` before the rename.
   *
   * Mirrors `Ax25SessionQuirks.Ax25Spec114RepeatedConnectUaIgnored` in
   * packet-net/packet.net (issue #842).
   */
  ax25Spec114RepeatedConnectUaIgnored: boolean;

  /**
   * Drop every UA received while the link is up (Connected or Timer
   * Recovery), rather than reading it as the §6.5 unexpected UA and resetting
   * the link. Default `true`. A de-facto-interop quirk, not a figure defect.
   *
   * A station sends UA only in answer to a SABM, SABME or DISC. On a link that
   * is up this end has none of those outstanding, so a UA that arrives can
   * only be a late or repeated answer to the SABM(E) that set the link up: the
   * answer to a T1 retry of it that was still queued behind a slow transmitter
   * when the first answer arrived, or a second copy from a path that
   * duplicates frames. figc4.4's and figc4.5's UA arms (`t17_ua_received_*`,
   * `t11_ua_received`) reset on it as §6.5 asks, discarding what both ends
   * have queued, and the retry's UA reaches the dialler after the peer's first
   * data, so the reset lands on a link that is carrying traffic (two stations
   * dialling each other at once, packet-net/packet.net#874).
   *
   * When `true`, a UA received in Connected or Timer Recovery is dropped
   * before dispatch, whatever its F bit and whatever the peer sent before it.
   * Nothing else changes: no signal to layer 3, timers and sequence variables
   * as they were, and neither the {@link ax25Spec114RepeatedConnectUaIgnored} nor the
   * {@link ax25Spec50RepeatedConnectSabmReacknowledged} window is touched. This is what
   * LinBPQ does (`L2Code.c` `SDUFRM`: "DISCARD - PROBABLY REPEAT OF ACK OF
   * SABM") and what the Linux kernel does (`ax25_std_in.c`
   * `ax25_std_state3_machine` has no UA case); direwolf and rax25 follow the
   * figure. It subsumes {@link ax25Spec114RepeatedConnectUaIgnored}, which stays for the
   * narrow case on its own.
   *
   * One thing the UA can mean is kept: a peer that follows the figure resets
   * its link on our retry (§6.3.3), answers UA, and sends again from
   * N(S) = 0. Dropping that UA and nothing more would take its restarted
   * frames for duplicates of the ones already delivered, discard them and
   * acknowledge them, and nobody would know (LinBPQ and Linux have that
   * hole). So the dropped UA is remembered, and if the peer's next I frame is
   * numbered 0 with new bytes (PID and information field) while V(r) is not
   * 0, its sequence has restarted and the UA is dispatched then: the figure's
   * reset runs, both ends are told, and the peer's data goes on the new link.
   * A frame numbered 0 with the bytes of the one already taken is a duplicate
   * or a retransmission and is left to the figure as such, and an in-sequence
   * frame past 0 shows the peer carried on, which forgets the UA. When `false`
   * ({@link strictlyFaithfulSessionQuirks}), every UA on an up link resets it
   * as drawn, unless {@link ax25Spec114RepeatedConnectUaIgnored} absorbs it.
   *
   * Named after the spec issue it works around,
   * [packethacking/ax25spec#114](https://github.com/packethacking/ax25spec/issues/114),
   * so it can be found and removed once the figure is fixed; packet.net
   * tracks that removal in packet-net/packet.net#880. Called
   * `unexpectedUaIgnored` before the rename.
   *
   * Mirrors `Ax25SessionQuirks.Ax25Spec114UnexpectedUaIgnored` in
   * packet-net/packet.net (issue #874).
   */
  ax25Spec114UnexpectedUaIgnored: boolean;

  /**
   * Answer a repeat of the peer's connecting SABM or SABME with UA again,
   * rather than reading it as the §6.5 reset and discarding what this end has
   * queued. Default `true`. A de-facto-interop quirk, not a figure defect.
   *
   * A station that sent SABM(E) and did not hear the UA sends it again when T1
   * runs out (§6.3.1). If this end is connected by then, figc4.4's SABM(E) arm
   * (`t14_sabm_received_*`, `t15_sabme_received_*`; figc4.5 the same in Timer
   * Recovery) runs the resetting procedure, as §6.3.3 asks: UA, DL-ERROR (F),
   * and with frames outstanding Discard I Frame Queue and DL-CONNECT
   * indication, V(s) = V(a) = V(r) = 0. The figure keeps no memory of how the
   * link came up, so whatever this end sent after connecting is thrown away,
   * and the peer had already discarded it while it waited. Two stations that
   * dial each other at once and lose one UA of the crossing do exactly this,
   * and so does any call we answer with a banner when our UA is lost.
   *
   * When `true`, the driver notes that it answered a SABM(E) from the peer:
   * one that took it from Disconnected to Connected (figc4.1), one that
   * crossed our own dial in AwaitingConnection or AwaitingV22Connection
   * (figc4.2 / figc4.6 answer it with UA and wait on), or one that reset a
   * connected link, provided the answer left the link at
   * V(s) = V(a) = V(r) = 0 (figc4.5's V(s) = V(a) arms, `t13` / `t14` `_yes`,
   * keep the sequence variables, and re-acknowledging a retry from there would
   * leave this end's V(r) ahead of a peer at zero). While the link is
   * Connected or in Timer Recovery and the peer has sent nothing since that
   * moved a sequence variable (an I, RR, RNR, REJ or SREJ frame), a SABM on a
   * mod-8 link or a SABME on a mod-128 link is answered with UA (F = P) and
   * nothing else happens. The link leaving the connecting and connected states
   * ends that too, but this end re-establishing the link itself does not: a
   * DL-CONNECT request on a link the peer's call had just brought up
   * (packet-net/packet.net#862) puts this end at zero too, so the peer's retry
   * is still safe to answer, and the figure's reset on it would discard what
   * this end queued on the new link with nothing said to its owner (seen on a
   * simulated AFSK channel). Frames that move no sequence variable
   * (UA, XID, UI, TEST) leave the window open, and the P bit makes no
   * difference. The ends stay in step even if the peer did mean a reset: it
   * has sent and acknowledged nothing, so its V(s) = V(r) = 0 match this end's
   * V(a) and V(r), and what this end has outstanding is retransmitted from
   * N(S) = 0. A SABM(E) of the other modulo, or one after an I or S frame from
   * the peer, runs the figure. So does one on a link this end dialled from a
   * peer whose call it never answered (the peer's own SABM(E) lost in a
   * crossing, say): on the wire that is the same frame as a peer that started
   * over, which the node hands to a fresh owner, and the two cannot be told
   * apart at this layer. LinBPQ answers every SABM on a link that has had no I
   * frame yet with UA ("REPEAT OF ORIGINAL SABM COS OTHER END MISSED UA");
   * this is narrower: only from a peer whose call we answered, and closed by
   * any S frame too. When `false` ({@link strictlyFaithfulSessionQuirks}), the
   * repeat resets the link as drawn.
   *
   * Named after the spec issue it works around,
   * [packethacking/ax25spec#50](https://github.com/packethacking/ax25spec/issues/50),
   * so it can be found and removed once the figure is fixed; packet.net
   * tracks that removal in packet-net/packet.net#881. Called
   * `repeatedConnectSabmReacknowledged` before the rename.
   *
   * Mirrors `Ax25SessionQuirks.Ax25Spec50RepeatedConnectSabmReacknowledged`
   * in packet-net/packet.net (issues #856 and #874).
   */
  ax25Spec50RepeatedConnectSabmReacknowledged: boolean;


  /**
   * Work around `packethacking/ax25spec#41`: figc4.7 `Select_T1_Value`
   * folds `(T1V − "Remaining Time on T1 When Last Stopped")` into the
   * smoothed round-trip time without Karn's-algorithm guard. That term is
   * only a valid round-trip sample when T1 was stopped by an
   * acknowledgement of the frame whose transmission armed it. When the
   * frame timed out / was retransmitted (or T1 was otherwise not freshly
   * stopped by an ack), the remaining time is 0 and the "sample"
   * degenerates to the full T1V (= 2·SRT). Since T1V is derived from SRT,
   * feeding it back is self-amplifying: SRT' = 7/8·SRT + 1/8·(2·SRT) =
   * 1.125·SRT, so SRT (and T1V) grow geometrically under sustained loss
   * until `Next T1 <- 2*SRT` overflows.
   *
   * When `true` (default), the SRT IIR update is skipped unless a genuine
   * round-trip was measured this cycle — T1 was running and stopped by an
   * ack, i.e. `T1RemainingWhenLastStopped > 0`. On the timeout/retransmit
   * path SRT is left unchanged (T1V still backs off via the RC term), per
   * Karn. When `false`, the figure runs as drawn (the divergent IIR, for
   * strict conformance study — will overflow under sustained loss). Delete
   * once `ax25sdl` ships a figc4.7 carrying the Karn guard.
   *
   * Mirrors `Ax25SessionQuirks.Ax25Spec41KarnSrtSampling` in
   * m0lte/packet.net (PR #241).
   */
  ax25Spec41KarnSrtSampling: boolean;

  /**
   * Work around `packethacking/ax25spec#42`: figc4.4's out-of-sequence
   * `I_received` SREJ path, when a selective-reject exception is already
   * outstanding, does `N(r) := N(s)` before sending SREJ — so it requests
   * retransmission of the frame that just *arrived* (and was just saved),
   * not the missing gap. With more than one frame outstanding the real gap
   * is never re-requested: the peer keeps resending the already-received
   * frame and the receiver keeps SREJ'ing it, so selective-reject recovery
   * livelocks (V(R) frozen until T1/N2 intervene). direwolf flags the
   * identical erratum (`ax25_link.c`: "The SDL says ask for N(S) which is
   * clearly wrong because that's what we just received") and requests the
   * missing gap instead.
   *
   * When `true` (default), the SREJ target is retargeted from N(S) to V(R)
   * — the next still-missing frame — so the SREJ requests the actual gap.
   * The rewrite fires only on an `I_received` trigger (the sole figure path
   * carrying the `N(r) := N(s)` verb), so it is inert elsewhere. When
   * `false`, the figure runs as drawn (SREJ asks for the just-arrived
   * frame, reproducing the livelock for strict conformance study). Delete
   * once `ax25sdl` ships a figc4.4 requesting the gap.
   *
   * Mirrors `Ax25SessionQuirks.Ax25Spec42SrejTargetsGap` in
   * m0lte/packet.net (PR #246).
   */
  ax25Spec42SrejTargetsGap: boolean;

  /**
   * Work around `packethacking/ax25spec#43`: figc4.4 gates DL-FLOW-OFF's
   * Set-Own-Receiver-Busy/RNR actions on the `Own Receiver Busy? = Yes`
   * branch, so a *not-busy* station receiving DL-FLOW-OFF never enters busy —
   * the primitive can't establish flow control from a clean state. §6.4.10
   * (entering a busy condition → RNR) and the correct FLOW-ON mirror put the
   * actions on the `No` (not-busy) branch. When `true` (default), the
   * `own_receiver_busy` guard is inverted for the `DL_FLOW_OFF_request`
   * trigger only (inert elsewhere). No de-facto corroboration (neither
   * direwolf nor linbpq implements DL-FLOW-OFF); rests on the §6.4.10 prose +
   * the figure contradicting its own primitive. Mirrors
   * `Ax25SessionQuirks.Ax25Spec43DlFlowOffEntersBusy` in m0lte/packet.net ←
   * packethacking/ax25spec#43.
   */
  ax25Spec43DlFlowOffEntersBusy: boolean;

  /**
   * Work around `packethacking/ax25spec#44`: figc4.1/figc4.2 route the
   * `Disconnected` `DL-CONNECT request` path *unconditionally* to
   * `AwaitingConnection` — `Establish Data Link` → `Set Layer 3 Initiated` →
   * Awaiting Connection — with **no version branch**, regardless of modulo.
   * (Verified against the authoritative graphml `DataLink_Disconnected.graphml`
   * in `m0lte/ax25sdl`: the initiator's DL-CONNECT edge has no modulo test;
   * version routing exists only on the *responder* SABM/SABME-received side.)
   * That is a faithful transcription of a defective figure: a v2.2-preferred
   * connect sends a SABME (the figc4.7 `Establish_Data_Link` subroutine — inlined
   * in the TS dispatcher — *does* branch on `mod_128`/`isExtended` and emits
   * SABME), but then parks in `AwaitingConnection` (figc4.2) instead of
   * `AwaitingV22Connection` (figc4.6).
   *
   * Two real bugs follow from the mis-routing — both fixed by this redirect:
   * (1) `AwaitingConnection`'s T1-expiry retry sends a hardcoded `SABM (P==1)`
   * (figc4.2 `t05_t1_expiry_no` → `SABMPEqEq1`), so a lost initial SABME
   * *downgrades the link to mod-8* on the first retry; and (2)
   * `AwaitingConnection` has *no `FRMR_received` handler at all*, so the §975
   * fallback (a pre-v2.2 peer FRMRs our SABME → drop to v2.0/SABM) cannot fire.
   * `AwaitingV22Connection` (figc4.6) handles both correctly: `t13_t1_expiry_no`
   * resends `SABME (P=1)`; `t14_frmr_received` sets version 2.0, re-establishes,
   * and moves to `AwaitingConnection`; `t11_dm_received_yes` tears down (§975 DM
   * case); `t12_ua_received_*` completes the mod-128 connection.
   *
   * When `true` (default), a `DL_CONNECT_request` firing in `Disconnected` while
   * the link is extended (`ctx.isExtended`) has its transition target rewritten
   * from `AwaitingConnection` to `AwaitingV22Connection`; a mod-8 connect
   * (`isExtended === false`) is unchanged. Keying on `isExtended` at dispatch
   * time is self-consistent with the FRMR fallback: figc4.6 `t14` sets version
   * 2.0 (`isExtended = false`) before re-establishing, so the subsequent SABM
   * connect naturally stays mod-8. When `false`, the figure runs as drawn (a
   * mod-128 connect parks in `AwaitingConnection` and downgrades on retry — for
   * strict conformance study). Unlike the guard-rewriting quirks this rewrites a
   * transition's *target state* (in {@link SdlSessionDriver}'s dispatch path,
   * `resolveNextState`), scoped to the single `Disconnected` DL-CONNECT
   * transition under `isExtended`. De-facto corroboration: direwolf's author hit
   * the identical defect — `ax25_link.c` ~L1060 `enter_new_state(S, S->modulo ==
   * 128 ? state_5_awaiting_v22_connection : state_1_awaiting_connection)` with
   * the comment "Original always sent SABM and went to state 1 … my
   * enhancement". Delete once `ax25sdl` ships a figc4.1/figc4.2 carrying the
   * version branch. Mirrors `Ax25SessionQuirks.Ax25Spec44Mod128ConnectRoutesToV22`
   * in m0lte/packet.net (PR #268).
   */
  ax25Spec44Mod128ConnectRoutesToV22: boolean;

  /**
   * Work around `packethacking/ax25spec#45`: figc4.6's `FRMR received` handler
   * (t14) draws `Establish Data Link` *before* `set_version_2_0`. The inlined
   * `Establish_Data_Link` branches on `ctx.isExtended` (mirroring figc4.7's
   * `mod_128` test), so while the link is still extended the §975 v2.0 fallback
   * re-establishes with a **SABME** — but a FRMR (which only a pre-v2.2 peer
   * sends) is precisely the signal to drop to v2.0/SABM. So the fallback as drawn
   * fails against a real v2.0 peer (it re-sends SABME → another FRMR/DM) and
   * produces a modulo split against a v2.2 peer (re-establish SABME, but the
   * initiator proceeds mod-8 via the later `set_version_2_0`).
   *
   * When `true` (default), the `AwaitingV22Connection` `FRMR_received` transition
   * forces version 2.0 (`isExtended = false`) *before* its actions run (in
   * {@link SdlSessionDriver}'s dispatch path, `applyPreExecutionQuirks`), so
   * `Establish_Data_Link` emits a **SABM** and the fallback genuinely
   * re-establishes as v2.0; the figure's own later `set_version_2_0` is then a
   * no-op. When `false`, the figure runs as drawn (re-establish SABME). De-facto
   * corroboration: direwolf's FRMR handler calls `set_version_2_0` before
   * `establish_data_link` ("Erratum: Need to force v2.0. This is not in flow
   * chart." — `ax25_link.c`, state_5). Only meaningful once
   * {@link Ax25SessionQuirks.ax25Spec44Mod128ConnectRoutesToV22} makes figc4.6
   * reachable by an initiator. Delete once `ax25sdl` ships a figc4.6 t14 with the
   * actions reordered. Mirrors
   * `Ax25SessionQuirks.Ax25Spec45FrmrFallbackReestablishesV20` in
   * m0lte/packet.net (PR #269).
   */
  ax25Spec45FrmrFallbackReestablishesV20: boolean;

  /**
   * Work around `packethacking/ax25spec#48` — the figc4.6 `DM received`
   * no-degrade gap. figc4.6's `AwaitingV22Connection` `DM received` handler
   * splits on the P/F bit of the DM and only the `F=0` branch
   * (`t11_dm_received_no`) drops back toward v2.0 (→ `AwaitingConnection`); the
   * `F=1` branch (`t11_dm_received_yes`) treats the DM as a §975 connection
   * *refusal* and tears the link down to `Disconnected` with **no fallback** —
   * leaving `ctx.isExtended` stuck `true`. But a DM is precisely the signal that
   * the peer cannot do v2.2 (it does not recognise our SABME), and a peer that
   * DMs our *polled* SABME (P=1) correctly answers **F=1** — so a real non-v2.2
   * peer that refuses SABME with DM(F=1) hits the teardown branch and our
   * v2.2-preferred connect dies instead of degrading. (Verified on the wire:
   * XRouter answers our SABME(P=1) with DM(F=1) and figc4.6 routes it straight to
   * `Disconnected` — packet.net interop `XrouterViaNetsimExtendedMode`.) This is
   * the DM analogue of the FRMR fallback
   * ({@link Ax25SessionQuirks.ax25Spec45FrmrFallbackReestablishesV20}): a
   * pre-v2.2 peer signals "no v2.2" with *either* an FRMR (BPQ) *or* a DM
   * (XRouter), and both must degrade to v2.0/SABM rather than fail.
   *
   * When `true` (default), a `DM_received` firing in `AwaitingV22Connection` —
   * for **either F=0 or F=1** — is treated exactly like the figc4.6
   * `t14_frmr_received` v2.0 fallback: version 2.0 is forced (`ctx.isExtended =
   * false`) and the link is re-established via **SABM** (the matched DM
   * transition is rewritten to run `t14_frmr_received`'s action chain — SRT
   * reset, `Establish_Data_Link` → SABM since the link is now mod-8, `Set Layer 3
   * Initiated`, `set_version_2_0` — and lands in `AwaitingConnection`, the v2.0
   * path). So *any* DM to our SABME means "peer can't do v2.2, retry mod-8",
   * never a refusal. When `false` ({@link strictlyFaithfulSessionQuirks}), the
   * figure runs as drawn: DM(F=0) drops to `AwaitingConnection` with no
   * re-establish and DM(F=1) tears down to `Disconnected` (the §975 refusal, for
   * strict conformance study).
   *
   * **Scope is the extended-connect state only.** A DM received in
   * `AwaitingConnection` (in response to a subsequent *SABM*) stays a genuine
   * v2.0 refusal → `Disconnected` (figc4.2 t03), unchanged — the quirk is keyed
   * on `from === "AwaitingV22Connection"`, so it is inert once the fallback has
   * already dropped us to the mod-8 path. Like
   * {@link Ax25SessionQuirks.ax25Spec44Mod128ConnectRoutesToV22} /
   * {@link Ax25SessionQuirks.ax25Spec45FrmrFallbackReestablishesV20}, this
   * rewrites a transition in {@link SdlSessionDriver}'s dispatch path (the matched
   * DM transition is substituted for the FRMR one in `resolveDmDegradeMatch`, and
   * `isExtended` is forced before the actions run in `applyPreExecutionQuirks` so
   * `Establish_Data_Link` emits SABM). Only meaningful once
   * {@link Ax25SessionQuirks.ax25Spec44Mod128ConnectRoutesToV22} makes figc4.6
   * reachable by an initiator. De-facto corroboration: direwolf's author hit the
   * analogous figc4.6 no-degrade gap and made his initiator fall back rather than
   * honour the figure-literal teardown. Delete once `ax25sdl` ships a figc4.6
   * carrying the DM-degrades-to-v2.0 resolution. Mirrors
   * `Ax25SessionQuirks.Ax25Spec48DmRejectionDegradesToV20` in m0lte/packet.net
   * (the C# property is renamed from the placeholder `Ax25Spec46…`; ax25spec#46
   * is an unrelated issue, #48 is the real upstream number).
   */
  ax25Spec48DmRejectionDegradesToV20: boolean;

  /**
   * Work around `packethacking/ax25spec#126`: the management data-link figures
   * (C5.1, C5.2) clear a retry count as `AV`, increment it as `RC` and test it
   * as `AC` against NM201. Run as drawn, `AC` never changes, so the XID retry
   * limit is never reached.
   *
   * When `true` (default) the three are one counter: `AV := 0` clears `RC`, and
   * `AC > NM201` reads it after the increment the same arm makes, so the XID
   * command goes out NM201 + 1 times in all, as it always has. When `false`
   * ({@link strictlyFaithfulSessionQuirks}) they are three separate variables.
   * Delete once the figures name one variable. Mirrors
   * `Ax25SessionQuirks.Ax25Spec126MdlRetryCountIsOneCounter` in
   * packet-net/packet.net.
   */
  ax25Spec126MdlRetryCountIsOneCounter: boolean;

  /**
   * Work around `packethacking/ax25spec#127`: figure C5.2 sends the TM201
   * expiry retry (retransmit the XID command, start TM201) to `Ready`, where a
   * late XID response is an unexpected one (error B) and a second TM201 expiry
   * has no arm.
   *
   * When `true` (default) the retry stays in `Negotiating`. When `false`
   * ({@link strictlyFaithfulSessionQuirks}) it goes to `Ready` as drawn. Delete
   * once the figure keeps the retry in Negotiating. Mirrors
   * `Ax25SessionQuirks.Ax25Spec127MdlRetryStaysNegotiating` in
   * packet-net/packet.net.
   */
  ax25Spec127MdlRetryStaysNegotiating: boolean;

  /**
   * Work around `packethacking/ax25spec#128`: the FRMR response arms of figure
   * C5.2 go to `Ready` without stopping TM201, which then expires in `Ready`
   * where it has no arm.
   *
   * When `true` (default) both FRMR arms stop TM201 first. The MDL-ERROR (E)
   * the Yes arm raises is left as drawn: C5.3 does not define code E, and the
   * listener treats anything but a confirm as "not negotiated". When `false`
   * ({@link strictlyFaithfulSessionQuirks}) TM201 keeps running. Delete once
   * the figure stops TM201 on both arms. Mirrors
   * `Ax25SessionQuirks.Ax25Spec128MdlFrmrStopsTm201` in packet-net/packet.net.
   */
  ax25Spec128MdlFrmrStopsTm201: boolean;

  /**
   * Work around `packethacking/ax25spec#132`: figure C5.2 saves an XID command
   * received while negotiating, so it goes unanswered until our own exchange
   * ends.
   *
   * When `true` (default) it is answered at once by Ready's XID Command arms
   * (figure C5.1) and the negotiation carries on, which is what an answering
   * station has always done. When `false`
   * ({@link strictlyFaithfulSessionQuirks}) it is saved as drawn. Delete once
   * the figure answers it. Mirrors
   * `Ax25SessionQuirks.Ax25Spec132MdlAnswersXidCommandWhileNegotiating` in
   * packet-net/packet.net.
   */
  ax25Spec132MdlAnswersXidCommandWhileNegotiating: boolean;

  /**
   * Work around `packethacking/ax25spec#9`: the figures only reset the retry
   * counter RC on the Timer-Recovery checkpoint branch where *everything* is
   * acknowledged (figc4.5's RR-response F=1 path with V(S)=V(A) → Connected;
   * re-entry re-initialises RC). The partial-ack branch (V(S)≠V(A) → invoke
   * retransmission, stay in Timer Recovery) never touches RC — and under
   * sustained bulk transfer the sender almost always has fresh I-frames in
   * flight when the F=1 lands, so it lives in Timer Recovery indefinitely while
   * making continuous forward progress, RC ratcheting +1 on every T1 hiccup and
   * never resetting. After N2 *lifetime* hiccups — not N2 *consecutive*
   * failures — the link is declared dead (`t21_t1_expiry_yes_no`: DL-ERROR I →
   * DM → Disconnected) even though acks were flowing seconds earlier. Reproduced
   * by packet.net's `tools/Packet.LinkBench` on net-sim: a 32 KiB transfer at
   * 1200 baud half-duplex died mid-transfer at the 10th T1 expiry, ~200 s into a
   * link that was progressing the whole time.
   *
   * When `true` (default), a T1 expiry that follows V(A)-advancing progress
   * since the previous T1 expiry clamps RC to 1 *before* the figures' `RC = N2?`
   * guard is evaluated — the peer acknowledging *new* data is exactly the proof
   * RC exists to test ("they can hear us, and we can hear them"), so that expiry
   * starts a fresh consecutive-failure run instead of continuing a lifetime
   * tally. RC then counts *consecutive* recovery failures, and a genuinely dead
   * link still exhausts N2 (no progress → no clamps). When `false`
   * ({@link strictlyFaithfulSessionQuirks}), the figures run as drawn (RC
   * ratchets across a working link — strict conformance study).
   *
   * The clamp deliberately happens at T1-expiry time and goes to 1, not to 0 at
   * ack time: RC==0 is also the figures' Karn signal to `Select_T1`'s sampling
   * branch ("no retransmission in progress — the round trip is clean"), so
   * zeroing RC mid-recovery would feed retransmit-polluted samples into the SRT
   * estimator and corrupt T1V (it measurably wedged the SREJ-under-loss suite
   * that way). De-facto corroboration: rax25 (Thomas Habets, who filed #9) ships
   * the equivalent fix — `state.rs` resets `rc` on every `va` update — with
   * before/after pcaps on a 75 % loss channel in the issue (rax25's RC plays no
   * role in its RTT estimation, so it can reset eagerly; ours clamps lazily for
   * Karn's sake). Two-step consumption in {@link SdlSessionDriver}: a committed
   * transition that advanced V(A) sets a "progress since last T1 expiry" flag;
   * the next `T1_expiry` clamps RC to 1 before the `RC === N2` guard runs.
   * Delete once `ax25spec` resolves #9 and `ax25sdl` ships figures carrying the
   * reset. Mirrors `Ax25SessionQuirks.Ax25Spec9AckProgressResetsRc` in
   * m0lte/packet.net (feat/link-bench).
   */
  ax25Spec9AckProgressResetsRc: boolean;

  /**
   * Enforce the Selective-Repeat window-wrap invariant for
   * `packethacking/ax25spec#13`: when SREJ is enabled, the send window k must
   * satisfy `k <= modulus/2` (<= 4 for mod-8, <= 64 for mod-128). Selective
   * Repeat keys retransmission-recovery state by the bare N(S), so the sender
   * and receiver windows must not overlap modulo the sequence space (the 2*W <=
   * modulus bound). AX.25 lets `k` range to modulus-1 (fine for go-back-N, which
   * buffers no out-of-order frames), and the figures never enforce the tighter
   * Selective-Repeat bound, so a session running SREJ with `k > modulus/2` can,
   * under loss, **silently deliver a stale stored I-frame from the previous ring
   * cycle** (same N(S), exactly `modulus` frames back) in place of the live
   * frame — exact-length, wrong-content payload corruption. Reproduced by
   * packet.net's tools/Packet.LinkBench: at mod-8, 5% loss, SREJ on, corruption
   * appears at k>=5 and is absent at k<=4 (m0lte/packet.net#393).
   *
   * When `true` (default), {@link effectiveWindow} caps the outstanding-I-frame
   * window at `modulus/2` whenever {@link Ax25SessionContext.srejEnabled} is set
   * — both the `vs_eq_va_plus_k` guard / the I-frame-queue drain (send side) AND
   * the `vr_lt_ns_lt_vr_plus_k` receive-window guard honour the cap, so no
   * more than `modulus/2` frames are ever outstanding/accepted and two in-flight
   * frames can never share an N(S). A configured `k` above the cap runs at the
   * safe window while SREJ is in effect (the configured value is untouched and
   * applies again on a go-back-N link). When `false`
   * ({@link strictlyFaithfulSessionQuirks}), the figures run as drawn — SREJ at
   * `k > modulus/2` is permitted and corrupts under loss, for conformance study.
   * Mirrors `Ax25SessionQuirks.Ax25Spec13ClampSrejWindowToHalfModulus` in
   * m0lte/packet.net.
   */
  ax25Spec13ClampSrejWindowToHalfModulus: boolean;
}

/**
 * Default preset — spec-*correct* behaviour (all quirks on). This is what
 * a session uses unless explicitly configured otherwise. Mirrors
 * `Ax25SessionQuirks.Default` in m0lte/packet.net.
 */
export const defaultSessionQuirks: Ax25SessionQuirks = {
  segmentFirstCarriesL3Pid: true,
  srejCommandIgnored: true,
  ax25Spec114RepeatedConnectUaIgnored: true,
  ax25Spec114UnexpectedUaIgnored: true,
  ax25Spec50RepeatedConnectSabmReacknowledged: true,
  ax25Spec41KarnSrtSampling: true,
  ax25Spec42SrejTargetsGap: true,
  ax25Spec43DlFlowOffEntersBusy: true,
  ax25Spec44Mod128ConnectRoutesToV22: true,
  ax25Spec45FrmrFallbackReestablishesV20: true,
  ax25Spec48DmRejectionDegradesToV20: true,
  ax25Spec126MdlRetryCountIsOneCounter: true,
  ax25Spec127MdlRetryStaysNegotiating: true,
  ax25Spec128MdlFrmrStopsTm201: true,
  ax25Spec132MdlAnswersXidCommandWhileNegotiating: true,
  ax25Spec9AckProgressResetsRc: true,
  ax25Spec13ClampSrejWindowToHalfModulus: true,
};

/**
 * Every quirk off — execute the SDL figures exactly as drawn, including
 * known defects. For strict conformance testing against the published
 * figures, not for on-air use. Mirrors `Ax25SessionQuirks.StrictlyFaithful`
 * in m0lte/packet.net.
 */
export const strictlyFaithfulSessionQuirks: Ax25SessionQuirks = {
  segmentFirstCarriesL3Pid: false,
  srejCommandIgnored: false,
  ax25Spec114RepeatedConnectUaIgnored: false,
  ax25Spec114UnexpectedUaIgnored: false,
  ax25Spec50RepeatedConnectSabmReacknowledged: false,
  ax25Spec41KarnSrtSampling: false,
  ax25Spec42SrejTargetsGap: false,
  ax25Spec43DlFlowOffEntersBusy: false,
  ax25Spec44Mod128ConnectRoutesToV22: false,
  ax25Spec45FrmrFallbackReestablishesV20: false,
  ax25Spec48DmRejectionDegradesToV20: false,
  ax25Spec126MdlRetryCountIsOneCounter: false,
  ax25Spec127MdlRetryStaysNegotiating: false,
  ax25Spec128MdlFrmrStopsTm201: false,
  ax25Spec132MdlAnswersXidCommandWhileNegotiating: false,
  ax25Spec9AckProgressResetsRc: false,
  ax25Spec13ClampSrejWindowToHalfModulus: false,
};

/**
 * The `packethacking/ax25spec` issue behind an `ax25Spec<N>...` quirk, with
 * the packet.net issue that tracks the quirk's removal where there is one.
 */
export interface Ax25SpecIssue {
  /** The `packethacking/ax25spec` issue number, the `N` in the quirk's name. */
  readonly issue: number;
  /** Link to that issue. */
  readonly url: string;
  /** The packet-net/packet.net issue tracking this quirk's removal, if any. */
  readonly removalTrackedIn?: number;
}

const specIssue = (issue: number, removalTrackedIn?: number): Ax25SpecIssue =>
  Object.freeze({
    issue,
    url: `https://github.com/packethacking/ax25spec/issues/${issue}`,
    ...(removalTrackedIn === undefined ? {} : { removalTrackedIn }),
  });

/**
 * Every quirk named after a `packethacking/ax25spec` issue, keyed by quirk
 * name, so the issue reference lives in code and a test can hold it to the
 * number in the name. A quirk whose name starts `ax25Spec<N>` is listed here
 * and nothing else is. Mirrors `Ax25SessionQuirks.SpecIssues` (built from the
 * `[Ax25SpecIssue]` attributes) in packet-net/packet.net.
 */
export const sessionQuirkSpecIssues: Readonly<
  Partial<Record<keyof Ax25SessionQuirks, Ax25SpecIssue>>
> = Object.freeze({
  ax25Spec9AckProgressResetsRc: specIssue(9),
  ax25Spec13ClampSrejWindowToHalfModulus: specIssue(13),
  ax25Spec41KarnSrtSampling: specIssue(41),
  ax25Spec42SrejTargetsGap: specIssue(42),
  ax25Spec43DlFlowOffEntersBusy: specIssue(43),
  ax25Spec44Mod128ConnectRoutesToV22: specIssue(44),
  ax25Spec45FrmrFallbackReestablishesV20: specIssue(45),
  ax25Spec48DmRejectionDegradesToV20: specIssue(48),
  ax25Spec50RepeatedConnectSabmReacknowledged: specIssue(50, 881),
  ax25Spec114RepeatedConnectUaIgnored: specIssue(114, 880),
  ax25Spec114UnexpectedUaIgnored: specIssue(114, 880),
  ax25Spec126MdlRetryCountIsOneCounter: specIssue(126),
  ax25Spec127MdlRetryStaysNegotiating: specIssue(127),
  ax25Spec128MdlFrmrStopsTm201: specIssue(128),
  ax25Spec132MdlAnswersXidCommandWhileNegotiating: specIssue(132),
});

---- MODULE AccountSwitchHandoffCompaction ----
\* Formal decision model for unified Antigravity handoff Brief assembly and compaction tiers:
\*   apps/server/src/services/oar/handoff-compaction-policy.ts
\*   apps/server/src/services/oar/oar-session-handoff.ts
\*   apps/server/src/services/providers/automatic-account-switch.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "summarizeOnExhausted"      runs the handoff summary on the exhausted old worker account
\*   "lightPromptOnCold"         sends the light continue prompt on a cold (non-native) open
\*   "lightPromptWithFollowup"   sends the light continue prompt when owner follow-up is queued
\*   "ignoreLargeContext"        uses direct Brief for an over-threshold large context instead of summary
\*   "directOnUnknown"           treats unknown context tokens as direct instead of summary

EXTENDS Naturals

CONSTANT Mut

ContextBuckets == {"underHalf", "midBand", "overShadow", "unknown"}
Tiers == {"direct", "idle_compact", "summary"}

VARIABLES
  phase,
  contextBucket,
  sameNative,
  hasFollowup,
  tier,
  lightSent,
  summarizedOnOldWorker

vars == <<phase, contextBucket, sameNative, hasFollowup, tier, lightSent, summarizedOnOldWorker>>

TypeOK ==
  /\ phase \in {"init", "sent"}
  /\ contextBucket \in ContextBuckets
  /\ sameNative \in BOOLEAN
  /\ hasFollowup \in BOOLEAN
  /\ tier \in Tiers
  /\ lightSent \in BOOLEAN
  /\ summarizedOnOldWorker \in BOOLEAN

Init ==
  /\ phase = "init"
  /\ contextBucket = "underHalf"
  /\ sameNative = FALSE
  /\ hasFollowup = FALSE
  /\ tier = "direct"
  /\ lightSent = FALSE
  /\ summarizedOnOldWorker = FALSE

ChooseAndSend ==
  /\ phase = "init"
  /\ \E b \in ContextBuckets, sn \in BOOLEAN, f \in BOOLEAN :
       LET effBucket == IF Mut = "ignoreLargeContext" THEN "overShadow" ELSE b
           effSameNative ==
             IF Mut = "lightPromptOnCold" THEN FALSE
             ELSE IF Mut = "lightPromptWithFollowup" THEN TRUE
             ELSE sn
           effFollowup ==
             IF Mut = "lightPromptWithFollowup" THEN TRUE
             ELSE IF Mut = "lightPromptOnCold" THEN FALSE
             ELSE f
           effLight ==
             IF Mut = "lightPromptOnCold" \/ Mut = "lightPromptWithFollowup" THEN TRUE
             ELSE (effSameNative /\ ~effFollowup)
           effTier ==
             IF Mut = "ignoreLargeContext" THEN "direct"
             ELSE IF effBucket = "overShadow" THEN "summary"
             ELSE IF effBucket = "midBand" THEN "idle_compact"
             ELSE IF effBucket = "unknown" THEN (IF Mut = "directOnUnknown" THEN "direct" ELSE "summary")
             ELSE "direct"
       IN
       /\ contextBucket' = effBucket
       /\ sameNative' = effSameNative
       /\ hasFollowup' = effFollowup
       /\ tier' = effTier
       /\ lightSent' = effLight
       /\ summarizedOnOldWorker' = (Mut = "summarizeOnExhausted")
       /\ phase' = "sent"

Next == ChooseAndSend \/ (phase = "sent" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

InvNoSummaryOnExhaustedWorker == (summarizedOnOldWorker = FALSE)
InvLightPromptOnlyOnNativeResume == (lightSent => sameNative)
InvOwnerFollowupNeverDropped == (hasFollowup => ~lightSent)
InvLargeContextUsesSummary == (contextBucket = "overShadow" => tier = "summary")
InvUnknownContextNotAssumedSmall == (contextBucket = "unknown" => tier /= "direct")

=============================================================================

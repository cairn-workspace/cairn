---- MODULE PassiveQuotaRefresh ----
EXTENDS Naturals

CONSTANT Mut

VARIABLES
  clock,
  accountVer,
  modelVer,
  lastObservedAt,
  lastObservedVer,
  probeInFlight,
  probeStartedAt,
  dirty,
  backoffLevel

vars == <<
  clock,
  accountVer,
  modelVer,
  lastObservedAt,
  lastObservedVer,
  probeInFlight,
  probeStartedAt,
  dirty,
  backoffLevel
>>

MaxClock == 4
MaxBackoff == 4

Init ==
  /\ clock = 1
  /\ accountVer = 0
  /\ modelVer = 0
  /\ lastObservedAt = 0
  /\ lastObservedVer = 0
  /\ probeInFlight = FALSE
  /\ probeStartedAt = 0
  /\ dirty = FALSE
  /\ backoffLevel = 0

Tick ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<accountVer, modelVer, lastObservedAt, lastObservedVer, probeInFlight, probeStartedAt, dirty, backoffLevel>>

PassiveObserve ==
  /\ lastObservedVer < MaxClock
  /\ accountVer' = clock
  /\ lastObservedAt' = clock
  /\ lastObservedVer' = clock
  /\ dirty' = IF Mut = "passiveMarksDirty" THEN TRUE ELSE dirty
  /\ UNCHANGED <<clock, modelVer, probeInFlight, probeStartedAt, backoffLevel>>

StartActiveProbe ==
  /\ ~probeInFlight
  /\ probeInFlight' = TRUE
  /\ probeStartedAt' = clock
  /\ UNCHANGED <<clock, accountVer, modelVer, lastObservedAt, lastObservedVer, dirty, backoffLevel>>

FinishActiveProbeSuccess ==
  /\ probeInFlight
  /\ probeInFlight' = FALSE
  /\ modelVer' = IF modelVer < 2 THEN modelVer + 1 ELSE modelVer
  /\ backoffLevel' = IF backoffLevel > 0 THEN backoffLevel - 1 ELSE 0
  /\ accountVer' =
       IF probeStartedAt < lastObservedAt /\ Mut /= "staleOverwritesLive"
       THEN accountVer
       ELSE probeStartedAt
  /\ UNCHANGED <<clock, lastObservedAt, lastObservedVer, probeStartedAt, dirty>>

FinishActiveProbe429 ==
  /\ probeInFlight
  /\ probeInFlight' = FALSE
  /\ backoffLevel' = IF backoffLevel < MaxBackoff THEN backoffLevel + 1 ELSE MaxBackoff
  /\ UNCHANGED <<clock, accountVer, modelVer, lastObservedAt, lastObservedVer, probeStartedAt, dirty>>

Next ==
  \/ Tick
  \/ PassiveObserve
  \/ StartActiveProbe
  \/ FinishActiveProbeSuccess
  \/ FinishActiveProbe429

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ clock \in 1..MaxClock
  /\ accountVer \in 0..MaxClock
  /\ modelVer \in 0..2
  /\ lastObservedAt \in 0..MaxClock
  /\ lastObservedVer \in 0..MaxClock
  /\ probeInFlight \in BOOLEAN
  /\ probeStartedAt \in 0..MaxClock
  /\ dirty \in BOOLEAN
  /\ backoffLevel \in 0..MaxBackoff

NoStaleOverwrite == accountVer >= lastObservedVer
PassiveNeverMarksDirty == ~dirty
BackoffBounded == backoffLevel <= MaxBackoff
====

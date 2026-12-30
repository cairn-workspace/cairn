---- MODULE AgentBrowserProvisioning ----
\* Formal lifecycle model for Cairn's managed agent-browser + Chrome provisioner
\* (apps/daemon/src/backend/agent-browser-provisioner.ts).

\* Negative controls (Mut): "keepRetryOnStop", "armRetryWhileInFlight", "keepRetryWhenReady".

EXTENDS Integers

CONSTANT Mut

VARIABLES
  platform,
  browserReady,
  chromeReady,
  systemChrome,
  attemptInFlight,
  retryArmed,
  stopped

vars == <<platform, browserReady, chromeReady, systemChrome, attemptInFlight, retryArmed, stopped>>

Init ==
  /\ platform \in {"darwin", "linux"}
  /\ browserReady = FALSE
  /\ chromeReady = FALSE
  /\ systemChrome \in BOOLEAN
  /\ attemptInFlight = FALSE
  /\ retryArmed = FALSE
  /\ stopped = FALSE

StartAttempt ==
  /\ ~stopped
  /\ ~attemptInFlight
  /\ (~browserReady \/ (~chromeReady /\ ~systemChrome))
  /\ attemptInFlight' = TRUE
  /\ retryArmed' = FALSE
  /\ UNCHANGED <<platform, browserReady, chromeReady, systemChrome, stopped>>

FinishBrowserFail ==
  /\ attemptInFlight
  /\ ~browserReady
  /\ attemptInFlight' = FALSE
  /\ retryArmed' = IF stopped THEN FALSE ELSE TRUE
  /\ UNCHANGED <<platform, browserReady, chromeReady, systemChrome, stopped>>

FinishBrowserOk ==
  /\ attemptInFlight
  /\ ~browserReady
  /\ browserReady' = TRUE
  /\ IF systemChrome
       THEN /\ attemptInFlight' = FALSE
            /\ retryArmed' = FALSE
       ELSE /\ attemptInFlight' = TRUE
            /\ retryArmed' = IF Mut = "armRetryWhileInFlight" THEN TRUE ELSE FALSE
  /\ UNCHANGED <<platform, chromeReady, systemChrome, stopped>>

FinishChromeOk ==
  /\ attemptInFlight
  /\ browserReady
  /\ ~chromeReady
  /\ chromeReady' = TRUE
  /\ attemptInFlight' = FALSE
  /\ retryArmed' = IF Mut = "keepRetryWhenReady" THEN TRUE ELSE FALSE
  /\ UNCHANGED <<platform, browserReady, systemChrome, stopped>>

FinishChromeFail ==
  /\ attemptInFlight
  /\ browserReady
  /\ ~chromeReady
  /\ ~systemChrome
  /\ attemptInFlight' = FALSE
  /\ retryArmed' = IF stopped THEN FALSE ELSE TRUE
  /\ UNCHANGED <<platform, browserReady, chromeReady, systemChrome, stopped>>

RetryTimerFire ==
  /\ ~stopped
  /\ retryArmed
  /\ ~attemptInFlight
  /\ retryArmed' = FALSE
  /\ attemptInFlight' = TRUE
  /\ UNCHANGED <<platform, browserReady, chromeReady, systemChrome, stopped>>

Stop ==
  /\ ~stopped
  /\ stopped' = TRUE
  /\ retryArmed' = IF Mut = "keepRetryOnStop" THEN retryArmed ELSE FALSE
  /\ UNCHANGED <<platform, browserReady, chromeReady, systemChrome, attemptInFlight>>

Next ==
  \/ StartAttempt
  \/ FinishBrowserFail
  \/ FinishBrowserOk
  \/ FinishChromeOk
  \/ FinishChromeFail
  \/ RetryTimerFire
  \/ Stop

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ platform \in {"darwin", "linux"}
  /\ browserReady \in BOOLEAN
  /\ chromeReady \in BOOLEAN
  /\ systemChrome \in BOOLEAN
  /\ attemptInFlight \in BOOLEAN
  /\ retryArmed \in BOOLEAN
  /\ stopped \in BOOLEAN

NoRetryTimerWhenStopped == stopped => ~retryArmed
NoRetryTimerWhileInFlight == attemptInFlight => ~retryArmed
EffectiveChromeReady == chromeReady \/ systemChrome
ReadyIffBothPresent == (browserReady /\ EffectiveChromeReady) => (~retryArmed)
====

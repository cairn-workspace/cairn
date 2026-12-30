---- MODULE StepGitKeyScope ----
\* Formal scope & epoch model for Cairn's step-scoped Git key issuance & validation
\* (apps/server/src/services/credentials.ts after deleting dead StepCredentialBundle code).

EXTENDS Integers

VARIABLES
  sessionStatus,
  sessionEpoch,
  keyEpoch,
  authGranted

vars == <<sessionStatus, sessionEpoch, keyEpoch, authGranted>>

ActiveStatuses == {"opening", "active", "warm_idle"}

Init ==
  /\ sessionStatus = "opening"
  /\ sessionEpoch = 1
  /\ keyEpoch = 0
  /\ authGranted = FALSE

IssueKey ==
  /\ sessionStatus \in ActiveStatuses
  /\ keyEpoch' = sessionEpoch
  /\ authGranted' = FALSE
  /\ UNCHANGED <<sessionStatus, sessionEpoch>>

AdvanceEpoch ==
  /\ sessionEpoch < 3
  /\ sessionEpoch' = sessionEpoch + 1
  /\ authGranted' = FALSE
  /\ UNCHANGED <<sessionStatus, keyEpoch>>

TerminateSession ==
  /\ sessionStatus \in ActiveStatuses
  /\ sessionStatus' = "completed"
  /\ authGranted' = FALSE
  /\ UNCHANGED <<sessionEpoch, keyEpoch>>

ResolveAuth ==
  /\ authGranted' = (sessionStatus \in ActiveStatuses /\ keyEpoch = sessionEpoch /\ keyEpoch > 0)
  /\ UNCHANGED <<sessionStatus, sessionEpoch, keyEpoch>>

Next == IssueKey \/ AdvanceEpoch \/ TerminateSession \/ ResolveAuth

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ sessionStatus \in {"opening", "active", "warm_idle", "completed"}
  /\ sessionEpoch \in 1..3
  /\ keyEpoch \in 0..3
  /\ authGranted \in BOOLEAN

AuthRequiresActiveSessionAndMatchingEpoch ==
  authGranted => (sessionStatus \in ActiveStatuses /\ keyEpoch = sessionEpoch /\ keyEpoch > 0)

ResolveAuthMutStaleEpoch ==
  /\ authGranted' = (sessionStatus \in ActiveStatuses /\ keyEpoch > 0)
  /\ UNCHANGED <<sessionStatus, sessionEpoch, keyEpoch>>

ResolveAuthMutCompletedSession ==
  /\ authGranted' = (keyEpoch = sessionEpoch /\ keyEpoch > 0)
  /\ UNCHANGED <<sessionStatus, sessionEpoch, keyEpoch>>

SpecMutStaleEpochAuth == Init /\ [][IssueKey \/ AdvanceEpoch \/ TerminateSession \/ ResolveAuthMutStaleEpoch]_vars
SpecMutCompletedSessionAuth == Init /\ [][IssueKey \/ AdvanceEpoch \/ TerminateSession \/ ResolveAuthMutCompletedSession]_vars

====

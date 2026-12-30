---- MODULE ProjectCreateApproval ----
\* Coordinator project creation gated by an owner confirmation card:
\* - RequestCreate posts a waiting card without inserting a project row.
\* - OwnerApprove creates at most one project row, marks the card created, and wakes Coordinator.
\* - OwnerDecline creates no project row, marks the card declined, and wakes Coordinator.
\* - RetryApprove on a settled card is rejected with 409 and creates no duplicate project.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "createWithoutApproval"  inserts a project row directly during RequestCreate before approval
\*   "doubleCreateOnRetry"       inserts a second project row when an already-created card is retried
\*   "markCreatedWithoutProject" marks card created on OwnerApprove without inserting a project row

EXTENDS Naturals

CONSTANT Mut, MaxCards

VARIABLES cardStatus, cardProjects, totalProjects, wakeCount

vars == <<cardStatus, cardProjects, totalProjects, wakeCount>>

Cards == 1..MaxCards
Statuses == {"absent", "waiting", "created", "declined"}

Init ==
  /\ cardStatus = [c \in Cards |-> "absent"]
  /\ cardProjects = [c \in Cards |-> 0]
  /\ totalProjects = 0
  /\ wakeCount = 0

RequestCreate(c) ==
  /\ cardStatus[c] = "absent"
  /\ cardStatus' = [cardStatus EXCEPT ![c] = "waiting"]
  /\ IF Mut = "createWithoutApproval"
       THEN /\ cardProjects' = [cardProjects EXCEPT ![c] = @ + 1]
            /\ totalProjects' = totalProjects + 1
       ELSE UNCHANGED <<cardProjects, totalProjects>>
  /\ UNCHANGED wakeCount

OwnerApprove(c) ==
  /\ cardStatus[c] = "waiting"
  /\ cardStatus' = [cardStatus EXCEPT ![c] = "created"]
  /\ IF Mut = "markCreatedWithoutProject"
       THEN UNCHANGED <<cardProjects, totalProjects>>
       ELSE /\ cardProjects' = [cardProjects EXCEPT ![c] = @ + 1]
            /\ totalProjects' = totalProjects + 1
  /\ wakeCount' = wakeCount + 1

OwnerDecline(c) ==
  /\ cardStatus[c] = "waiting"
  /\ cardStatus' = [cardStatus EXCEPT ![c] = "declined"]
  /\ UNCHANGED <<cardProjects, totalProjects>>
  /\ wakeCount' = wakeCount + 1

RetryApprove(c) ==
  /\ cardStatus[c] \in {"created", "declined"}
  /\ IF Mut = "doubleCreateOnRetry" /\ cardStatus[c] = "created"
       THEN /\ cardProjects' = [cardProjects EXCEPT ![c] = @ + 1]
            /\ totalProjects' = totalProjects + 1
       ELSE UNCHANGED <<cardProjects, totalProjects>>
  /\ UNCHANGED <<cardStatus, wakeCount>>

Next ==
  \/ \E c \in Cards: RequestCreate(c)
  \/ \E c \in Cards: OwnerApprove(c)
  \/ \E c \in Cards: OwnerDecline(c)
  \/ \E c \in Cards: RetryApprove(c)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cardStatus \in [Cards -> Statuses]
  /\ cardProjects \in [Cards -> 0..2]
  /\ totalProjects \in Nat
  /\ wakeCount \in Nat

NoUnapprovedProject ==
  \A c \in Cards: cardStatus[c] \in {"absent", "waiting", "declined"} => cardProjects[c] = 0

AtMostOneProjectPerCard ==
  \A c \in Cards: cardProjects[c] <= 1

CreatedCardHasProject ==
  \A c \in Cards: cardStatus[c] = "created" => cardProjects[c] = 1

====

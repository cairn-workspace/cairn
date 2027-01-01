---- MODULE ProjectCreateApproval ----
\* Coordinator project creation gated by an owner confirmation card:
\* - RequestCreate posts a waiting card without inserting a project row.
\* - OwnerApprove creates at most one project row, marks the card created, and wakes Coordinator.
\* - OwnerDecline creates no project row, marks the card declined, and wakes Coordinator.
\* - RetryApprove on a settled card is rejected with 409 and creates no duplicate project.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "createWithoutApproval"  inserts a project row directly during RequestCreate before approval
\*   "approveWhileCreating"      a card whose project is being created can be answered again
\*   "doubleCreateOnRetry"       inserts a second project row when an already-created card is retried
\*   "markCreatedWithoutProject" marks card created on OwnerApprove without inserting a project row

EXTENDS Naturals

CONSTANT Mut, MaxCards

VARIABLES cardStatus, cardProjects, totalProjects, wakeCount,
  creating  \* approvals of a card whose project is being created; the card still reads waiting

vars == <<cardStatus, cardProjects, totalProjects, wakeCount, creating>>

Cards == 1..MaxCards
Statuses == {"absent", "waiting", "created", "declined"}

Init ==
  /\ cardStatus = [c \in Cards |-> "absent"]
  /\ cardProjects = [c \in Cards |-> 0]
  /\ totalProjects = 0
  /\ wakeCount = 0
  /\ creating = [c \in Cards |-> 0]

RequestCreate(c) ==
  /\ cardStatus[c] = "absent"
  /\ cardStatus' = [cardStatus EXCEPT ![c] = "waiting"]
  /\ IF Mut = "createWithoutApproval"
       THEN /\ cardProjects' = [cardProjects EXCEPT ![c] = @ + 1]
            /\ totalProjects' = totalProjects + 1
       ELSE UNCHANGED <<cardProjects, totalProjects>>
  /\ UNCHANGED <<wakeCount, creating>>

\* Creating the project (GitHub, a disk) takes a while. A second tap, another device or a client
\* retry can approve or decline the same card meanwhile.
OwnerApprove(c) ==
  /\ cardStatus[c] = "waiting"
  /\ creating[c] < 2
  /\ (creating[c] = 0 \/ Mut = "approveWhileCreating")
  /\ creating' = [creating EXCEPT ![c] = @ + 1]
  /\ UNCHANGED <<cardStatus, cardProjects, totalProjects, wakeCount>>

ProjectCreated(c) ==
  /\ creating[c] > 0
  /\ creating' = [creating EXCEPT ![c] = @ - 1]
  /\ IF Mut = "markCreatedWithoutProject"
       THEN UNCHANGED <<cardProjects, totalProjects>>
       ELSE /\ cardProjects' = [cardProjects EXCEPT ![c] = @ + 1]
            /\ totalProjects' = totalProjects + 1
  /\ IF cardStatus[c] = "waiting"
       THEN /\ cardStatus' = [cardStatus EXCEPT ![c] = "created"]
            /\ wakeCount' = wakeCount + 1
       ELSE UNCHANGED <<cardStatus, wakeCount>>

OwnerDecline(c) ==
  /\ cardStatus[c] = "waiting"
  /\ (creating[c] = 0 \/ Mut = "approveWhileCreating")
  /\ cardStatus' = [cardStatus EXCEPT ![c] = "declined"]
  /\ UNCHANGED <<cardProjects, totalProjects, creating>>
  /\ wakeCount' = wakeCount + 1

RetryApprove(c) ==
  /\ cardStatus[c] \in {"created", "declined"}
  /\ IF Mut = "doubleCreateOnRetry" /\ cardStatus[c] = "created"
       THEN /\ cardProjects[c] < 2
            /\ cardProjects' = [cardProjects EXCEPT ![c] = @ + 1]
            /\ totalProjects' = totalProjects + 1
       ELSE UNCHANGED <<cardProjects, totalProjects>>
  /\ UNCHANGED <<cardStatus, wakeCount, creating>>

Next ==
  \/ \E c \in Cards: RequestCreate(c)
  \/ \E c \in Cards: OwnerApprove(c)
  \/ \E c \in Cards: ProjectCreated(c)
  \/ \E c \in Cards: OwnerDecline(c)
  \/ \E c \in Cards: RetryApprove(c)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cardStatus \in [Cards -> Statuses]
  /\ cardProjects \in [Cards -> 0..2]
  /\ totalProjects \in Nat
  /\ wakeCount \in Nat
  /\ creating \in [Cards -> 0..2]

NoUnapprovedProject ==
  \A c \in Cards: cardStatus[c] \in {"absent", "waiting", "declined"} => cardProjects[c] = 0

AtMostOneProjectPerCard ==
  \A c \in Cards: cardProjects[c] <= 1

CreatedCardHasProject ==
  \A c \in Cards: cardStatus[c] = "created" => cardProjects[c] = 1

====

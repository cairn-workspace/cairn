---- MODULE ProjectCreateApproval ----
\* Coordinator `create_project` confirmation card lifecycle:
\*   - Calling `create_project` posts a waiting confirmation card; it must never
\*     insert a project row until the owner explicitly approves the card.
\*   - Each card may create at most one project (duplicate approval returns 409).
\*   - A declined card creates 0 projects, and the owner may explicitly reopen and
\*     approve it later.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "createWithoutApproval" creates the project immediately when posting the card
\*   "doubleCreateOnRetry"   allows a second project to be created after already created

EXTENDS Naturals

CONSTANT Mut

VARIABLES
  cardStatus,
  ownerApproved,
  projectsCreated

vars == <<cardStatus, ownerApproved, projectsCreated>>

Init ==
  /\ cardStatus = "none"
  /\ ownerApproved = FALSE
  /\ projectsCreated = 0

PostCard ==
  /\ cardStatus = "none"
  /\ cardStatus' = "waiting"
  /\ IF Mut = "createWithoutApproval"
       THEN projectsCreated' = projectsCreated + 1
       ELSE projectsCreated' = projectsCreated
  /\ UNCHANGED ownerApproved

DuplicatePost ==
  /\ cardStatus = "waiting"
  /\ UNCHANGED vars

ApproveCard ==
  /\ cardStatus = "waiting"
  /\ cardStatus' = "created"
  /\ ownerApproved' = TRUE
  /\ projectsCreated' = projectsCreated + 1

DeclineCard ==
  /\ cardStatus = "waiting"
  /\ cardStatus' = "declined"
  /\ UNCHANGED <<ownerApproved, projectsCreated>>

ReopenAndApprove ==
  /\ cardStatus = "declined"
  /\ cardStatus' = "created"
  /\ ownerApproved' = TRUE
  /\ projectsCreated' = projectsCreated + 1

RetryApproveAfterCreated ==
  /\ cardStatus = "created"
  /\ IF Mut = "doubleCreateOnRetry"
       THEN projectsCreated' = projectsCreated + 1
       ELSE projectsCreated' = projectsCreated
  /\ UNCHANGED <<cardStatus, ownerApproved>>

Next ==
  \/ PostCard
  \/ DuplicatePost
  \/ ApproveCard
  \/ DeclineCard
  \/ ReopenAndApprove
  \/ RetryApproveAfterCreated

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cardStatus \in {"none", "waiting", "created", "declined"}
  /\ ownerApproved \in BOOLEAN
  /\ projectsCreated \in Nat

NoProjectWithoutApproval ==
  (projectsCreated > 0) => ownerApproved

AtMostOneProjectPerCard ==
  projectsCreated <= 1
====

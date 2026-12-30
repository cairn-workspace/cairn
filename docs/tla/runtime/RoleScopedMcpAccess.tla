---- MODULE RoleScopedMcpAccess ----
EXTENDS Naturals, FiniteSets

CONSTANTS
  Roles,
  BuiltinTools,
  HelperTools,
  OwnerCardTools,
  ReadOnlyConnectors,
  WriteConnectors

VARIABLES
  mountedServer,
  listedTools,
  calledTools,
  helperDepth

vars == <<mountedServer, listedTools, calledTools, helperDepth>>

AllTools == BuiltinTools \cup HelperTools \cup OwnerCardTools \cup ReadOnlyConnectors \cup WriteConnectors

ServerNameFor(r) ==
  IF r = "coordinator" THEN "cairn-coordinator"
  ELSE IF r = "worker" THEN "cairn-worker"
  ELSE IF r = "helper_worktree" THEN "cairn-helper"
  ELSE "cairn-helper-ro"

PermittedToolsFor(r) ==
  IF r = "coordinator" THEN BuiltinTools \cup ReadOnlyConnectors
  ELSE IF r = "worker" THEN AllTools
  ELSE IF r = "helper_worktree" THEN BuiltinTools \cup ReadOnlyConnectors \cup WriteConnectors
  ELSE BuiltinTools \cup ReadOnlyConnectors

Init ==
  /\ mountedServer = [r \in Roles |-> ServerNameFor(r)]
  /\ listedTools = [r \in Roles |-> PermittedToolsFor(r)]
  /\ calledTools = [r \in Roles |-> {}]
  /\ helperDepth = 1

CallTool(r, t) ==
  /\ r \in Roles
  /\ t \in PermittedToolsFor(r)
  /\ calledTools' = [calledTools EXCEPT ![r] = @ \cup {t}]
  /\ UNCHANGED <<mountedServer, listedTools, helperDepth>>

Next ==
  \E r \in Roles, t \in AllTools : CallTool(r, t)

Spec == Init /\ [][Next]_vars

UniqueRoleServerNames ==
  \A r1, r2 \in Roles : (r1 # r2) => (mountedServer[r1] # mountedServer[r2])

SharedHelperReadOnly ==
  /\ (listedTools["helper_shared"] \cap WriteConnectors) = {}
  /\ (calledTools["helper_shared"] \cap WriteConnectors) = {}

HelpersExcludeForbiddenTools ==
  \A r \in {"helper_worktree", "helper_shared"} :
    /\ (listedTools[r] \cap (HelperTools \cup OwnerCardTools)) = {}
    /\ (calledTools[r] \cap (HelperTools \cup OwnerCardTools)) = {}

DepthBound == helperDepth <= 1

Inv ==
  /\ UniqueRoleServerNames
  /\ SharedHelperReadOnly
  /\ HelpersExcludeForbiddenTools
  /\ DepthBound


CallToolMutSharedHelperWrite(r, t) ==
  /\ r \in Roles
  /\ (t \in PermittedToolsFor(r) \/ (r = "helper_shared" /\ t \in WriteConnectors))
  /\ calledTools' = [calledTools EXCEPT ![r] = @ \cup {t}]
  /\ UNCHANGED <<mountedServer, listedTools, helperDepth>>

CallToolMutHelperForbiddenTool(r, t) ==
  /\ r \in Roles
  /\ (t \in PermittedToolsFor(r) \/ (r = "helper_worktree" /\ t \in OwnerCardTools))
  /\ calledTools' = [calledTools EXCEPT ![r] = @ \cup {t}]
  /\ UNCHANGED <<mountedServer, listedTools, helperDepth>>

SpecMutSharedHelperWrite == Init /\ [][\E r \in Roles, t \in AllTools : CallToolMutSharedHelperWrite(r, t)]_vars
SpecMutHelperForbiddenTool == Init /\ [][\E r \in Roles, t \in AllTools : CallToolMutHelperForbiddenTool(r, t)]_vars

====

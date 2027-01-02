---- MODULE RoleScopedMcpAccess ----
EXTENDS FiniteSets

CONSTANTS
  Roles,
  BuiltinTools,
  WorkspaceTools,
  ReadOnlyConnectors,
  WriteConnectors

VARIABLES
  mountedServer,
  listedTools,
  calledTools

vars == <<mountedServer, listedTools, calledTools>>

AllTools == BuiltinTools \cup WorkspaceTools \cup ReadOnlyConnectors \cup WriteConnectors

ServerNameFor(r) ==
  IF r = "coordinator" THEN "cairn-coordinator" ELSE "cairn-worker"

PermittedToolsFor(r) ==
  IF r = "coordinator" THEN BuiltinTools \cup ReadOnlyConnectors ELSE AllTools

Init ==
  /\ mountedServer = [r \in Roles |-> ServerNameFor(r)]
  /\ listedTools = [r \in Roles |-> PermittedToolsFor(r)]
  /\ calledTools = [r \in Roles |-> {}]

CallTool(r, t) ==
  /\ t \in PermittedToolsFor(r)
  /\ calledTools' = [calledTools EXCEPT ![r] = @ \cup {t}]
  /\ UNCHANGED <<mountedServer, listedTools>>

Next == \E r \in Roles, t \in AllTools : CallTool(r, t)

Spec == Init /\ [][Next]_vars

UniqueRoleServerNames ==
  \A r1, r2 \in Roles : (r1 # r2) => (mountedServer[r1] # mountedServer[r2])

CoordinatorStaysOutOfTheWorkspace ==
  LET forbidden == WorkspaceTools \cup WriteConnectors
  IN /\ (listedTools["coordinator"] \cap forbidden) = {}
     /\ (calledTools["coordinator"] \cap forbidden) = {}

Inv ==
  /\ UniqueRoleServerNames
  /\ CoordinatorStaysOutOfTheWorkspace

CallToolMutCoordinatorWrite(r, t) ==
  /\ (t \in PermittedToolsFor(r) \/ t \in WriteConnectors)
  /\ calledTools' = [calledTools EXCEPT ![r] = @ \cup {t}]
  /\ UNCHANGED <<mountedServer, listedTools>>

SpecMutCoordinatorWrite == Init /\ [][\E r \in Roles, t \in AllTools : CallToolMutCoordinatorWrite(r, t)]_vars

====

---- MODULE LinuxDesktopInstall ----
\* Formal lifecycle model for Cairn's Linux desktop installer & stale X11 lock repair
\* (apps/daemon/src/desktop/linux-desktop-install.ts).

EXTENDS Integers

VARIABLES
  distroSupported,
  hasSudo,
  pkgsInstalled,
  xvfbAlive,
  staleLockPresent,
  dbusSessionReady,
  phase

vars == <<distroSupported, hasSudo, pkgsInstalled, xvfbAlive, staleLockPresent, dbusSessionReady, phase>>

Init ==
  /\ distroSupported \in BOOLEAN
  /\ hasSudo \in BOOLEAN
  /\ pkgsInstalled \in BOOLEAN
  /\ xvfbAlive = FALSE
  /\ staleLockPresent \in BOOLEAN
  /\ dbusSessionReady = FALSE
  /\ phase = "idle"

StartInstall ==
  /\ phase # "installing"
  /\ IF pkgsInstalled /\ xvfbAlive
       THEN /\ phase' = "ready"
            /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, xvfbAlive, staleLockPresent, dbusSessionReady>>
       ELSE /\ phase' = "installing"
            /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, xvfbAlive, staleLockPresent, dbusSessionReady>>

FinishInstall ==
  /\ phase = "installing"
  /\ IF ~distroSupported
       THEN /\ phase' = "failed"
            /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, xvfbAlive, staleLockPresent, dbusSessionReady>>
       ELSE IF ~pkgsInstalled /\ ~hasSudo
       THEN /\ phase' = "failed"
            /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, xvfbAlive, staleLockPresent, dbusSessionReady>>
       ELSE /\ pkgsInstalled' = TRUE
            /\ staleLockPresent' = FALSE
            /\ xvfbAlive' = TRUE
            /\ dbusSessionReady' = TRUE
            /\ phase' = "ready"
            /\ UNCHANGED <<distroSupported, hasSudo>>

KillXvfbWithStaleLock ==
  /\ xvfbAlive = TRUE
  /\ phase = "ready"
  /\ xvfbAlive' = FALSE
  /\ staleLockPresent' = TRUE
  /\ phase' = "idle"
  /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, dbusSessionReady>>

Next == StartInstall \/ FinishInstall \/ KillXvfbWithStaleLock

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ distroSupported \in BOOLEAN
  /\ hasSudo \in BOOLEAN
  /\ pkgsInstalled \in BOOLEAN
  /\ xvfbAlive \in BOOLEAN
  /\ staleLockPresent \in BOOLEAN
  /\ dbusSessionReady \in BOOLEAN
  /\ phase \in {"idle", "installing", "ready", "failed"}

ReadyNeverHasStaleLock == (phase = "ready") => (~staleLockPresent /\ xvfbAlive /\ pkgsInstalled)
UnsupportedDistroNeverReady == (~distroSupported) => (phase # "ready")
NoSudoWithoutPackagesNeverReady == (~pkgsInstalled /\ ~hasSudo) => (phase # "ready")

KillXvfbMutStaysReady ==
  /\ xvfbAlive = TRUE /\ phase = "ready"
  /\ xvfbAlive' = FALSE /\ staleLockPresent' = TRUE
  /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, dbusSessionReady, phase>>

FinishInstallMutUnsupportedReady ==
  /\ phase = "installing"
  /\ IF ~pkgsInstalled /\ ~hasSudo
       THEN /\ phase' = "failed" /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, xvfbAlive, staleLockPresent, dbusSessionReady>>
       ELSE /\ pkgsInstalled' = TRUE /\ staleLockPresent' = FALSE /\ xvfbAlive' = TRUE /\ dbusSessionReady' = TRUE /\ phase' = "ready" /\ UNCHANGED <<distroSupported, hasSudo>>

SpecMutReadyWithStaleLock == Init /\ [][StartInstall \/ FinishInstall \/ KillXvfbMutStaysReady]_vars
FinishInstallMutNoSudoReady ==
  /\ phase = "installing"
  /\ IF ~distroSupported
       THEN /\ phase' = "failed" /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled, xvfbAlive, staleLockPresent, dbusSessionReady>>
       ELSE /\ staleLockPresent' = FALSE /\ xvfbAlive' = TRUE /\ dbusSessionReady' = TRUE /\ phase' = "ready" /\ UNCHANGED <<distroSupported, hasSudo, pkgsInstalled>>

SpecMutUnsupportedDistroReady == Init /\ [][StartInstall \/ FinishInstallMutUnsupportedReady \/ KillXvfbWithStaleLock]_vars
SpecMutNoSudoWithoutPackagesReady == Init /\ [][StartInstall \/ FinishInstallMutNoSudoReady \/ KillXvfbWithStaleLock]_vars

====

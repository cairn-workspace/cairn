export function deriveGithubConnectionState({
  live,
  githubSelected,
  connectionPending: rawConnectionPending,
  connectionData,
  capabilitiesData,
  fixtureAuth,
  fixtureGithub,
}: {
  live: boolean;
  githubSelected: boolean;
  connectionPending: boolean;
  connectionData:
    | { connected?: boolean; login?: string; disconnectReason?: string | null }
    | undefined;
  capabilitiesData: { githubDeviceInstallUrl?: string | null; githubOAuth?: boolean } | undefined;
  fixtureAuth: boolean | null | undefined;
  fixtureGithub:
    | { connected?: boolean; login?: string; repos?: unknown[]; grantReposUrl?: string | null }
    | undefined;
}) {
  const connectionPending = live && githubSelected && rawConnectionPending;
  const connected = live
    ? (connectionData?.connected ?? false)
    : (fixtureAuth ?? fixtureGithub?.connected === true);
  const deviceInstallUrl = capabilitiesData?.githubDeviceInstallUrl ?? null;
  const signInOff =
    live &&
    !connectionPending &&
    !connected &&
    deviceInstallUrl === null &&
    capabilitiesData?.githubOAuth !== true;
  const login = live ? connectionData?.login : fixtureGithub?.login;
  const disconnectReason = live ? (connectionData?.disconnectReason ?? null) : null;
  return {
    connectionPending,
    connected,
    deviceInstallUrl,
    signInOff,
    login,
    disconnectReason,
  };
}

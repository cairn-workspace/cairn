# Security policy

## Supported versions

Cairn is pre-1.0. Only the latest published release of each package gets security fixes:

| Package | Supported |
|---|---|
| Server and web UI, built from source or the Docker image | latest |
| Runner (machine daemon), released as `cairn-runner-*` archives on [GitHub Releases](https://github.com/cairn-workspace/cairn/releases/latest) | latest |

## Reporting a vulnerability

Do not open a public issue, pull request or discussion for a security problem.

Report it privately through GitHub: open the repository's [Security tab](https://github.com/cairn-workspace/cairn/security) and choose **Report a vulnerability**. Include:

- the affected package and version, or the commit SHA;
- what an attacker can do, and what access they need first;
- steps or a proof of concept that reproduce it.

You will get an acknowledgement within 7 days. Once the issue is confirmed, a fix and an advisory are prepared together, and you are credited in the advisory unless you ask not to be.

## Scope

Cairn runs AI agents that execute code on machines you register. By design an agent step can run shell commands, use the git and GitHub credentials given to it, and read the team secrets it is allowed to fetch. Reports are most useful when they cross a boundary Cairn claims to enforce, for example:

- reaching protected `/api/*` without a valid access token, paired-device token, server sign-in password session, authorized owner identity on the private tailnet listener or an owner-uid loopback browser, or with a revoked API key;
- one team reading or changing another team's data, secrets or machines;
- a merge landing without the human gates (plan and diff approval, AI review verdict) it was configured to pass;
- secrets leaving encrypted storage other than through a recorded, permitted fetch.

## Private tailnet owner authentication

Every device on your tailnet is the owner: a browser that reaches the server through Tailscale signs in with no password and no pairing step, because Tailscale has already authenticated it. Two routes carry that identity, and both must show a tailnet user login:

- the private `0600` Unix socket the embedded sidecar proxies to. The sidecar strips client-supplied `Tailscale-*` headers and withholds identity for tagged nodes and sharees. The socket and its private parent directory must belong to the server uid; same-uid processes and root are trusted;
- `tailscale serve` relaying to the loopback port. The relay sets `Tailscale-User-Login` and `X-Forwarded-For`; the server accepts them only from a loopback peer with no other relay header and no Funnel marker, and only when `tailscale whois` on the forwarded address reports the same login on an untagged, non-shared node. If Tailscale cannot be reached, nothing is accepted and the password gate stays.

Funnel traffic, a missing identity, a tagged or shared device, and any request that did not come through the tailnet or loopback keep the sign-in password. Identity headers over a plain TCP connection from another address never count.

Ambient owners are checked like cookie sessions: `Sec-Fetch-Site` other than `same-origin` or `none` is refused, and unsafe methods need `Sec-Fetch-Site: same-origin` or an `Origin` equal to the request origin. Valid Bearer credentials are exempt from this ambient CSRF check and keep their original authority: paired-device tokens cannot perform owner-only operations. Access control inside the tailnet is Tailscale's ACLs; tighten it there or with a tailnet policy.

See [deployment instructions](docs/deploy/tailscale-mobile.md).

An agent doing something harmful with permissions you granted it is a configuration matter, not a vulnerability. Run the server on a trusted network, keep the default loopback `HOST` unless you set `CAIRN_TOKEN` for a wider bind, and terminate TLS in front of it.

## Loopback owner authentication

A browser on the server machine reaches `/api/*` as the owner without a password when all of these hold:

- the TCP peer is `127.0.0.1` or `::1`;
- `Host` is `127.0.0.1`, `localhost` or `[::1]`, which refuses DNS-rebinding names;
- the request carries no relay header (`Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`, `Tailscale-*`).

The same fetch-metadata rule as the tailnet applies. Container mode (`CAIRN_REQUIRE_TOKEN=1`) never trusts loopback. Every local user of the machine counts as the owner, and a relay you run that forwards other parties' traffic to the loopback port with a loopback `Host` and no relay header (a raw `ssh -R` or `socat` forward, a proxy that rewrites `Host`) passes that trust on; expose Cairn through `tailscale serve` or a proxy that sets `X-Forwarded-For` instead.

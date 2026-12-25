# Domestic NAT VPS transparent relay (frp + SSH-R)

Expose a **Home Windows or macOS Cairn Server** (`127.0.0.1:8787`) to an office PC behind a strict enterprise firewall by using a budget domestic NAT VPS **strictly as a transparent TCP relay**.

Unlike [nat-vps.md](nat-vps.md) (which runs the Cairn Server and SQLite database on the VPS), this setup stores **zero Cairn control-plane data** on the rented NAT VPS.

## Topology

```text
Office PC (strict enterprise firewall)
  --> Domestic NAT VPS (shared IPv4, high ports 20000+, zero data at rest)
        --> TLS frp tunnel (or built-in OpenSSH ssh -N -R)
              --> Home Windows / macOS PC (Cairn Server on 127.0.0.1:8787)
```

| Port role | Example | Range | Purpose |
|---|---|---|---|
| `bindPort` | `20000` | `1024..65535` | Encrypted TLS `frp` control connection from Home PC to VPS |
| `publicPort` | `20001` | `1024..65535` (distinct from `bindPort`) | Forwarded TCP port that the office PC connects to |

Ports `80` and `443` are **never used or bound** by this setup. Both scripts reject `80`, `443`, ports below `1024`, ports above `65535`, leading-zero octal values, and duplicate port assignments.

## Prerequisites

- **Domestic Linux NAT VPS**: two forwarded high TCP ports (for example `20000` and `20001`) mapped 1:1 from the shared public IPv4 to the VPS. No Docker is required on the VPS.
- **Home PC**: Cairn Server listening on `127.0.0.1:8787` with `CAIRN_REQUIRE_TOKEN=1` and a strong Owner Password.
- **Office PC**: outbound TCP access to `<nat-vps-host>:<public-port>`.

## Step 1: Set up `frps` on the Linux NAT VPS

Run `infra/nat-relay/install-nat-relay.sh` on the NAT VPS:

```sh
./infra/nat-relay/install-nat-relay.sh \
  --host 203.0.113.10 \
  --bind-port 20000 \
  --public-port 20001
```

Running with no flags launches interactive prompts. To generate and inspect `frps.toml` (`0600`) without downloading `frp` or invoking `systemd`, pass `--dry-run` (or `--no-start`):

```sh
./infra/nat-relay/install-nat-relay.sh \
  --dry-run \
  --host 203.0.113.10 \
  --bind-port 20000 \
  --public-port 20001 \
  --config-path ./frps.toml
```

What the installer does:

1. Writes `/etc/cairn-frps/frps.toml` atomically with `umask 077` + `chmod 600`:
   - `bindPort = <bind-port>`
   - `auth.method = "token"` and a random 64-hex `auth.token` (preserved on re-run)
   - `transport.tls.force = true`
   - `allowPorts = [{ single = <public-port> }]` (least-privilege single-port whitelist)
   - No `vhostHTTPPort`, no `vhostHTTPSPort`, no `80` or `443` listener
2. Downloads the official `frp` release (`v0.72.1` by default, `amd64`/`arm64`), verifies its SHA256 checksum when available, and installs `/usr/local/bin/frps`.
3. Installs and enables systemd unit `cairn-frps.service` (`Restart=always`).
4. Prints the exact Home Windows PowerShell command, macOS/Linux `frpc` config, and office-network checks without printing the raw `auth.token`.

## Step 2: Connect Home Windows to the relay (`frpc`)

Copy the `auth.token` value from `/etc/cairn-frps/frps.toml` privately into a local file on the Home Windows PC (for example `C:\Users\<you>\.cairn\frp\frps-token.txt`), then run `infra/nat-relay/connect-home-windows.ps1`:

```powershell
.\infra\nat-relay\connect-home-windows.ps1 `
  -ServerHost "203.0.113.10" `
  -BindPort 20000 `
  -PublicPort 20001 `
  -TokenPath "$env:USERPROFILE\.cairn\frp\frps-token.txt" `
  -InstallTask
```

Useful flags:

- `-LocalPort 8787` — local Cairn Server port on `127.0.0.1` (default `8787`).
- `-DryRun` — validate arguments and generate `frpc.toml` without downloading `frpc.exe` or creating a Scheduled Task.
- `-InstallTask` — register and start the Windows Scheduled Task `CairnFrpcRelay` so the tunnel reconnects automatically on startup, logon, and transient disconnects.
- Omit `-Token` and `-TokenPath` to enter the token interactively with hidden input.

The generated `frpc.toml` sets `transport.tls.enable = true`, `localIP = "127.0.0.1"`, `localPort = 8787`, and `remotePort = <public-port>`.

## Step 2 (alternative): Home macOS / Linux `frpc`

Create `~/.cairn/frp/frpc.toml` with mode `0600`:

```toml
serverAddr = "203.0.113.10"
serverPort = 20000

auth.method = "token"
auth.token = "<token-from-frps.toml>"

transport.tls.enable = true

[[proxies]]
name = "cairn-server"
type = "tcp"
localIP = "127.0.0.1"
localPort = 8787
remotePort = 20001
```

Start the client:

```sh
frpc -c ~/.cairn/frp/frpc.toml
```

## Zero-install fallback: built-in Windows OpenSSH `ssh -N -R`

If you do not want to install `frp`, Windows 10/11 includes OpenSSH (`ssh.exe`). Open a reverse tunnel directly from Home Windows to the NAT VPS:

```powershell
ssh -N -R 20001:127.0.0.1:8787 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -p <vps-ssh-port> user@203.0.113.10
```

Notes for the SSH fallback:

- Keep the VPS SSH daemon configured with `AllowTcpForwarding yes`. Only enable `GatewayPorts clientspecified` (and bind `0.0.0.0:20001:127.0.0.1:8787`) if you intend to reach port `20001` directly from the office PC.
- For stronger end-to-end encryption without exposing the outer hop directly, leave `GatewayPorts no` and connect from the office PC with a matching local forward:

```sh
ssh -N -L 8787:127.0.0.1:20001 -p <vps-ssh-port> user@203.0.113.10
```

Then browse `http://127.0.0.1:8787/app`.

## Security guidance

1. **Zero data at rest on the VPS**: the NAT VPS runs only `frps` (or `sshd`) forwarding opaque TCP streams. SQLite databases, owner keys, repos, and workspaces remain exclusively on your Home PC.
2. **Enforce Cairn auth on the Home Server**: run the Home Cairn Server with `CAIRN_REQUIRE_TOKEN=1` and a strong Owner Password before exposing it through any relay.
3. **Least-privilege `allowPorts`**: `frps.toml` pins `allowPorts = [{ single = <public-port> }]` so a compromised client token cannot hijack arbitrary ports on the shared VPS.
4. **TLS on the relay hop**: `transport.tls.force = true` (`frps`) and `transport.tls.enable = true` (`frpc`) encrypt the Home PC to NAT VPS tunnel. Because raw TCP forwarding passes plain HTTP between the office PC and the NAT VPS public port, prefer running Cairn behind HTTPS or using an SSH local forward (`ssh -L`) on untrusted networks.
5. **Protect token files**: keep `frps.toml` and `frpc.toml` at `0600` (or restricted Windows ACLs applied automatically by `connect-home-windows.ps1`). Never paste `auth.token` into tickets, logs, or chat transcripts.

## Office-network outbound checks

Verify that the corporate firewall allows outbound TCP to your NAT VPS high port before relying on it:

macOS / Linux:

```sh
nc -vz -w 5 203.0.113.10 20001
curl -fsS -o /dev/null -w "%{http_code}\n" "http://203.0.113.10:20001/app"
```

Windows PowerShell:

```powershell
Test-NetConnection -ComputerName "203.0.113.10" -Port 20001
```

If outbound high ports are blocked, try another forwarded port allowed by your network policy, or fall back to SSH/443-based access via a dedicated server or [remote-access-tunnels.md](../remote-access-tunnels.md).

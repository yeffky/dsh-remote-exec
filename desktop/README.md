# DSH Local Agent desktop app

This Windows Electron app provides a local control surface for the typed
Windows Agent. It runs in the signed-in user's session; it is not a Windows
Service and does not change Hub authorization policy.

## Development

Requirements: Windows 10 or later, Node.js 22.19+ (or 24+), and pnpm.

```powershell
cd desktop
pnpm install
pnpm start
```

The desktop package builds its isolated Windows Agent bundle into `agent-lib/`
before launching. It uses the checked-in Agent source and the desktop package's
`ws` dependency without requiring the root CLI build dependencies.

## Package

```powershell
cd desktop
pnpm package:win
```

This builds the Windows Agent bundle and creates an NSIS installer under `desktop/dist/`.
The package embeds the built Agent library and the desktop app's `ws` runtime dependency.
Signing, update delivery, and automatic updates are not configured yet.

## First run

1. Enter the Hub WebSocket endpoint, stable device ID, and device token in
   **连接配置**. The endpoint must use `wss://`, except for loopback `ws://`.
2. Save the profile, then select **启动 Agent**. The page reports online only
   after the Hub accepts the typed readiness handshake.
3. Jianying is handled by the fixed `jianying-edit-mcp` 0.3.0 adapter. Its MCP
   process starts with the Agent and stops with it. The Provider card shows the
   configured media, workspace, and draft folders. The legacy
   `jianying-draft-mcp` installer and runtime have been removed. The app does
   not launch Jianying. A target Windows/Jianying preview check is still needed.
4. Add a generic local stdio MCP Provider only after reviewing its executable
   source, dependencies, network behavior, and side effects. Run the local tool
   probe, map selected tools to stable capability operations, configure closed
   input/output schemas and any argument or output mapping, then complete the
   review and apply the profile. Discovery alone does not publish tools. Optional
   asset and workspace roots constrain paths resolved by the gateway. They do
   not sandbox the MCP process, which runs with the current user's Windows rights.
5. For a private Hub or Web panel, configure an OpenSSH host alias and enable
   the needed tunnel. The local side always listens on `127.0.0.1` and OpenSSH
   host-key verification remains enabled.

The token and provider environment values are encrypted with Electron
`safeStorage` under the current Windows user. If Windows secure storage is
unavailable, the app refuses to persist secrets. Importing a legacy CLI profile
creates an encrypted desktop copy and deliberately leaves the original file and
CLI startup intact.

## Current limits

- Hub grants remain managed by the Hub; the app only reports local Agent and
  provider state.
- The app does not yet detect every Windows Scheduled Task or CLI process that
  might share the configured device ID.
- Installer signing, update delivery, and packaged Windows acceptance checks
  remain to be completed.
- The current checkout has no installed desktop dependencies or portable root
  lockfile setup, so package output must be verified on a Windows build host.

# Spec Delta

## MODIFIED Requirements

### Requirement: Scoped grants govern execution

The plugin SHALL use active grants matching the Router-selected authenticated device, repository, and requested capabilities to decide whether execution is silent, reviewed, or denied. Without a matching grant, execution SHALL require user approval. Overlapping grants SHALL use the strictest matching mode. A grant for another device SHALL NOT authorize the selected device.

#### Scenario: A matching always grant authorizes execution

- **WHEN** an active grant matches the selected device, repository, and all requested capabilities with mode `always`
- **THEN** the command may execute without per-command approval.

#### Scenario: No grant matches

- **WHEN** no active grant matches the selected device, repository, and requested capabilities
- **THEN** the command requires user approval.

#### Scenario: A grant for another device does not match

- **WHEN** a grant authorizes the same repository and capabilities for device `wsl-dev`, but the Router selected device `windows-dev`
- **THEN** the `wsl-dev` grant does not authorize the command on `windows-dev`
- **AND** the policy for `windows-dev` is evaluated independently.

#### Scenario: Overlapping grants disagree

- **WHEN** multiple active grants match the selected device, repository, and requested capabilities with different modes
- **THEN** the strictest matching mode governs the command.

### Requirement: Every execution is audited

The plugin SHALL record each executed command with the fields an operator needs to review it, including the exact selected device identity used for authorization and execution.

#### Scenario: An operator reads the audit log

- **WHEN** an operator reads the audit log after a command
- **THEN** the entry carries the selected device ID, ticket, command, directory, resolved policy, approval outcome, exit status, and duration.

#### Scenario: Audit content avoids secrets

- **WHEN** a command's text or output would contain a credential
- **THEN** the audit entry records a redacted form.

#### Scenario: Authorization and execution use the same device

- **WHEN** the plugin authorizes and executes a command routed to device `windows-dev`
- **THEN** the authorization decision and audit entry name `windows-dev`
- **AND** the shell RPC is sent only to `windows-dev`.

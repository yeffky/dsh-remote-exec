# Execution policy

## Purpose

Let an operator decide what a remote command may do through device-, repository-, and capability-scoped grants.

## Requirements

### Requirement: Scoped grants govern execution

The plugin SHALL use active grants matching the authenticated device, repository, and requested capabilities to decide whether execution is silent, reviewed, or denied. Without a matching grant, execution SHALL require user approval. Overlapping grants SHALL use the strictest matching mode.

#### Scenario: A matching always grant authorizes execution

- **WHEN** an active grant matches the device, repository, and all requested capabilities with mode `always`
- **THEN** the command may execute without per-command approval

#### Scenario: No grant matches

- **WHEN** no active grant matches the request
- **THEN** the command requires user approval

#### Scenario: Overlapping grants disagree

- **WHEN** multiple active grants match with different modes
- **THEN** the strictest matching mode governs the command

### Requirement: Approval gates precede execution

The plugin SHALL ask for approval before running a command whose policy resolves to `ask`.

#### Scenario: A command needs approval

- **WHEN** the effective policy is `ask` and a command would run
- **THEN** the command waits for an approval naming the command, its directory, and its requested destinations
- **AND** the command runs only after approval
- **AND** a refusal ends the command without running it.

#### Scenario: Approval is never granted

- **WHEN** an approval request is refused or expires
- **THEN** the command does not run
- **AND** the result reports the refusal.

### Requirement: Every execution is audited

The plugin SHALL record each executed command with the fields an operator needs to review it.

#### Scenario: An operator reads the audit log

- **WHEN** an operator reads the audit log after a command
- **THEN** the entry carries the ticket, the command, the directory, the resolved policy, the approval outcome, the exit status, and the duration.

#### Scenario: Audit content avoids secrets

- **WHEN** a command's text or output would contain a credential
- **THEN** the audit entry records a redacted form.

# Spec Delta

## MODIFIED Requirements

### Requirement: Shell work runs on the execution host

The plugin SHALL execute each shell command through `ctx.shell` on the exact shell-capable execution host selected for its Superagent Ticket. When the Superagent Router accepts a request and creates a Ticket, it SHALL select one eligible device using the request intent and available device information, then bind that device ID to the Ticket's Worker Session. Worker shell calls SHALL carry the bound ID as request-scoped `dshEnv.DSH_EXECUTION_DEVICE_ID`; the Router does not execute the Ticket's concrete work. With one eligible device, the plugin MAY preserve single-device behavior. The plugin SHALL bind each command to the selected device's authenticated identity instead of choosing among multiple hosts by connection order.

#### Scenario: A command runs on the execution host

- **WHEN** the Router selects device `wsl-dev` for a Ticket because the request requires its environment while another eligible shell device is also connected
- **AND** the Ticket's Worker invokes `ctx.shell`
- **THEN** the command executes only on `wsl-dev`
- **AND** its standard output, standard error, and exit status reach the agent loop
- **AND** the command's reported hostname is `wsl-dev`'s host rather than another connected device or the agent loop.

#### Scenario: No host is connected

- **WHEN** an agent runs a shell command and no execution host is connected
- **THEN** the command fails with an error naming the missing host
- **AND** the agent loop does not fall back to running the command locally.

#### Scenario: One eligible host preserves single-device behavior

- **WHEN** a shell request has no explicit target and exactly one connected device is shell-capable and sandbox-ready
- **THEN** the command executes on that device
- **AND** its identity is used for authorization and audit.

#### Scenario: The selected host is unavailable

- **WHEN** the Router selects a device that is disconnected, not shell-capable, or not sandbox-ready before execution begins
- **THEN** the shell request fails with an error identifying the selected device and the unavailable condition
- **AND** the plugin does not run the command on another device or locally.

## ADDED Requirements

### Requirement: Shell execution requires an unambiguous Router target

The Superagent Router SHALL select exactly one eligible device when accepting a new Ticket if multiple eligible shell devices are available, and SHALL bind that device ID to the Ticket's Worker Session. The shell execution boundary SHALL receive the target as `dshEnv.DSH_EXECUTION_DEVICE_ID`; the plugin SHALL reject a missing or invalid target rather than silently selecting the first connected device.

#### Scenario: Multiple eligible devices are available

- **WHEN** the Router accepts a request that becomes a Ticket and multiple eligible shell devices are available
- **THEN** it selects one device based on the request intent and available device information
- **AND** it binds that device's ID to the Ticket's Worker Session
- **AND** Worker shell requests carry that ID as `dshEnv.DSH_EXECUTION_DEVICE_ID`
- **AND** the shell execution uses that exact device.

#### Scenario: Router supplies no target

- **WHEN** a Worker shell request reaches the execution boundary without a target device ID while multiple eligible devices are available
- **THEN** the request fails with an error that a unique target is required
- **AND** no command is started on any device.

# Spec Delta

## ADDED Requirements

### Requirement: Device-scoped operation grants are narrowly configured
A device-scoped environment grant SHALL be an active `always` grant with a non-empty, unique list of operation ID/version pairs and no project or task scope.

#### Scenario: Valid device operation grant
- **WHEN** an operator configures a device-scoped grant with unique operation ID/version pairs
- **THEN** the policy accepts the grant for its authenticated device, provider, and capability

#### Scenario: Invalid device operation grant
- **WHEN** a device-scoped grant omits its operation list, includes a project or task scope, or uses another mode
- **THEN** the policy rejects the grant configuration

### Requirement: Device grants authorize only exact operations across tasks
Each active device-scoped operation grant SHALL bypass per-invocation approval only for its exact device, provider, capability, operation ID, and operation version, regardless of task or session. Multiple eligible devices SHALL use separate grants.

#### Scenario: Listed operation runs in a new task
- **WHEN** a new task invokes an operation exactly listed by an active device grant on its bound device and capability
- **THEN** the Hub authorizes it without requesting per-invocation user approval
- **AND** the normal capability, manifest, input, limit, and audit checks remain in force

#### Scenario: Router selects either of two authorized devices
- **WHEN** the router selects either of two eligible devices that each have their own matching active grant
- **THEN** the selected device can run the listed operation without per-invocation approval
- **AND** a grant for one device does not authorize the other device

#### Scenario: Operation or version is not listed
- **WHEN** a task invokes an operation absent from the grant or with another version
- **THEN** the device grant does not authorize the operation and the existing approval policy applies

### Requirement: Stricter environment grants remain authoritative
A device-scoped `always` grant SHALL NOT weaken a stricter active grant matching the same typed operation.

#### Scenario: Explicit task or project restriction wins
- **WHEN** a listed operation also matches an `ask`, `delegate`, or `never` grant scoped to its task or project
- **THEN** the stricter grant determines the effective policy

### Requirement: Device grants cannot replace local confirmation
A cloud device-scoped operation grant SHALL NOT bypass an operation that requires confirmation on the execution device.

#### Scenario: Operation requires local confirmation
- **WHEN** an operation is declared with local approval
- **THEN** the execution device still requires local confirmation before running it

### Requirement: Expired or revoked device grants stop authorizing work
An expired or revoked device-scoped operation grant SHALL NOT authorize listed operations.

#### Scenario: Grant is expired or revoked
- **WHEN** a listed operation is invoked after its grant expires or is revoked
- **THEN** the grant no longer matches and the existing approval policy applies

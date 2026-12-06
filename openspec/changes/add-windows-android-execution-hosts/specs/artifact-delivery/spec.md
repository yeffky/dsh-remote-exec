# Spec Delta

## Purpose

让 Hub 在执行设备离线或用户稍后才打开手机时，仍能安全保存交付任务与文件，并提供可审计的领取、下载和最终处理状态。

## ADDED Requirements

### Requirement: Hub persists pending delivery records
The Hub SHALL persist each accepted delivery's target device, artifact metadata, authorization context, expiry, and current delivery state until completion, expiry, or explicit cancellation.

#### Scenario: Target device is offline
- **WHEN** a delivery is accepted for an offline registered device
- **THEN** the Hub SHALL retain the pending record and make it available when that device next authenticates before expiry

#### Scenario: Delivery expires or is cancelled
- **WHEN** a pending delivery reaches its expiry or is explicitly cancelled
- **THEN** the Hub SHALL reject later claims and downloads for that delivery and expose its terminal state

### Requirement: Artifact download requires a device-bound short-lived grant
The Hub SHALL issue an artifact download grant only after authenticating the target device and rechecking that the delivery remains authorized and active.

#### Scenario: Target device claims an active delivery
- **WHEN** the authenticated target device claims a pending authorized delivery
- **THEN** the Hub SHALL issue a short-lived grant limited to that delivery's artifact and SHALL record the claim

#### Scenario: Another device attempts to download
- **WHEN** a device other than the delivery target presents or requests a download grant
- **THEN** the Hub SHALL deny the request and SHALL NOT disclose artifact bytes or metadata beyond what is needed to report denial

### Requirement: Artifact metadata supports integrity verification
The Hub SHALL provide the artifact's media type, byte length, cryptographic digest, and display name as part of its delivery metadata.

#### Scenario: Artifact is downloaded
- **WHEN** the device receives the artifact bytes
- **THEN** it SHALL be able to verify the byte length and digest against Hub metadata before marking the artifact received

#### Scenario: Artifact integrity check fails
- **WHEN** downloaded bytes do not match the advertised length or digest
- **THEN** the device SHALL reject the artifact and report an integrity failure without opening or installing it

### Requirement: Delivery state distinguishes receipt from user action
The Hub SHALL distinguish pending, claimed, downloaded, completed, failed, expired, and cancelled delivery states, and SHALL NOT treat push submission or notification display as proof of receipt or completion.

#### Scenario: Push provider accepts a reminder
- **WHEN** a push provider accepts a reminder for delivery
- **THEN** the Hub SHALL retain the existing delivery state until the device reports a claim or later state transition

#### Scenario: Device reports local handling
- **WHEN** the authenticated target device reports a completed or failed local action
- **THEN** the Hub SHALL persist that outcome with its timestamp and make it available to the originating task

# Spec Delta

## Purpose

让 Android 手机作为明确注册的任务接收与本地处理设备，使用户可在 App 中领取云端待办、接收文件并确认敏感操作，而无需让手机暴露通用 Shell。

## ADDED Requirements

### Requirement: Mobile device registration is user initiated
The Android App SHALL register a device only after the user completes an authenticated pairing flow, and SHALL retain its device credential using platform-protected storage.

#### Scenario: User pairs a phone
- **WHEN** the user completes the pairing flow in the authenticated App
- **THEN** the Hub SHALL associate the device with that account and return a device identity whose credential is stored using Android Keystore-backed protection

#### Scenario: Pairing is incomplete or revoked
- **WHEN** pairing fails, expires, or the user revokes the device
- **THEN** the App SHALL NOT claim tasks or download artifacts using that device identity

### Requirement: Mobile task claiming requires foreground authentication
The Android App SHALL authenticate with the Hub when opened and SHALL fetch pending tasks only for its registered device after the Hub rechecks current authorization.

#### Scenario: User opens the App with pending tasks
- **WHEN** the registered device authenticates successfully in the foreground
- **THEN** the App SHALL show its unexpired pending tasks and allow the user to claim an authorized task

#### Scenario: Authorization was revoked while the phone was offline
- **WHEN** the user opens the App and the Hub finds that a pending task is no longer authorized
- **THEN** the Hub SHALL withhold the task claim and the App SHALL show that the task is no longer available

### Requirement: Android background reminders use UnifiedPush
The Android App SHALL implement the UnifiedPush connector protocol and SHALL support ntfy Android as its first distributor with a self-hosted ntfy server. The Hub SHALL send RFC 8291 encrypted Web Push messages to the registered device endpoint. This path SHALL NOT require Xiaomi MiPush credentials, MiPush AAR, Google FCM, or Xiaomi store distribution approval.

#### Scenario: App process is not running but the distributor is active
- **WHEN** the Hub sends a valid reminder to the registered endpoint while the DSH App process is not running and the distributor can reach its server
- **THEN** the distributor SHALL deliver the message to the App receiver, and the App SHALL post a system notification without opening an Activity, claiming the task, downloading artifacts, or performing an operation

#### Scenario: User opens a reminder
- **WHEN** the user taps a DSH notification created from a UnifiedPush message
- **THEN** the App SHALL open its foreground inbox, authenticate with the Hub, and fetch current pending tasks rather than trusting task or authorization details from the notification

#### Scenario: Push is unavailable or not permitted
- **WHEN** registration is missing, the distributor/server is unavailable, the user force-stops the distributor or App, or system notification settings block alerts
- **THEN** the pending task SHALL remain available in the Hub until expiry or cancellation and SHALL be shown when the user next opens the App

#### Scenario: Invalid or stale push registration
- **WHEN** the distributor returns a replacement endpoint or the Hub detects an expired/invalid endpoint
- **THEN** the Hub SHALL atomically replace or revoke the device-bound registration and SHALL NOT treat the endpoint as evidence that the device is online

### Requirement: UnifiedPush registrations are device-bound
The Android App SHALL register its distributor endpoint and Web Push key material with the Hub over authenticated HTTPS. The Hub SHALL bind each registration to one mobile device, encrypt its auth secret at rest, and remove the registration when that device is revoked.

#### Scenario: Device re-registers with a new endpoint
- **WHEN** the App receives a replacement endpoint or encryption keys from its distributor
- **THEN** the Hub SHALL atomically activate the new registration and revoke the previous registration for that device

#### Scenario: Device is revoked
- **WHEN** the user revokes the mobile device
- **THEN** the Hub SHALL remove its UnifiedPush registrations and SHALL reject any subsequent send attempt for those endpoints

#### Scenario: Endpoint attempts to access an internal service
### Requirement: Hub restricts Web Push destinations
The Hub SHALL send Web Push only to HTTPS endpoints under the configured ntfy host. It SHALL reject redirects and private destination addresses unless the deployment explicitly allow-lists its private push-server address.

#### Scenario: Private ntfy server is explicitly allowed
- **WHEN** the configured ntfy endpoint resolves to a private address listed in the deployment allow-list
- **THEN** the Hub MAY send to that address after checking the resolved destination on each request

#### Scenario: Endpoint redirects to a disallowed destination
- **WHEN** the ntfy endpoint responds with a redirect to an unconfigured host or disallowed address
- **THEN** the Hub SHALL reject the send and SHALL NOT follow the redirect

#### Scenario: Endpoint resolves to a disallowed address
- **WHEN** a registered endpoint resolves to a loopback, link-local, or private address that is not explicitly allow-listed
- **THEN** the Hub SHALL reject the registration or send and SHALL NOT make a request to that address

### Requirement: FCM-free distributor lifecycle is visible
The Android setup SHALL document that self-hosted FCM-free delivery depends on the distributor maintaining a background connection. The App and Hub SHALL treat distributor availability as best-effort and SHALL NOT report it as DSH App availability.

#### Scenario: ntfy is configured for self-hosted FCM-free delivery
- **WHEN** the user enables background reminders with the ntfy F-Droid build and a self-hosted server
- **THEN** setup guidance SHALL explain that the Play Store build uses FCM, the persistent connection notification, Xiaomi autostart/battery settings, and that force-stop, network loss, or OEM process management can interrupt reminders

### Requirement: Android versions below 13 do not require notification runtime permission
For supported devices running Android versions below 13, the App SHALL NOT request `POST_NOTIFICATIONS` as a runtime permission and SHALL respect notification channel, system, and manufacturer notification settings.

#### Scenario: App runs on Android below 13
- **WHEN** the App registers for reminders on an Android version below 13
- **THEN** it SHALL configure the applicable notification channel and SHALL NOT show an Android 13 notification-permission request

#### Scenario: Notifications are disabled in system settings
- **WHEN** the App detects that notifications are disabled or cannot be confirmed as enabled
- **THEN** it SHALL explain how to enable them and SHALL preserve the in-App pending task list as the reliable way to retrieve work

### Requirement: Mobile artifact receipt verifies integrity before use
The App SHALL verify an artifact's advertised length and cryptographic digest before exposing it to another App or marking it received.

#### Scenario: Artifact passes verification
- **WHEN** the downloaded bytes match the Hub's advertised metadata
- **THEN** the App SHALL store the artifact in app-controlled storage and report the verified receipt to the Hub

#### Scenario: Artifact fails verification
- **WHEN** the downloaded bytes fail the length or digest check
- **THEN** the App SHALL delete or quarantine the bytes, report failure, and SHALL NOT open, share, or install the artifact

### Requirement: Sensitive mobile actions require local confirmation
The App SHALL require an explicit on-device user confirmation before installing an APK, opening an external App, or granting sensitive device access.

#### Scenario: APK delivery is ready to install
- **WHEN** a verified APK is available
- **THEN** the App SHALL present its identity and request the user's local confirmation before invoking the Android package installer

#### Scenario: User declines a sensitive action
- **WHEN** the user declines or dismisses the confirmation
- **THEN** the App SHALL leave the artifact available without performing the action and SHALL report that the action was declined or deferred

### Requirement: Mobile App does not provide general command execution
The Android App SHALL expose only explicitly registered typed capabilities and delivery actions and SHALL NOT provide Shell access, arbitrary file browsing, or silent package installation.

#### Scenario: Request targets an unsupported mobile operation
- **WHEN** the Hub or another client requests Shell, arbitrary file access, or a capability not advertised by the App
- **THEN** the App SHALL reject the request and SHALL NOT perform the operation

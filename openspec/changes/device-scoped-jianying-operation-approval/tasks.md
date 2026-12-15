# Tasks

## 1. Device-scoped operation policy

- [x] 1.1 Implement device-scope validation and exact operation ID/version matching for requirement “Device-scoped operation grants are narrowly configured” and “Device grants authorize only exact operations across tasks”; verify the policy code rejects invalid scopes and ignores unlisted operations.
- [x] 1.2 Carry the optional device scope through the plugin configuration and persisted authorization path; verify existing project/task grant fields retain their current mapping.
- [x] 1.3 Lazy-load the optional `web-push` dependency so the Hub bundle imports when UnifiedPush is disabled; verify the built entry imports with the deployment runtime dependency path.

## 2. Jianying integration guidance

- [x] 2.1 Document separate exact `assets.list@1` and `draft.create-preview@1` grants for multiple devices and remove the obsolete per-request approval expectation; verify the sample uses distinct placeholder device IDs and finite expiry.
- [x] 2.2 Review the implementation against the stricter-grant, expiry/revocation, local-confirmation, manifest, and audit requirements; document that the actual registered device IDs are required before activation.

## 3. Production activation

- [x] 3.1 Deploy the built bundle to the active profile-referenced path with a rollback copy; verify the Hub entry imports in the running Node 22 environment.
- [x] 3.2 Add the exact `windows-desktop` grant, restart Superagent, and verify the unit, container, authorization revision, and grant fields.

/** Public adapter surface for execution daemons that register local capabilities. */
export { CapabilityRegistry } from './daemon/capability-registry.ts'
export type {
  CapabilityProbeResult,
  LocalCapabilityDefinition,
  LocalCapabilityProvider,
} from './daemon/capability-registry.ts'

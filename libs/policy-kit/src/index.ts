/**
 * `@bosun/policy-kit`: evaluation and checking of Cedar and Dogwood policies with the official evaluators
 * (D-009). Used by the policy tests, by the control plane's custom-policy path and by the replay harness.
 * Nothing here calls AWS; what the kit cannot establish locally is stated on the function that falls short.
 */
export {
  buildProbes,
  type CeilingCheck,
  type Counterexample,
  checkProperty,
  checkWithinCeiling,
  OUT_OF_ENUM,
  type ProbeSpec,
} from './ceiling.ts';
export { init } from './engines.ts';
export { POLICY_KIT_ERROR_CODES, PolicyKitError, type PolicyKitErrorCode } from './errors.ts';
export { authorize, replayDiff, replaySession } from './evaluate.ts';
export {
  type CustomExample,
  type CustomExamples,
  CustomExamplesSchema,
  type PackManifest,
  PackManifestSchema,
  type PackPolicyEntry,
  PackPolicyEntrySchema,
  type RecordedCall,
  type RecordedSession,
  RecordedSessionSchema,
  type VariantGroup,
} from './pack.ts';
export {
  ACTION_TYPE,
  buildSchema,
  type FieldSpec,
  type FieldType,
  type GatewaySchema,
  PRINCIPAL_TYPE,
  RESOURCE_TYPE,
  type ToolDescriptor,
  ToolDescriptorSchema,
  type ToolSpec,
} from './schema.ts';
export { renderTemplate } from './template.ts';
export type {
  AuthorizationRequest,
  CallOutcome,
  Decision,
  DecisionReason,
  EvaluationOptions,
  Finding,
  HistoryScope,
  InputValue,
  PolicyDoc,
  PolicyKind,
  PolicyLabel,
  PolicyLanguage,
  PolicySet,
  Principal,
  ReplayChange,
  ReplayDiff,
  SessionCall,
  SessionReplay,
  ToolInput,
} from './types.ts';
export { ENGINE_LIMITS, validatePolicySet } from './validate.ts';

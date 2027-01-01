export { MemoryJournal, TestClock, TestIds } from "#control/testing";
export { generateValidSamples, generateInvalidSamples } from "./schema-samples";
export { verifyDirectBinding, type BindingVerificationReport, verifyDirectHandlers, type HandlerVerificationFailure, type HandlerVerificationReport } from "./handler-verifier";
export { verifyObservedReadEquivalence, type DifferentialStep, type ObservedReadDifferentialReport, type ObservedReadMismatch } from "./observed-read-verifier";
export { verifyControlCrashRecovery, type ControlCrashPoint, type ControlCrashCaseReport, type ControlCrashMatrixReport } from "./control-crash-harness";
export {
  createFootprintAccumulator,
  createFootprintTracker,
  verifyFootprint,
  type FootprintAccumulator,
  type FootprintAccumulatorReport,
  type FootprintOutcomeHint,
  type FootprintTracker,
  type FootprintVerificationReport,
  type ObservedFootprintTouches,
  type VerifyFootprintOptions,
} from "./footprint-verifier";

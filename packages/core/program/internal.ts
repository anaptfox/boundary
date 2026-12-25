/**
 * Package-private helpers shared by Boundary's own modules through the
 * `#program/internal` import. Not exported to consumers: their behavior is an
 * implementation detail, not portable law.
 */
export { compareUtf8, snapshotForHash } from "./json";
export { exactObject, snapshotJson } from "./snapshot";
export { compileSchema } from "./schema";
export {
  DIAGNOSTIC_PROVENANCE_SYMBOL,
  LOCAL_BOUNDARY_VERSION,
  LOCAL_INSTANCE_ID,
  formatDuplicateBoundaryInstanceMessage,
  readForeignProvenance,
  recordDiagnosticProvenance,
  stampDiagnosticProvenance,
  type DiagnosticProvenance,
} from "./instance-diagnostic";

export {
  compareSemver,
  isProcessAlive,
  parseSemver,
  readServiceRecord,
  removeServiceRecordIfOwned,
  resolveServiceFilePath,
  resolveSocketPath,
  resolveXdgStateDir,
  shouldEvict,
  writePrivateJsonAtomic,
  writeServiceRecord,
  type EvictionDecision,
  type ParsedSemver,
  type ServiceRecord,
  type ServiceTransport,
} from "./xdg";

export {
  buildConnectionFileRecord,
  readConnectionFile,
  removeConnectionFile,
  writeConnectionFile,
  type ConnectionFileRecord,
  type ReadConnectionFileOptions,
} from "./connection-file";

export { createFileSpillSink } from "./spill-node";

export {
  connectLocalDaemon,
  createServiceFetch,
  createUnixSocketFetch,
  discoverLocalDaemon,
  ensureLocalDaemon,
  probeServiceHealth,
  startLocalDaemon,
  type ConnectedLocalDaemon,
  type ConnectLocalDaemonOptions,
  type EnsuredLocalDaemon,
  type EnsureLocalDaemonOptions,
  type StartedLocalDaemon,
  type StartLocalDaemonOptions,
} from "./daemon";

export {
  createJobLedger,
  type CreateJobInput,
  type DurableJobRecord,
  type JobLedger,
  type ReconciledJobReport,
  type WorkerOwnershipState,
} from "./worker-handoff";

export {
  exitCodeForEnvelope,
  formatCliEnvelope,
  writeNdjsonLine,
  type CliFormatOptions,
} from "./cli";

export {
  parseCliArgs,
  runHarnessCli,
  type ParsedCliArgs,
  type RunHarnessCliOptions,
  type RunHarnessCliResult,
} from "./cli-runner";

export {
  CarrierTransportError,
  createDuplexCarrierFetch,
  type DuplexCarrierFetch,
  type DuplexCarrierFetchOptions,
} from "./carrier";

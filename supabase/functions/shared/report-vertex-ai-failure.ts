import {
  reportEdgeFunctionError,
  type ReportEdgeFunctionErrorInput,
} from "./edge-error-alert.ts";

type EdgeReporterInput = ReportEdgeFunctionErrorInput;

type ReportVertexAiFailureInput = {
  functionName: string;
  error: unknown;
  phase: string;
  modelName?: string;
  context?: Record<string, unknown>;
  /** Classification; see shared/edge-error-alert.ts. Defaults to error. */
  severity?: EdgeReporterInput["severity"];
  code?: string;
  retryable?: boolean;
  recovery?: EdgeReporterInput["recovery"];
  persistence?: EdgeReporterInput["persistence"];
  userId?: string | null;
  reportImpl?: (input: EdgeReporterInput) => Promise<unknown>;
  logImpl?: (...args: unknown[]) => void;
};

export async function reportVertexAiFailure(
  input: ReportVertexAiFailureInput,
): Promise<void> {
  const reportImpl = input.reportImpl ?? reportEdgeFunctionError;
  const logImpl = input.logImpl ?? console.error;

  try {
    await reportImpl({
      functionName: input.functionName,
      error: input.error,
      ...(input.severity ? { severity: input.severity } : {}),
      ...(input.code ? { code: input.code } : {}),
      phase: input.phase,
      ...(input.retryable !== undefined ? { retryable: input.retryable } : {}),
      ...(input.recovery ? { recovery: input.recovery } : {}),
      ...(input.persistence ? { persistence: input.persistence } : {}),
      ...(input.userId ? { userId: input.userId } : {}),
      context: {
        provider: "vertex-ai",
        phase: input.phase,
        ...(input.modelName ? { modelName: input.modelName } : {}),
        ...(input.context ?? {}),
      },
    });
  } catch (reportError) {
    logImpl(`[${input.functionName}] reportEdgeFunctionError failed`, {
      phase: input.phase,
      error: String(reportError),
    });
  }
}

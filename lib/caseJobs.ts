import { PROXY_MAX_DURATION_SECONDS } from "./proxyDuration.ts";
import { ANALYSIS_PIPELINE_STEP_ORDER } from "./analysisStream.ts";

/**
 * Progress record for a long-running case job, stored on the case row in
 * `cases.analysis_job` and `cases.game_plan_job`. The mobile app reads the
 * same shape, so keep the field names and values stable.
 */
export type CaseJobStatus = "running" | "completed" | "failed";

export type CaseJob = {
  status: CaseJobStatus;
  /** Latest backend step, e.g. "legal_assessment", "evidence_strategy". */
  step: string | null;
  /** Latest step message. */
  message: string | null;
  /** 0..1, never decreases. */
  progress: number;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  error: string | null;
};

export type CaseJobKind = "analysis" | "game_plan";

/** A "running" record older than this is dead (the function hit maxDuration). */
export const CASE_JOB_STALE_MS = (PROXY_MAX_DURATION_SECONDS + 60) * 1000;

/** At most one step-change write per this interval. Final states always write. */
export const CASE_JOB_WRITE_THROTTLE_MS = 2_000;

/** Messages and errors are clipped before they are stored. */
export const CASE_JOB_TEXT_MAX = 500;

/**
 * Backend analysis step variants and the pipeline step they belong to.
 * StreamingAnalysisDisplay groups its step list with the same map.
 */
export const ANALYSIS_STEP_GROUPING: Record<string, string> = {
  // Backend often sends these for the warm-up phase; normalize to `status` so sort order stays first
  Initialization: "status",
  initialization: "status",
  initializing: "status",
  entity_relationships: "entity_relationships",
  entity_relationships_complete: "entity_relationships",
  charges_analysis: "charges_analysis",
  rag_retrieval: "precedent_retrieval",
  precedent_extraction: "precedent_retrieval",
  llm_precedent_generation: "precedent_retrieval",
  outcome_prediction: "outcome_prediction",
  outcome_prediction_complete: "outcome_prediction",
  factors_analysis: "factors_analysis",
  factors_analysis_complete: "factors_analysis",
  legal_assessment: "legal_assessment",
  legal_assessment_complete: "legal_assessment",
  strategic_recommendations: "strategic_recommendations",
  strategic_recommendations_complete: "strategic_recommendations",
  executive_summary: "executive_summary",
  executive_summary_complete: "executive_summary",
};

export const GAME_PLAN_STEP_ORDER = [
  "initialization",
  "opening_strategy",
  "opening_complete",
  "evidence_strategy",
  "evidence_complete",
  "witness_strategy",
  "witness_complete",
  "closing_strategy",
  "closing_complete",
] as const;

/** Pipeline step an analysis step variant belongs to (e.g. `rag_retrieval` -> `precedent_retrieval`). */
export function analysisBaseStep(step: string | null | undefined): string {
  if (!step) return "status";
  const grouped = ANALYSIS_STEP_GROUPING[step];
  if (grouped) return grouped;
  if (step.endsWith("_complete")) return step.slice(0, -"_complete".length);
  return step;
}

function stepIndex(kind: CaseJobKind, step: string | null | undefined): { index: number; total: number } {
  if (kind === "analysis") {
    const order = ANALYSIS_PIPELINE_STEP_ORDER as readonly string[];
    return { index: order.indexOf(analysisBaseStep(step)), total: order.length };
  }
  const order = GAME_PLAN_STEP_ORDER as readonly string[];
  return { index: step ? order.indexOf(step) : -1, total: order.length };
}

/**
 * Progress after a step: (index + 1) / (steps + 1), never below `previous`.
 * Unknown steps keep `previous`. Only completion reaches 1.
 */
export function caseJobStepProgress(
  kind: CaseJobKind,
  step: string | null | undefined,
  previous: number = 0,
): number {
  const { index, total } = stepIndex(kind, step);
  if (index < 0) return previous;
  return Math.max(previous, (index + 1) / (total + 1));
}

function clip(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > CASE_JOB_TEXT_MAX ? trimmed.slice(0, CASE_JOB_TEXT_MAX) : trimmed;
}

/** Read a job column value. Anything that is not a job record becomes null. */
export function parseCaseJob(value: unknown): CaseJob | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.status !== "running" && v.status !== "completed" && v.status !== "failed") return null;
  if (typeof v.started_at !== "string") return null;
  const progress = typeof v.progress === "number" && Number.isFinite(v.progress)
    ? Math.min(1, Math.max(0, v.progress))
    : 0;
  return {
    status: v.status,
    step: typeof v.step === "string" ? v.step : null,
    message: typeof v.message === "string" ? v.message : null,
    progress,
    started_at: v.started_at,
    updated_at: typeof v.updated_at === "string" ? v.updated_at : v.started_at,
    finished_at: typeof v.finished_at === "string" ? v.finished_at : null,
    error: typeof v.error === "string" ? v.error : null,
  };
}

/** True only for a "running" record started less than CASE_JOB_STALE_MS ago. */
export function isCaseJobRunning(job: unknown, now: number = Date.now()): boolean {
  const parsed = parseCaseJob(job);
  if (!parsed || parsed.status !== "running") return false;
  const started = Date.parse(parsed.started_at);
  if (!Number.isFinite(started)) return false;
  return now - started < CASE_JOB_STALE_MS;
}

/** A "running" record that is too old to still be alive. */
export function isCaseJobStale(job: unknown, now: number = Date.now()): boolean {
  const parsed = parseCaseJob(job);
  return Boolean(parsed && parsed.status === "running" && !isCaseJobRunning(parsed, now));
}

/** Whole-number percentage for badges and progress bars (0..100). */
export function caseJobPercent(job: CaseJob | null | undefined): number {
  if (!job) return 0;
  return Math.round(Math.min(1, Math.max(0, job.progress)) * 100);
}

export type CaseJobSseEvent = {
  type?: unknown;
  step?: unknown;
  message?: unknown;
};

export type JobRecorder = {
  /** Writes the initial running record. */
  start(): Promise<void>;
  /** Feed a forwarded SSE event. Only `status` and `reasoning` events count. */
  event(sseEvent: CaseJobSseEvent): void;
  /** Writes the completed record. Call only after the result is saved. */
  complete(): Promise<void>;
  /** Writes the failed record. */
  fail(message: string): Promise<void>;
  /** Latest in-memory state (null before start). */
  snapshot(): CaseJob | null;
};

export type JobRecorderOptions = {
  kind: CaseJobKind;
  now?: () => number;
  throttleMs?: number;
  onWriteError?: (error: unknown) => void;
};

/**
 * Record a job's progress through `write`. Writes on start, on step changes
 * (throttled, latest state wins), and on complete/fail. Write errors are logged
 * and swallowed so a missing column never breaks the job itself. Writes are
 * serialized, so a slow write can never land after the final state.
 */
export function createJobRecorder(
  write: (job: CaseJob) => Promise<void>,
  options: JobRecorderOptions = { kind: "analysis" },
): JobRecorder {
  const now = options.now ?? Date.now;
  const throttleMs = options.throttleMs ?? CASE_JOB_WRITE_THROTTLE_MS;
  const onWriteError =
    options.onWriteError ??
    ((error: unknown) => {
      const message = error instanceof Error ? error.message : "unknown";
      console.warn("[caseJobs] job write failed:", options.kind, message);
    });

  let job: CaseJob | null = null;
  let terminal = false;
  let lastWriteAt = -Infinity;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  const iso = () => new Date(now()).toISOString();

  const enqueueWrite = (): Promise<void> => {
    if (!job) return chain;
    const snapshot: CaseJob = { ...job };
    lastWriteAt = now();
    chain = chain.then(async () => {
      try {
        await write(snapshot);
      } catch (error) {
        onWriteError(error);
      }
    });
    return chain;
  };

  const clearPending = () => {
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = null;
  };

  const scheduleWrite = () => {
    const wait = lastWriteAt + throttleMs - now();
    if (wait <= 0) {
      clearPending();
      void enqueueWrite();
      return;
    }
    if (pendingTimer) return; // the pending write sends the latest state
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (!terminal) void enqueueWrite();
    }, wait);
  };

  const finish = (status: "completed" | "failed", error: string | null): Promise<void> => {
    if (terminal || !job) return chain;
    terminal = true;
    clearPending();
    const at = iso();
    job = {
      ...job,
      status,
      progress: status === "completed" ? 1 : job.progress,
      updated_at: at,
      finished_at: at,
      error,
    };
    return enqueueWrite();
  };

  return {
    start() {
      if (job) return chain;
      const at = iso();
      job = {
        status: "running",
        step: null,
        message: null,
        progress: 0,
        started_at: at,
        updated_at: at,
        finished_at: null,
        error: null,
      };
      return enqueueWrite();
    },
    event(sseEvent) {
      if (!job || terminal) return;
      if (sseEvent.type !== "status" && sseEvent.type !== "reasoning") return;
      const step = typeof sseEvent.step === "string" && sseEvent.step ? sseEvent.step : null;
      const message = clip(sseEvent.message);
      const stepChanged = step !== null && step !== job.step;
      job = {
        ...job,
        step: step ?? job.step,
        message: message ?? job.message,
        progress: Math.min(0.99, caseJobStepProgress(options.kind, step, job.progress)),
        updated_at: iso(),
      };
      if (stepChanged) scheduleWrite();
    },
    complete() {
      return finish("completed", null);
    },
    fail(message) {
      return finish("failed", clip(message) ?? "failed");
    },
    snapshot() {
      return job ? { ...job } : null;
    },
  };
}

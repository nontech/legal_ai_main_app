import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CASE_JOB_STALE_MS,
  analysisBaseStep,
  caseJobPercent,
  caseJobStepProgress,
  createJobRecorder,
  isCaseJobRunning,
  isCaseJobStale,
  parseCaseJob,
  type CaseJob,
} from "./caseJobs.ts";
import { PROXY_MAX_DURATION_SECONDS } from "./proxyDuration.ts";
import { ANALYSIS_PIPELINE_STEP_ORDER } from "./analysisStream.ts";

const T0 = Date.parse("2026-12-09T12:00:00.000Z");

function job(partial: Partial<CaseJob> = {}): CaseJob {
  return {
    status: "running",
    step: null,
    message: null,
    progress: 0,
    started_at: new Date(T0).toISOString(),
    updated_at: new Date(T0).toISOString(),
    finished_at: null,
    error: null,
    ...partial,
  };
}

function clock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("isCaseJobRunning", () => {
  it("uses maxDuration plus a minute as the stale cutoff", () => {
    assert.equal(CASE_JOB_STALE_MS, (PROXY_MAX_DURATION_SECONDS + 60) * 1000);
  });

  it("is true only for a fresh running record", () => {
    assert.equal(isCaseJobRunning(job(), T0 + 1000), true);
    assert.equal(isCaseJobRunning(job(), T0 + CASE_JOB_STALE_MS - 1), true);
    assert.equal(isCaseJobRunning(job(), T0 + CASE_JOB_STALE_MS), false);
    assert.equal(isCaseJobRunning(job({ status: "completed" }), T0 + 1000), false);
    assert.equal(isCaseJobRunning(job({ status: "failed" }), T0 + 1000), false);
  });

  it("treats missing or malformed values as not running", () => {
    assert.equal(isCaseJobRunning(null, T0), false);
    assert.equal(isCaseJobRunning(undefined, T0), false);
    assert.equal(isCaseJobRunning("running", T0), false);
    assert.equal(isCaseJobRunning({ status: "running" }, T0), false);
    assert.equal(isCaseJobRunning(job({ started_at: "not a date" }), T0), false);
  });

  it("flags an old running record as stale", () => {
    assert.equal(isCaseJobStale(job(), T0 + CASE_JOB_STALE_MS + 1), true);
    assert.equal(isCaseJobStale(job(), T0 + 1000), false);
    assert.equal(isCaseJobStale(job({ status: "completed" }), T0 + CASE_JOB_STALE_MS + 1), false);
  });
});

describe("parseCaseJob", () => {
  it("keeps a valid record and clamps progress", () => {
    const parsed = parseCaseJob({ ...job(), progress: 3 });
    assert.equal(parsed?.status, "running");
    assert.equal(parsed?.progress, 1);
    assert.equal(caseJobPercent(parseCaseJob({ ...job(), progress: 0.404 })), 40);
  });

  it("rejects unknown statuses and arrays", () => {
    assert.equal(parseCaseJob({ ...job(), status: "queued" }), null);
    assert.equal(parseCaseJob([job()]), null);
  });
});

describe("step progress", () => {
  it("maps analysis step variants like the streaming display", () => {
    assert.equal(analysisBaseStep("rag_retrieval"), "precedent_retrieval");
    assert.equal(analysisBaseStep("legal_assessment_complete"), "legal_assessment");
    assert.equal(analysisBaseStep("initialization"), "status");
    assert.equal(analysisBaseStep(undefined), "status");
    assert.equal(analysisBaseStep("finalization"), "finalization");
  });

  it("computes (index + 1) / (steps + 1) for analysis", () => {
    const total = ANALYSIS_PIPELINE_STEP_ORDER.length;
    const idx = ANALYSIS_PIPELINE_STEP_ORDER.indexOf("legal_assessment");
    assert.equal(caseJobStepProgress("analysis", "legal_assessment"), (idx + 1) / (total + 1));
    assert.equal(
      caseJobStepProgress("analysis", "legal_assessment_complete"),
      caseJobStepProgress("analysis", "legal_assessment"),
    );
  });

  it("computes game plan progress and never decreases", () => {
    assert.equal(caseJobStepProgress("game_plan", "initialization"), 1 / 10);
    assert.equal(caseJobStepProgress("game_plan", "closing_complete"), 9 / 10);
    assert.equal(caseJobStepProgress("game_plan", "opening_strategy", 0.5), 0.5);
    assert.equal(caseJobStepProgress("game_plan", "unknown_step", 0.3), 0.3);
  });
});

describe("createJobRecorder", () => {
  it("writes start, throttles step changes, and always writes the final state", async () => {
    const c = clock();
    const writes: CaseJob[] = [];
    const recorder = createJobRecorder(async (j) => { writes.push(j); }, {
      kind: "game_plan",
      now: c.now,
      throttleMs: 2000,
    });

    await recorder.start();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].status, "running");
    assert.equal(writes[0].progress, 0);

    c.advance(2500);
    recorder.event({ type: "status", step: "initialization", message: "Starting" });
    await tick();
    assert.equal(writes.length, 2);
    assert.equal(writes[1].step, "initialization");
    assert.equal(writes[1].message, "Starting");

    // Within the throttle window: no immediate write.
    c.advance(100);
    recorder.event({ type: "status", step: "opening_strategy", message: "Opening" });
    recorder.event({ type: "reasoning", step: "evidence_strategy", message: "Evidence" });
    recorder.event({ type: "complete", step: "closing_complete" });
    recorder.event({ type: "ping" });
    await tick();
    assert.equal(writes.length, 2);

    await recorder.complete();
    assert.equal(writes.length, 3);
    const last = writes[2];
    assert.equal(last.status, "completed");
    assert.equal(last.progress, 1);
    assert.equal(last.step, "evidence_strategy");
    assert.ok(last.finished_at);
    assert.equal(last.error, null);

    // Terminal: nothing else is written.
    recorder.event({ type: "status", step: "closing_strategy" });
    await recorder.fail("late");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(writes.length, 3);
  });

  it("flushes a throttled step change after the window", async () => {
    const writes: CaseJob[] = [];
    const recorder = createJobRecorder(async (j) => { writes.push(j); }, {
      kind: "analysis",
      throttleMs: 20,
    });
    await recorder.start();
    recorder.event({ type: "status", step: "charges_analysis", message: "a" });
    recorder.event({ type: "status", step: "legal_assessment", message: "b" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(writes.length, 2);
    assert.equal(writes[1].step, "legal_assessment");
    assert.ok(writes[1].progress > 0 && writes[1].progress < 1);
  });

  it("keeps progress monotonic and below 1 while running", async () => {
    const c = clock();
    const writes: CaseJob[] = [];
    const recorder = createJobRecorder(async (j) => { writes.push(j); }, {
      kind: "analysis",
      now: c.now,
      throttleMs: 0,
    });
    await recorder.start();
    recorder.event({ type: "status", step: "executive_summary" });
    c.advance(1);
    recorder.event({ type: "status", step: "charges_analysis" });
    await tick();
    const progresses = writes.map((w) => w.progress);
    for (let i = 1; i < progresses.length; i += 1) {
      assert.ok(progresses[i] >= progresses[i - 1]);
    }
    assert.ok(recorder.snapshot()!.progress < 1);
    assert.equal(recorder.snapshot()!.step, "charges_analysis");
  });

  it("records failures with a clipped message", async () => {
    const writes: CaseJob[] = [];
    const recorder = createJobRecorder(async (j) => { writes.push(j); }, { kind: "analysis" });
    await recorder.start();
    await recorder.fail("x".repeat(2000));
    assert.equal(writes.at(-1)?.status, "failed");
    assert.equal(writes.at(-1)?.error?.length, 500);
    assert.ok(writes.at(-1)?.finished_at);
  });

  it("swallows write errors", async () => {
    const errors: unknown[] = [];
    const recorder = createJobRecorder(async () => { throw new Error("column does not exist"); }, {
      kind: "analysis",
      onWriteError: (e) => errors.push(e),
    });
    await recorder.start();
    recorder.event({ type: "status", step: "charges_analysis" });
    await recorder.complete();
    assert.ok(errors.length >= 2);
    assert.equal(recorder.snapshot()?.status, "completed");
  });

  it("does nothing before start", async () => {
    const writes: CaseJob[] = [];
    const recorder = createJobRecorder(async (j) => { writes.push(j); }, { kind: "analysis" });
    recorder.event({ type: "status", step: "charges_analysis" });
    await recorder.complete();
    assert.equal(writes.length, 0);
    assert.equal(recorder.snapshot(), null);
  });
});

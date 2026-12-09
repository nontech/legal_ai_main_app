"use client";

import { useEffect, useRef, useState } from "react";
import { isCaseJobRunning, parseCaseJob, type CaseJob } from "@/lib/caseJobs";

/** Poll interval for pages and lists while a case job runs. */
export const CASE_JOB_PAGE_POLL_MS = 5_000;

type JobColumns = { analysis_job?: unknown; game_plan_job?: unknown } | null | undefined;

export type CaseJobsState = {
  analysisJob: CaseJob | null;
  gamePlanJob: CaseJob | null;
  analysisRunning: boolean;
  gamePlanRunning: boolean;
};

/**
 * Track the background jobs of one case. Seeds from `row` (whatever the page
 * already loaded) and, while a job runs, polls GET /api/cases/{id} every 5 s.
 * `onJobFinished` fires once when a job stops running, so the page can reload
 * the saved result without a full reload.
 */
export function useCaseJobs(
  caseId: string | null | undefined,
  row: JobColumns,
  onJobFinished?: (kind: "analysis" | "game_plan", job: CaseJob | null) => void,
): CaseJobsState {
  const [analysisJob, setAnalysisJob] = useState<CaseJob | null>(() => parseCaseJob(row?.analysis_job));
  const [gamePlanJob, setGamePlanJob] = useState<CaseJob | null>(() => parseCaseJob(row?.game_plan_job));
  const [now, setNow] = useState(() => Date.now());
  const onFinishedRef = useRef(onJobFinished);
  onFinishedRef.current = onJobFinished;

  const analysisSeed = row ? JSON.stringify(row.analysis_job ?? null) : null;
  const gamePlanSeed = row ? JSON.stringify(row.game_plan_job ?? null) : null;
  useEffect(() => {
    if (analysisSeed !== null) setAnalysisJob(parseCaseJob(JSON.parse(analysisSeed)));
  }, [analysisSeed]);
  useEffect(() => {
    if (gamePlanSeed !== null) setGamePlanJob(parseCaseJob(JSON.parse(gamePlanSeed)));
  }, [gamePlanSeed]);

  const analysisRef = useRef(analysisJob);
  const gamePlanRef = useRef(gamePlanJob);
  analysisRef.current = analysisJob;
  gamePlanRef.current = gamePlanJob;

  const analysisRunning = isCaseJobRunning(analysisJob, now);
  const gamePlanRunning = isCaseJobRunning(gamePlanJob, now);
  const anyRunning = analysisRunning || gamePlanRunning;

  useEffect(() => {
    if (!caseId || !anyRunning) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/cases/${caseId}`, { cache: "no-store" });
        const json = await res.json();
        if (cancelled || !json?.ok || !json.data) return;
        const nextAnalysis = parseCaseJob(json.data.analysis_job);
        const nextGamePlan = parseCaseJob(json.data.game_plan_job);
        const at = Date.now();
        setNow(at);
        const analysisFinished =
          isCaseJobRunning(analysisRef.current, at) && !isCaseJobRunning(nextAnalysis, at);
        const gamePlanFinished =
          isCaseJobRunning(gamePlanRef.current, at) && !isCaseJobRunning(nextGamePlan, at);
        analysisRef.current = nextAnalysis;
        gamePlanRef.current = nextGamePlan;
        setAnalysisJob(nextAnalysis);
        setGamePlanJob(nextGamePlan);
        if (analysisFinished) onFinishedRef.current?.("analysis", nextAnalysis);
        if (gamePlanFinished) onFinishedRef.current?.("game_plan", nextGamePlan);
      } catch {
        /* try again on the next tick */
      }
    }, CASE_JOB_PAGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [caseId, anyRunning]);

  return { analysisJob, gamePlanJob, analysisRunning, gamePlanRunning };
}

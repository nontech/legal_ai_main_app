"use client";

import { useTranslations } from "next-intl";
import { caseJobPercent, type CaseJob } from "@/lib/caseJobs";

/** "Analyzing… 40%" / "Building game plan… 40%" while a case job runs on the server. */
export default function CaseJobBadge({
  kind,
  job,
  className = "",
}: {
  kind: "analysis" | "game_plan";
  job: CaseJob | null;
  className?: string;
}) {
  const t = useTranslations("caseJobs");
  const percent = caseJobPercent(job);
  const label =
    kind === "analysis"
      ? t("analyzing", { percent })
      : t("buildingGamePlan", { percent });
  return (
    <span
      role="status"
      aria-live="polite"
      className={`inline-flex items-center gap-1.5 rounded-full border border-primary-200 bg-primary-100/60 px-3 py-1 text-xs font-semibold text-primary-900 ${className}`}
    >
      <span className="h-2 w-2 animate-pulse rounded-full bg-primary-600" aria-hidden />
      {label}
    </span>
  );
}

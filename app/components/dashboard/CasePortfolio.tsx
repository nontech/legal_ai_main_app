"use client";

import { useState, useEffect } from "react";
import { useRouter, useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import LogoLoader from "../LogoLoader";
import CaseJobBadge from "../CaseJobBadge";
import { CASE_JOB_PAGE_POLL_MS } from "@/hooks/useCaseJobs";
import { isCaseJobRunning, parseCaseJob, type CaseJob } from "@/lib/caseJobs";

interface DBCase {
  id: string;
  case_details?: any;
  case_type?: string | null;
  role?: string | null;
  jurisdiction?: any;
  created_at: string;
  owner_id?: string | null;
  result?: any;
  analysis_job?: unknown;
  game_plan_job?: unknown;
}

interface Case {
  id: string;
  title: string;
  type: "Criminal" | "Civil";
  status: "Active" | "Completed" | "Under Review";
  currentStep: string;
  yourRole: string;
  permissions: string;
  priority: "High" | "Medium" | "Low";
  documents: number;
  lastUpdated: string;
  analysisJob: CaseJob | null;
  gamePlanJob: CaseJob | null;
}

// Map DB case to UI case
function getCaseTitle(dbCase: DBCase): string | null {
  const rawTitle = dbCase.case_details?.["case_information"]?.caseName;
  if (!rawTitle) return null;
  const trimmed = rawTitle.trim();
  if (!trimmed || trimmed.toLowerCase() === "untitled case") {
    return null;
  }
  return trimmed;
}

function mapDBCaseToUI(dbCase: DBCase): Case {
  const details = dbCase.case_details || {};
  const title =
    getCaseTitle(dbCase) ||
    `Case ${dbCase.id.slice(0, 8).toUpperCase()}`;
  const caseType = dbCase.case_type === "criminal" ? "Criminal" : "Civil";

  // Calculate lastUpdated as relative time
  const createdAt = new Date(dbCase.created_at);
  const now = new Date();
  const diffMs = now.getTime() - createdAt.getTime();
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffHours / 24);

  let lastUpdated = "just now";
  if (diffHours > 0) lastUpdated = `${diffHours} hour${diffHours > 1 ? "s" : ""} ago`;
  if (diffDays > 0) lastUpdated = `${diffDays} day${diffDays > 1 ? "s" : ""} ago`;

  return {
    id: dbCase.id,
    title,
    type: caseType as "Criminal" | "Civil",
    status: "Active",
    currentStep: "Analysis",
    yourRole: dbCase.role || "Plaintiff",
    permissions: "Admin",
    priority: "Medium",
    documents: 0,
    lastUpdated,
    analysisJob: parseCaseJob(dbCase.analysis_job),
    gamePlanJob: parseCaseJob(dbCase.game_plan_job),
  };
}

// Only show cases that have analysis results, or whose first analysis is running
function isValidCase(dbCase: DBCase): boolean {
  return Boolean(dbCase?.id && (dbCase?.result || isCaseJobRunning(dbCase?.analysis_job)));
}

export default function CasePortfolio() {
  const router = useRouter();
  const params = useParams();
  const country = params?.country as string || 'us';
  const locale = params?.locale as string || 'en';
  const t = useTranslations("casePortfolio");
  const tNav = useTranslations("navigation");
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("All Statuses");
  const [typeFilter, setTypeFilter] = useState("All Types");
  const [cases, setCases] = useState<Case[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    const fetchCases = async () => {
      try {
        const res = await fetch("/api/cases");
        const json = await res.json();

        if (res.status === 401) {
          setIsAuthenticated(false);
          setCases([]);
        } else if (!res.ok || !json?.ok) {
          setError(json?.error || "Failed to fetch cases");
          setCases([]);
        } else {
          setIsAuthenticated(true);
          const dbCases: DBCase[] = json.cases || [];
          // Filter out untitled cases and map to UI cases
          const uiCases = dbCases
            .filter(isValidCase)
            .map(mapDBCaseToUI);
          setCases(uiCases);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Unknown error");
        setCases([]);
      } finally {
        setIsLoading(false);
      }
    };

    fetchCases();
  }, []);

  // While a case has a running job, poll it every 5 s so its badge turns into
  // the result without a reload.
  const runningIds = cases
    .filter((c) => isCaseJobRunning(c.analysisJob) || isCaseJobRunning(c.gamePlanJob))
    .map((c) => c.id)
    .join(",");
  useEffect(() => {
    if (!runningIds) return;
    const ids = runningIds.split(",");
    let cancelled = false;
    const timer = setInterval(async () => {
      const updates = await Promise.all(
        ids.map(async (id) => {
          try {
            const res = await fetch(`/api/cases/${id}`, { cache: "no-store" });
            const json = await res.json();
            return json?.ok && json.data ? (json.data as DBCase) : null;
          } catch {
            return null;
          }
        })
      );
      if (cancelled) return;
      setCases((prev) =>
        prev.map((c) => {
          const row = updates.find((u) => u?.id === c.id);
          if (!row) return c;
          return {
            ...c,
            analysisJob: parseCaseJob(row.analysis_job),
            gamePlanJob: parseCaseJob(row.game_plan_job),
          };
        })
      );
    }, CASE_JOB_PAGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [runningIds]);

  const filteredCases = cases.filter((case_) => {
    const matchesSearch =
      case_.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      case_.id.toLowerCase().includes(searchQuery.toLowerCase());
    const matchesStatus =
      statusFilter === "All Statuses" ||
      case_.status === statusFilter;
    const matchesType =
      typeFilter === "All Types" || case_.type === typeFilter;
    return matchesSearch && matchesStatus && matchesType;
  });

  const handleDelete = async (caseId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm(t("deleteConfirm"))) return;

    try {
      const res = await fetch(`/api/cases?id=${caseId}`, {
        method: "DELETE",
      });

      const json = await res.json();
      if (!res.ok || !json?.ok) {
        throw new Error(json?.error || "Failed to delete case");
      }

      // Remove from local state
      setCases(cases.filter((c) => c.id !== caseId));
      setDeletingId(null);
    } catch (e) {
      alert(e instanceof Error ? e.message : "Failed to delete case");
    }
  };

  const showSignInOverlay = !isLoading && !isAuthenticated;

  return (
    <div
      className={`bg-surface-000 rounded-2xl shadow-sm border border-border-200 overflow-hidden ${showSignInOverlay ? "relative" : ""}`}
    >
      {/* Blur overlay only after we know the user is not signed in */}
      {showSignInOverlay && (
        <div className="absolute inset-0 bg-surface-000/65 backdrop-blur-sm z-10 flex items-center justify-center">
          <div className="text-center px-4">
            <h3 className="text-lg font-semibold text-ink-900 mb-2">{t("signInViewCases")}</h3>
            <p className="text-sm text-ink-600 mb-4">{t("signInViewCasesDesc")}</p>
            <button
              type="button"
              onClick={() => router.push(`/${country}/${locale}/auth/signin`)}
              className="cursor-pointer rounded-lg bg-primary-800 px-6 py-2.5 font-semibold text-white transition-colors hover:bg-primary-700"
            >
              {tNav("signIn")}
            </button>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="p-6 border-b border-border-200">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 mb-4">
          <div>
            <h2 className="font-display text-2xl font-medium text-ink-900 mb-1 tracking-tight">
              {t("title")}
            </h2>
            <p className="text-sm text-ink-600">
              {t("description")}
            </p>
          </div>
        </div>

        {/* Search and Filters */}
        <div className="flex flex-col md:flex-row gap-3">
          <div className="flex-1">
            <input
              type="text"
              placeholder={t("searchPlaceholder")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full px-4 py-2 border border-border-200 rounded-lg focus:ring-2 focus:ring-primary-600 focus:border-primary-600 text-ink-900 bg-surface-000"
            />
          </div>

          {/* Status Filter */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-4 py-2 border border-border-200 rounded-lg focus:ring-2 focus:ring-primary-600 focus:border-primary-600 text-ink-900 bg-surface-000"
          >
            <option>{t("allStatuses")}</option>
            <option>{t("active")}</option>
            <option>{t("underReview")}</option>
            <option>{t("completed")}</option>
          </select>

          {/* Type Filter */}
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="px-4 py-2 border border-border-200 rounded-lg focus:ring-2 focus:ring-primary-600 focus:border-primary-600 text-ink-900 bg-surface-000"
          >
            <option>{t("allTypes")}</option>
            <option>{t("criminal")}</option>
            <option>{t("civil")}</option>
          </select>
        </div>
      </div>

      {/* Loading State */}
      {isLoading && (
        <div className="p-8 text-center">
          <div className="flex justify-center">
            <LogoLoader size="sm" />
          </div>
          <p className="text-ink-600 mt-4">{t("loading")}</p>
        </div>
      )}

      {/* Error State */}
      {error && !isLoading && (
        <div className="p-8 text-center">
          <p className="text-red-600">Error: {error}</p>
        </div>
      )}

      {/* Empty State */}
      {!isLoading && !error && filteredCases.length === 0 && isAuthenticated && (
        <div className="p-8 text-center">
          <p className="text-ink-600">{t("noCases")}</p>
        </div>
      )}

      {/* Table */}
      {!isLoading && !error && filteredCases.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-surface-100 border-b border-border-200">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wider">
                  {t("caseId")}
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wider">
                  {t("caseTitle")}
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wider">
                  {t("type")}
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wider">
                  {t("status")}
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wider">
                  {t("yourRole")}
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wider">
                  {t("lastUpdated")}
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wider">
                  {t("actions")}
                </th>
              </tr>
            </thead>
            <tbody className="bg-surface-000 divide-y divide-border-200">
              {filteredCases.map((case_) => (
                <tr
                  key={case_.id}
                  className="hover:bg-surface-100 transition-colors cursor-pointer"
                  onClick={() => router.push(`/${country}/${locale}/case-analysis/${case_.id}/results`)}
                >
                  <td className="px-6 py-4 whitespace-nowrap text-sm font-semibold text-ink-900">
                    {case_.id.substring(0, 8)}
                  </td>
                  <td className="px-6 py-4 text-sm text-ink-900">
                    {case_.title}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-ink-600">
                    {case_.type}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap">
                    {isCaseJobRunning(case_.analysisJob) ? (
                      <CaseJobBadge kind="analysis" job={case_.analysisJob} />
                    ) : isCaseJobRunning(case_.gamePlanJob) ? (
                      <CaseJobBadge kind="game_plan" job={case_.gamePlanJob} />
                    ) : (
                    <span
                      className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold ${case_.status === "Active"
                        ? "bg-green-100 text-green-800"
                        : case_.status === "Completed"
                          ? "bg-blue-100 text-blue-800"
                          : "bg-yellow-100 text-yellow-800"
                        }`}
                    >
                      {case_.status}
                    </span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-sm text-ink-600">
                    {case_.yourRole}
                  </td>
                  <td className="px-6 py-4 text-sm text-ink-600">
                    {case_.lastUpdated}
                  </td>
                  <td className="px-6 py-4 text-sm text-ink-600">
                    <button
                      type="button"
                      onClick={(e) => handleDelete(case_.id, e)}
                      className="text-red-600 hover:text-red-900 cursor-pointer"
                    >
                      {t("delete")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

"use client";

import { useEffect, useState, useRef } from "react";
import { useTranslations, useLocale } from "next-intl";
import CreditLimitDialog from "./CreditLimitDialog";
import LogoLoader from "./LogoLoader";
import {
    ANALYSIS_IDLE_ABORT_MS,
    ANALYSIS_IDLE_NOTE_MS,
    ANALYSIS_PIPELINE_STEP_ORDER,
    monotonicAnalysisProgress,
} from "@/lib/analysisStream";
import {
    ANALYSIS_STEP_GROUPING,
    analysisBaseStep,
    caseJobPercent,
    isCaseJobRunning,
    parseCaseJob,
    type CaseJob,
} from "@/lib/caseJobs";

/** How often the modal polls the case row while a job runs in the background. */
const JOB_POLL_MS = 4_000;
/** Without a job record (column not migrated yet), give up after this many polls. */
const MISSING_JOB_MAX_POLLS = 5;

// Hook for typing animation
function useTypingAnimation(text: string, speed: number = 30) {
    const [displayedText, setDisplayedText] = useState("");
    const [isComplete, setIsComplete] = useState(false);
    const timeoutRef = useRef<NodeJS.Timeout | null>(null);
    const textRef = useRef<string>("");
    const hasAnimatedRef = useRef<boolean>(false);

    useEffect(() => {
        // Ensure text is a string and handle undefined/null
        const safeText = String(text || "").trim();

        if (!safeText) {
            setDisplayedText("");
            setIsComplete(false);
            textRef.current = "";
            hasAnimatedRef.current = false;
            return;
        }

        // If this text has already been animated, show it immediately
        if (textRef.current === safeText && hasAnimatedRef.current) {
            setDisplayedText(safeText);
            setIsComplete(true);
            return;
        }

        // Reset for new text
        if (textRef.current !== safeText) {
            textRef.current = safeText;
            hasAnimatedRef.current = false;
            setDisplayedText("");
            setIsComplete(false);
        }

        const words = safeText.split(" ").filter(word => word && word.length > 0);

        // If no words, show empty text immediately
        if (words.length === 0) {
            setDisplayedText(safeText);
            setIsComplete(true);
            hasAnimatedRef.current = true;
            return;
        }

        let currentIndex = 0;

        // Show first word immediately
        setDisplayedText(words[0] || "");
        currentIndex = 1;

        const typeNextWord = () => {
            if (currentIndex < words.length && textRef.current === safeText) {
                const nextWord = words[currentIndex];
                if (nextWord) {
                    setDisplayedText((prev) => prev ? `${prev} ${nextWord}` : nextWord);
                }
                currentIndex++;
                timeoutRef.current = setTimeout(typeNextWord, speed);
            } else if (textRef.current === safeText) {
                setIsComplete(true);
                hasAnimatedRef.current = true;
            }
        };

        // Continue typing after a delay
        if (words.length > 1) {
            timeoutRef.current = setTimeout(typeNextWord, speed);
        } else {
            setIsComplete(true);
            hasAnimatedRef.current = true;
        }

        return () => {
            if (timeoutRef.current) {
                clearTimeout(timeoutRef.current);
            }
        };
    }, [text, speed]);

    return { displayedText: displayedText || "", isComplete };
}

// Typing animation component
function TypingText({ text, prefix = "", onComplete }: { text: string; prefix?: string; onComplete?: () => void }) {
    const { displayedText, isComplete } = useTypingAnimation(text || "", 30);
    const hasCalledComplete = useRef(false);
    const onCompleteRef = useRef(onComplete);

    // Keep ref up to date
    useEffect(() => {
        onCompleteRef.current = onComplete;
    }, [onComplete]);

    useEffect(() => {
        if (isComplete && !hasCalledComplete.current && onCompleteRef.current) {
            hasCalledComplete.current = true;
            onCompleteRef.current();
        }
    }, [isComplete]);

    // Ensure we never render undefined
    const safeDisplayedText = displayedText || "";

    return (
        <p className="text-sm text-ink-600">
            {prefix}{safeDisplayedText}
            {!isComplete && safeDisplayedText && (
                <span className="inline-block w-1 h-4 bg-ink-600 ml-1 animate-pulse">|</span>
            )}
        </p>
    );
}

// Sequential typing component for multiple messages
function SequentialTypingMessages({
    messages,
    pendingMessages,
    currentIndex,
    onMessageComplete
}: {
    messages: string[];
    pendingMessages: string[];
    currentIndex: number;
    onMessageComplete: () => void;
}) {
    // Combine displayed and pending messages
    const allMessages = [...messages, ...pendingMessages];

    return (
        <div className="space-y-1.5">
            {allMessages.map((message, idx) => {
                // Skip empty messages
                if (!message || !message.trim()) {
                    return null;
                }

                // Show completed messages (already displayed)
                if (idx < currentIndex) {
                    return (
                        <p key={idx} className="text-sm text-ink-600">
                            • {message}
                        </p>
                    );
                }

                // Show typing animation only for the current message
                if (idx === currentIndex) {
                    return (
                        <TypingText
                            key={idx}
                            text={message}
                            prefix="• "
                            onComplete={onMessageComplete}
                        />
                    );
                }

                // Don't show pending messages yet
                return null;
            })}
        </div>
    );
}

interface StreamEvent {
    type: "status" | "reasoning" | "complete" | "error" | "ping" | "warning";
    message: string;
    step?: string;
    details?: string;
    data?: any;
    result?: any;
}

interface GroupedStep {
    baseStep: string;
    status: "in_progress" | "completed";
    messages: string[];
    pendingMessages: string[];
    currentMessageIndex: number;
    data?: any;
    icon: string;
    label: string;
}

interface StreamingAnalysisDisplayProps {
    isOpen: boolean;
    caseId: string;
    onComplete: (result: any) => void;
    onClose: () => void;
}

// Map of step variants to their base step for grouping (shared with the job recorder)
const stepGrouping: Record<string, string> = ANALYSIS_STEP_GROUPING;

const stepIcons: Record<string, string> = {
    status: "⚙️",
    entity_relationships: "🕸️",
    charges_analysis: "📋",
    precedent_retrieval: "🤖",
    outcome_prediction: "📊",
    factors_analysis: "⚖️",
    legal_assessment: "⚖️",
    strategic_recommendations: "💡",
    executive_summary: "📋",
    finalization: "✨",
};

const stepLabels: Record<string, string> = {
    status: "Initializing",
    entity_relationships: "Entities & relationships",
    charges_analysis: "Analyzing Charges",
    precedent_retrieval: "Finding Precedent Cases",
    outcome_prediction: "Predicting Outcomes",
    factors_analysis: "Analyzing Key Factors",
    legal_assessment: "Legal Assessment",
    strategic_recommendations: "Strategic Recommendations",
    executive_summary: "Executive Summary",
    finalization: "Finalizing Results",
};

/**
 * Canonical pipeline order (matches backend): charges analysis, then the entity
 * graph, then precedent lookup, outcome, key factors, legal assessment, strategy,
 * and executive summary.
 */
function pipelineStepRank(baseStep: string): number {
    const i = (ANALYSIS_PIPELINE_STEP_ORDER as readonly string[]).indexOf(
        baseStep
    );
    return i === -1 ? 999 : i;
}

export default function StreamingAnalysisDisplay({
    isOpen,
    caseId,
    onComplete,
    onClose,
}: StreamingAnalysisDisplayProps) {
    const t = useTranslations("caseAnalysis.streamingAnalysis");
    const tCredit = useTranslations("caseAnalysis.creditLimit");
    const locale = useLocale();
    const [groupedSteps, setGroupedSteps] = useState<Map<string, GroupedStep>>(new Map());
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [creditLimitReached, setCreditLimitReached] = useState<string | null>(null);
    const [progress, setProgress] = useState(0);
    const [isComplete, setIsComplete] = useState(false);
    const [stillWorking, setStillWorking] = useState(false);
    const [canRetry, setCanRetry] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [autoClickCountdown, setAutoClickCountdown] = useState<number | null>(null);
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const hasStartedRef = useRef(false);
    const streamAbortRef = useRef<AbortController | null>(null);
    const runIdRef = useRef(0);
    const lastResultRef = useRef<any>(null);
    const onCompleteRef = useRef(onComplete);
    const inactivityTimerRef = useRef<NodeJS.Timeout | null>(null);
    const countdownIntervalRef = useRef<NodeJS.Timeout | null>(null);
    const lastActivityRef = useRef<number>(Date.now());
    const viewResultsButtonRef = useRef<HTMLButtonElement>(null);
    const isProgrammaticScrollRef = useRef<boolean>(false);

    // Keep onCompleteRef up to date
    useEffect(() => {
        onCompleteRef.current = onComplete;
    }, [onComplete]);

    // Track user activity and handle auto-click after inactivity
    useEffect(() => {
        // Check if executive summary is completed
        const executiveSummaryStep = groupedSteps.get("executive_summary");
        const isExecutiveSummaryComplete = executiveSummaryStep?.status === "completed";

        // Only start timer if analysis is complete AND executive summary is completed
        const shouldStartTimer = isComplete && isExecutiveSummaryComplete;

        if (!shouldStartTimer) {
            // Clear any existing timers when not ready
            if (inactivityTimerRef.current) {
                clearTimeout(inactivityTimerRef.current);
                inactivityTimerRef.current = null;
            }
            if (countdownIntervalRef.current) {
                clearInterval(countdownIntervalRef.current);
                countdownIntervalRef.current = null;
            }
            setAutoClickCountdown(null);
            return;
        }

        // Reset activity tracking when both completion and executive summary are done
        lastActivityRef.current = Date.now();
        setAutoClickCountdown(7);

        // Activity handler - cancels the timer completely when activity is detected
        // But ignore programmatic scrolls
        const handleActivity = (event?: Event) => {
            // Ignore scroll events that are programmatic
            if (event?.type === 'scroll' && isProgrammaticScrollRef.current) {
                return;
            }

            lastActivityRef.current = Date.now();
            // Cancel timer completely when activity detected
            if (inactivityTimerRef.current) {
                clearTimeout(inactivityTimerRef.current);
                inactivityTimerRef.current = null;
            }
            if (countdownIntervalRef.current) {
                clearInterval(countdownIntervalRef.current);
                countdownIntervalRef.current = null;
            }
            setAutoClickCountdown(null);
        };

        const startInactivityTimer = () => {
            // Clear existing timer
            if (inactivityTimerRef.current) {
                clearTimeout(inactivityTimerRef.current);
            }
            if (countdownIntervalRef.current) {
                clearInterval(countdownIntervalRef.current);
            }

            // Start countdown
            let countdown = 7;
            setAutoClickCountdown(7);
            countdownIntervalRef.current = setInterval(() => {
                countdown--;
                setAutoClickCountdown(countdown);
                if (countdown <= 0) {
                    clearInterval(countdownIntervalRef.current!);
                    countdownIntervalRef.current = null;
                }
            }, 1000);

            // Set inactivity timer
            inactivityTimerRef.current = setTimeout(() => {
                // Check if 7 seconds have passed since last activity
                const timeSinceActivity = Date.now() - lastActivityRef.current;
                if (timeSinceActivity >= 7000) {
                    // Auto-click the View Results button
                    if (viewResultsButtonRef.current) {
                        viewResultsButtonRef.current.click();
                    }
                }
            }, 7000);
        };

        // Add event listeners for user activity on window
        const events = ['mousedown', 'mousemove', 'keypress', 'scroll', 'touchstart', 'click'];
        events.forEach(event => {
            window.addEventListener(event, handleActivity, { passive: true });
        });

        // Also listen to scroll events on the scroll container
        const scrollContainer = scrollContainerRef.current;
        if (scrollContainer) {
            scrollContainer.addEventListener('scroll', handleActivity, { passive: true });
        }

        // Start the inactivity timer
        startInactivityTimer();

        // Cleanup
        return () => {
            events.forEach(event => {
                window.removeEventListener(event, handleActivity);
            });
            if (scrollContainer) {
                scrollContainer.removeEventListener('scroll', handleActivity);
            }
            if (inactivityTimerRef.current) {
                clearTimeout(inactivityTimerRef.current);
            }
            if (countdownIntervalRef.current) {
                clearInterval(countdownIntervalRef.current);
            }
        };
    }, [isComplete, groupedSteps]);

    useEffect(() => {
        if (!isOpen || !caseId) {
            runIdRef.current += 1;
            streamAbortRef.current?.abort();
            streamAbortRef.current = null;
            hasStartedRef.current = false;
            setGroupedSteps(new Map());
            setIsLoading(false);
            setError(null);
            setCreditLimitReached(null);
            setProgress(0);
            setIsComplete(false);
            setStillWorking(false);
            setCanRetry(false);
            return;
        }

        if (hasStartedRef.current) return;
        hasStartedRef.current = true;
        const runId = runIdRef.current;
        const stillCurrent = () => runIdRef.current === runId;

        const startStreaming = async () => {
            setIsLoading(true);
            setGroupedSteps(new Map());
            setError(null);
            setCreditLimitReached(null);
            setProgress(0);
            setStillWorking(false);
            setCanRetry(false);

            const abortController = new AbortController();
            streamAbortRef.current = abortController;
            let idleNoteTimer: ReturnType<typeof setTimeout> | null = null;
            let idleAbortTimer: ReturnType<typeof setTimeout> | null = null;
            let sawTerminalEvent = false;
            const stopReason: { current: "idle" | "ended" | null } = { current: null };

            const clearIdleTimers = () => {
                if (idleNoteTimer) clearTimeout(idleNoteTimer);
                if (idleAbortTimer) clearTimeout(idleAbortTimer);
                idleNoteTimer = null;
                idleAbortTimer = null;
            };

            const armIdleWatchdog = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
                clearIdleTimers();
                idleNoteTimer = setTimeout(() => {
                    if (!sawTerminalEvent) setStillWorking(true);
                }, ANALYSIS_IDLE_NOTE_MS);
                idleAbortTimer = setTimeout(() => {
                    if (sawTerminalEvent) return;
                    stopReason.current = "idle";
                    setStillWorking(false);
                    reader.cancel().catch(() => undefined);
                    abortController.abort();
                }, ANALYSIS_IDLE_ABORT_MS);
            };

            const failJob = (message: string) => {
                setCanRetry(true);
                setStillWorking(false);
                setError(message);
                setIsLoading(false);
            };

            /**
             * Follow a job that keeps running on the server (409 already_running,
             * a broken stream, or a job started elsewhere) by polling the case row.
             */
            const followJob = async (initialJob: CaseJob | null) => {
                setIsLoading(true);
                setError(null);
                setCanRetry(false);
                setStillWorking(false);
                let lastStepKey: string | null = null;
                let missingJobPolls = 0;

                const applyJob = (job: CaseJob) => {
                    const percent = Math.min(99, caseJobPercent(job));
                    setProgress((current) => Math.max(current, percent));
                    if (!job.step && !job.message) return;
                    const baseStep = analysisBaseStep(job.step);
                    const message = job.message?.trim() ?? "";
                    const key = `${baseStep}|${message}`;
                    if (key === lastStepKey) return;
                    lastStepKey = key;
                    const rank = pipelineStepRank(baseStep);
                    const stepDone = Boolean(job.step && job.step.includes("_complete"));
                    setGroupedSteps((prev) => {
                        const updated = new Map(prev);
                        for (const [k, s] of updated) {
                            if (pipelineStepRank(s.baseStep) < rank && s.status !== "completed") {
                                updated.set(k, { ...s, status: "completed" });
                            }
                        }
                        const existing = updated.get(baseStep);
                        if (!existing) {
                            updated.set(baseStep, {
                                baseStep,
                                status: stepDone ? "completed" : "in_progress",
                                messages: [],
                                pendingMessages: message ? [message] : [],
                                currentMessageIndex: 0,
                                icon: stepIcons[baseStep] || "📌",
                                label: stepLabels[baseStep] || baseStep,
                            });
                        } else {
                            const all = [...existing.messages, ...existing.pendingMessages];
                            const addMessage = message && all[all.length - 1] !== message;
                            updated.set(baseStep, {
                                ...existing,
                                status: stepDone ? "completed" : existing.status,
                                pendingMessages: addMessage
                                    ? [...existing.pendingMessages, message]
                                    : existing.pendingMessages,
                            });
                        }
                        return updated;
                    });
                };

                const finishWithResult = (result: any) => {
                    setGroupedSteps((prev) => {
                        const updated = new Map(prev);
                        for (const [k, s] of updated) {
                            if (s.status !== "completed") updated.set(k, { ...s, status: "completed" });
                        }
                        return updated;
                    });
                    lastResultRef.current = result;
                    setError(null);
                    setCanRetry(false);
                    setStillWorking(false);
                    setProgress(100);
                    setIsComplete(true);
                    setIsLoading(false);
                    onCompleteRef.current?.(result);
                };

                if (initialJob) applyJob(initialJob);

                while (stillCurrent()) {
                    await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
                    if (!stillCurrent()) return;

                    let row: { result?: unknown; analysis_job?: unknown } | null = null;
                    try {
                        const res = await fetch(`/api/cases/${caseId}`, { cache: "no-store" });
                        const json = await res.json();
                        if (json?.ok && json.data) row = json.data;
                    } catch {
                        row = null;
                    }
                    if (!stillCurrent()) return;
                    if (!row) continue;

                    const job = parseCaseJob(row.analysis_job);
                    if (!job) {
                        // No job record (column not migrated yet): fall back to the result column.
                        missingJobPolls += 1;
                        if (row.result) {
                            finishWithResult(row.result);
                            return;
                        }
                        if (missingJobPolls >= MISSING_JOB_MAX_POLLS) {
                            failJob(t("endedError"));
                            return;
                        }
                        continue;
                    }
                    if (job.status === "completed") {
                        if (row.result) finishWithResult(row.result);
                        else failJob(t("endedError"));
                        return;
                    }
                    if (job.status === "failed") {
                        failJob(job.error || t("endedError"));
                        return;
                    }
                    if (!isCaseJobRunning(job)) {
                        // A "running" record this old is dead.
                        failJob(t("idleError"));
                        return;
                    }
                    applyJob(job);
                }
            };

            // A job may already be running for this case (another tab, the mobile
            // app, or a page reload): attach to it instead of starting a new run.
            try {
                const existing = await fetch(`/api/cases/${caseId}`, {
                    cache: "no-store",
                    signal: abortController.signal,
                });
                if (existing.ok) {
                    const json = await existing.json();
                    const job = parseCaseJob(json?.data?.analysis_job);
                    if (stillCurrent() && job && isCaseJobRunning(job)) {
                        await followJob(job);
                        return;
                    }
                }
            } catch {
                /* fall through and start a new run */
            }
            if (!stillCurrent() || abortController.signal.aborted) return;
            let streamOpened = false;

            try {
                const response = await fetch("/api/cases/analyze-streaming", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ caseId, language_code: locale }),
                    signal: abortController.signal,
                });

                if (!response.ok) {
                    if (response.status === 409) {
                        // Already running on the server: follow it instead of failing.
                        let job: CaseJob | null = null;
                        try {
                            const errJson = await response.json();
                            job = parseCaseJob(errJson?.job);
                        } catch {
                            /* ignore */
                        }
                        await followJob(job);
                        return;
                    }
                    if (response.status === 402) {
                        let message = "You have reached your daily analysis limit. Your credits reset at midnight UTC.";
                        try {
                            const errJson = await response.json();
                            if (errJson?.error) message = errJson.error;
                        } catch {
                            /* ignore */
                        }
                        setCreditLimitReached(message);
                        setIsLoading(false);
                        return;
                    }
                    let message = `HTTP error! status: ${response.status}`;
                    try {
                        const errJson = await response.json();
                        if (errJson?.error) message = errJson.error;
                    } catch {
                        /* ignore */
                    }
                    throw new Error(message);
                }

                const reader = response.body?.getReader();
                if (!reader) {
                    throw new Error("No response body");
                }
                streamOpened = true;

                const decoder = new TextDecoder();
                let buffer = "";
                /** Steps that drive the progress bar (excludes `finalization` retry UI). */
                const stepsList = ANALYSIS_PIPELINE_STEP_ORDER.filter(
                    (s) => s !== "finalization"
                );
                const totalSteps = stepsList.length;
                let lastResult: any = null;
                let completionHandled = false;
                armIdleWatchdog(reader);

                try {
                    while (stillCurrent()) {
                        let done = false;
                        let value: Uint8Array | undefined;
                        try {
                            const next = await reader.read();
                            done = next.done;
                            value = next.value;
                        } catch (readError) {
                            if (stopReason.current === "idle" || abortController.signal.aborted) break;
                            throw readError;
                        }
                        if (done) {
                            console.log("Stream ended, lastResult:", lastResult ? "exists" : "null");
                            if (!completionHandled && !sawTerminalEvent) {
                                stopReason.current = stopReason.current ?? "ended";
                            }
                            break;
                        }
                        if (!value) continue;

                        buffer += decoder.decode(value, { stream: true });
                        const lines = buffer.split("\n");
                        buffer = lines[lines.length - 1];

                        for (let i = 0; i < lines.length - 1; i++) {
                            const line = lines[i];
                            if (line.startsWith("data: ")) {
                                const dataStr = line.slice(6);
                                try {
                                    const event: StreamEvent = JSON.parse(dataStr);
                                    armIdleWatchdog(reader);
                                    setStillWorking(false);

                                    if (event.type === "ping") {
                                        continue;
                                    }

                                    // Group events by base step
                                    if (event.type === "reasoning" || event.type === "status") {
                                        // Prefer explicit step; avoid using raw "reasoning" as the bucket key (unknown → sorts last)
                                        const step = (event.step ??
                                            (event.type === "status" ? "status" : "")) as string;
                                        const baseStep =
                                            stepGrouping[step] ||
                                            (step ? step : "status");
                                        const isComplete = typeof step === "string" && step.includes("_complete");

                                        const displayMessage =
                                            event.message?.trim() ||
                                            (event.step === "entity_relationships"
                                                ? t("steps.entity_relationships_progress")
                                                : event.message);

                                        setGroupedSteps((prev) => {
                                            const updated = new Map(prev);
                                            const existing = updated.get(baseStep);

                                            if (!existing) {
                                                updated.set(baseStep, {
                                                    baseStep,
                                                    status: isComplete ? "completed" : "in_progress",
                                                    messages: [],
                                                    pendingMessages: [displayMessage],
                                                    currentMessageIndex: 0,
                                                    data: event.data,
                                                    icon: stepIcons[baseStep] || "📌",
                                                    label: stepLabels[baseStep] || step,
                                                });
                                            } else {
                                                // Add message to pending if it's different from existing ones (avoid duplicates)
                                                const allMessages = [...existing.messages, ...existing.pendingMessages];
                                                const lastMessage = allMessages[allMessages.length - 1];
                                                if (lastMessage !== displayMessage && displayMessage.trim()) {
                                                    existing.pendingMessages.push(displayMessage);
                                                }
                                                // Update data if available
                                                if (event.data) {
                                                    existing.data = { ...existing.data, ...event.data };
                                                }
                                                // Mark as completed if this is a completion step
                                                if (isComplete) {
                                                    existing.status = "completed";
                                                }
                                            }
                                            return updated;
                                        });

                                        // Update progress - cap at 99% until completion
                                        if (!isComplete) {
                                            const stepIndex = (
                                                stepsList as readonly string[]
                                            ).indexOf(baseStep);
                                            if (stepIndex !== -1) {
                                                setProgress((current) =>
                                                    monotonicAnalysisProgress(current, stepIndex, totalSteps),
                                                );
                                            }
                                        }
                                    }

                                    // Handle completion
                                    if (event.type === "complete" && event.result) {
                                        console.log("Received complete event with result");
                                        lastResult = event.result;
                                        lastResultRef.current = event.result;
                                        completionHandled = true;
                                        sawTerminalEvent = true;
                                        clearIdleTimers();
                                        // Set progress to 100 only on completion
                                        setProgress(100);
                                        setIsComplete(true);
                                        setIsLoading(false);
                                        // Don't call onComplete immediately - let user click "View Results"
                                    }

                                    // Handle errors - set state and break; don't throw (inner catch would swallow)
                                    if (event.type === "error") {
                                        sawTerminalEvent = true;
                                        clearIdleTimers();
                                        setCanRetry(true);
                                        setError(event.message || "An error occurred");
                                        setIsLoading(false);
                                        return;
                                    }
                                } catch {
                                    console.error("Failed to parse analysis event");
                                }
                            }
                        }
                    }

                    if (!stillCurrent() || (abortController.signal.aborted && stopReason.current !== "idle")) {
                        return;
                    }

                    // The stream ended (or went idle) without complete/error. The job keeps
                    // running on the server, so follow its progress on the case row.
                    if (!completionHandled) {
                        if (lastResult) {
                            console.log("Stream ended, forcing completion with lastResult");
                            setProgress(100);
                            setIsComplete(true);
                            setIsLoading(false);
                            onCompleteRef.current?.(lastResult);
                        } else {
                            clearIdleTimers();
                            sawTerminalEvent = true;
                            await followJob(null);
                        }
                    }
                } finally {
                    clearIdleTimers();
                    try {
                        reader.releaseLock();
                    } catch {
                        // cancel() already released the reader.
                    }
                }
            } catch (err) {
                if (!stillCurrent() || (abortController.signal.aborted && stopReason.current !== "idle")) {
                    return;
                }
                if (streamOpened && !sawTerminalEvent) {
                    // The connection broke mid-stream; the server keeps working.
                    clearIdleTimers();
                    sawTerminalEvent = true;
                    await followJob(null);
                    return;
                }
                if (stopReason.current === "idle") {
                    setCanRetry(true);
                    setStillWorking(false);
                    setError(t("idleError"));
                    setIsLoading(false);
                    return;
                }
                const errorMessage =
                    err instanceof Error ? err.message : "Unknown error occurred";
                setError(errorMessage);
                setIsLoading(false);
            }
        };

        startStreaming();
    }, [isOpen, caseId, locale, attempt, t]);

    // Auto-scroll to latest event
    useEffect(() => {
        if (scrollContainerRef.current) {
            // Mark scroll as programmatic before scrolling
            isProgrammaticScrollRef.current = true;
            scrollContainerRef.current.scrollTop =
                scrollContainerRef.current.scrollHeight;
            // Reset flag after a short delay to allow scroll event to fire
            setTimeout(() => {
                isProgrammaticScrollRef.current = false;
            }, 100);
        }
    }, [groupedSteps]);

    const retryAnalysis = () => {
        runIdRef.current += 1;
        streamAbortRef.current?.abort();
        hasStartedRef.current = false;
        setError(null);
        setCanRetry(false);
        setStillWorking(false);
        setIsComplete(false);
        setProgress(0);
        setGroupedSteps(new Map());
        setAttempt((current) => current + 1);
    };

    if (!isOpen) return null;

    if (creditLimitReached) {
        return (
            <CreditLimitDialog
                title={tCredit("analysisLimitTitle")}
                subtitle={tCredit("subtitle")}
                message={tCredit("analysisLimitMessage")}
                onClose={onClose}
                primaryButtonLabel={tCredit("close")}
            />
        );
    }

    // Timeline order follows the canonical pipeline (not arrival order), so entities
    // always appear before precedent/outcome/key factors even if SSE events reorder briefly.
    const stepsArray = Array.from(groupedSteps.values()).sort(
        (a, b) => pipelineStepRank(a.baseStep) - pipelineStepRank(b.baseStep)
    );

    return (
        <div className="fixed inset-0 z-[9999] overflow-y-auto">
            <div className="flex items-center justify-center min-h-screen px-3 sm:px-4 pt-4 pb-20">
                {/* Background overlay - dismissible only when complete or on error (use button for a11y) */}
                {isComplete || error ? (
                    <button
                        type="button"
                        className="fixed inset-0 z-0 cursor-pointer border-0 bg-black bg-opacity-50 p-0 transition-opacity"
                        onClick={onClose}
                        aria-label={t("closeBackdrop")}
                    />
                ) : (
                    <div
                        className="pointer-events-none fixed inset-0 z-0 bg-black bg-opacity-50"
                        aria-hidden
                    />
                )}

                {/* Modal panel */}
                <div className="relative z-10 inline-block w-full max-w-2xl my-8 overflow-hidden text-left transition-all transform bg-surface-000 shadow-2xl rounded-2xl sm:rounded-3xl border border-border-200">
                    {/* Header */}
                    <div className="bg-gradient-to-r from-primary-600 to-primary-700 px-4 sm:px-8 py-4 sm:py-6 sticky top-0 z-10">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0">
                                <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-primary-500/20 flex items-center justify-center flex-shrink-0">
                                    {isComplete ? (
                                        <svg
                                            className="w-6 h-6 text-primary-100"
                                            fill="none"
                                            viewBox="0 0 24 24"
                                            stroke="currentColor"
                                            aria-hidden
                                        >
                                            <title>{t("completeTitle")}</title>
                                            <path
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                                strokeWidth={2}
                                                d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
                                            />
                                        </svg>
                                    ) : (
                                        <LogoLoader
                                            size="sm"
                                            variant="onPrimary"
                                            aria-label={t("analyzingTitle")}
                                        />
                                    )}
                                </div>
                                <div className="min-w-0">
                                    <h2 className="text-lg sm:text-2xl font-bold text-white truncate">
                                        {isComplete ? t("completeTitle") : t("analyzingTitle")}
                                    </h2>
                                    <p className="text-primary-100 text-xs sm:text-sm truncate">
                                        {isComplete
                                            ? autoClickCountdown !== null && autoClickCountdown > 0
                                                ? t("autoOpening", { count: autoClickCountdown })
                                                : t("clickToView")
                                            : stillWorking
                                                ? t("stillWorking")
                                                : t("analyzingSubtitle")}
                                    </p>
                                </div>
                            </div>
                        </div>

                        {/* Progress Bar */}
                        <div className="mt-4 w-full h-2 bg-primary-500/30 rounded-full overflow-hidden">
                            <div
                                className="h-full bg-gradient-to-r from-primary-300 to-primary-100 rounded-full transition-all duration-500"
                                style={{ width: `${progress}%` }}
                            ></div>
                        </div>
                        <div className="mt-2 text-xs text-primary-100 text-right">
                            {progress}% {t("complete")}
                        </div>
                        {!isComplete && !error && (
                            <p className="mt-2 text-xs text-primary-100">
                                {t("backgroundNote")}
                            </p>
                        )}
                    </div>

                    {/* Content */}
                    <div
                        ref={scrollContainerRef}
                        className="px-4 sm:px-8 py-4 sm:py-6 max-h-[60vh] overflow-y-auto space-y-3"
                    >
                        {error && (
                            <div className="bg-critical-50 border border-critical-200 rounded-lg p-4">
                                <div className="flex items-start gap-3">
                                    <span className="text-2xl">❌</span>
                                    <div className="flex-1">
                                        <h3 className="font-semibold text-critical-900">
                                            {t("errorTitle")}
                                        </h3>
                                        <p className="text-sm text-critical-700 mt-1">{error}</p>
                                        <div className="mt-3 flex gap-2">
                                            {canRetry && (
                                                <button
                                                    type="button"
                                                    onClick={retryAnalysis}
                                                    className="py-2 px-4 rounded-lg bg-critical-600 hover:bg-critical-700 text-white font-medium text-sm transition-colors"
                                                >
                                                    {t("retry")}
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={onClose}
                                                className="py-2 px-4 rounded-lg border border-critical-300 text-critical-800 font-medium text-sm transition-colors"
                                            >
                                                {t("closeBackdrop")}
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}

                        {stepsArray.length === 0 && !error && isLoading && (
                            <div className="text-center py-12">
                                <div className="inline-flex justify-center">
                                    <LogoLoader size="lg" aria-label={t("initializing")} />
                                </div>
                                <p className="text-ink-600 mt-4">{t("initializing")}</p>
                            </div>
                        )}

                        {stepsArray.map((step) => (
                            <div
                                key={step.baseStep}
                                className={`p-4 rounded-lg border transition-all ${step.status === "completed"
                                    ? "bg-success-50 border-success-200"
                                    : "bg-surface-100 border-border-200"
                                    }`}
                            >
                                <div className="flex items-start gap-3">
                                    <span className="text-2xl flex-shrink-0">
                                        {step.icon}
                                    </span>
                                    <div className="flex-1 min-w-0">
                                        <div className="flex items-center gap-2 mb-2">
                                            <h4 className="font-semibold text-ink-900">
                                                {t(`steps.${step.baseStep}`, { defaultValue: step.label })}
                                            </h4>
                                            {step.status === "completed" && (
                                                <span className="text-2xl flex-shrink-0">
                                                    ✅
                                                </span>
                                            )}
                                        </div>

                                        {/* Display all messages for this step */}
                                        <SequentialTypingMessages
                                            messages={step.messages}
                                            pendingMessages={step.pendingMessages}
                                            currentIndex={step.currentMessageIndex}
                                            onMessageComplete={() => {
                                                setGroupedSteps((prev) => {
                                                    const updated = new Map(prev);
                                                    const existing = updated.get(step.baseStep);
                                                    if (existing && existing.pendingMessages.length > 0) {
                                                        // Move first pending message to displayed messages
                                                        const [nextMessage, ...remainingPending] = existing.pendingMessages;
                                                        existing.messages.push(nextMessage);
                                                        existing.pendingMessages = remainingPending;
                                                        existing.currentMessageIndex = existing.messages.length;
                                                    }
                                                    return updated;
                                                });
                                            }}
                                        />

                                        {/* Display data if available */}
                                        {step.data && (
                                            <div className="mt-3 text-xs bg-surface-000 p-3 rounded border border-border-100 space-y-1.5">
                                                {step.data.win_probability !== undefined && (
                                                    <div className="text-ink-700">
                                                        <span className="font-semibold">{t("winProbability")}:</span>{" "}
                                                        {Math.round(step.data.win_probability * 100)}%
                                                    </div>
                                                )}
                                                {step.data.confidence !== undefined && (
                                                    <div className="text-ink-700">
                                                        <span className="font-semibold">{t("confidence")}:</span>{" "}
                                                        {Math.round(step.data.confidence * 100)}%
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>

                    {/* Footer with View Results button */}
                    {isComplete && (
                        <div className="bg-surface-100 border-t border-border-200 px-4 sm:px-8 py-4 sm:py-6">
                            <div className="flex items-center justify-between gap-4">
                                {autoClickCountdown !== null && autoClickCountdown > 0 && (
                                    <div className="flex items-center gap-2 text-sm text-ink-600">
                                        <svg
                                            className="w-4 h-4 text-primary-600 animate-pulse"
                                            fill="none"
                                            viewBox="0 0 24 24"
                                            stroke="currentColor"
                                            aria-hidden
                                        >
                                            <title>
                                                {t("autoOpening", { count: autoClickCountdown })}
                                            </title>
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                                        </svg>
                                        <span>{t("autoOpening", { count: autoClickCountdown })}</span>
                                    </div>
                                )}
                                {(!autoClickCountdown || autoClickCountdown === 0) && <div></div>}
                                <button
                                    type="button"
                                    ref={viewResultsButtonRef}
                                    onClick={() => {
                                        // Clear timers when manually clicked
                                        if (inactivityTimerRef.current) {
                                            clearTimeout(inactivityTimerRef.current);
                                            inactivityTimerRef.current = null;
                                        }
                                        if (countdownIntervalRef.current) {
                                            clearInterval(countdownIntervalRef.current);
                                            countdownIntervalRef.current = null;
                                        }
                                        setAutoClickCountdown(null);

                                        if (lastResultRef.current) {
                                            onCompleteRef.current?.(lastResultRef.current);
                                        }
                                        // onClose() is NOT called here to prevent dialog closing before navigation
                                    }}
                                    className="cursor-pointer px-6 py-2 rounded-lg bg-primary-600 text-white font-medium hover:bg-primary-700 transition-colors"
                                >
                                    {t("viewResults")} →
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}


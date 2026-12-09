import { NextRequest, after } from "next/server";
import { backendFetch, backendPaths } from "@/lib/backend";
import { getSupabaseServerClient } from "@/lib/supabaseServer";
import { getSupabaseAdminClient } from "@/lib/supabaseAdmin";
import { checkAndConsumeUserCredits } from "@/lib/rateLimit";
import { captureServerEvent, distinctIdFromRequest } from "@/lib/analytics/server";
import { analysisProxyDeadlineMs } from "@/lib/analysisStream";
import { createJobRecorder, isCaseJobRunning, parseCaseJob, type CaseJob } from "@/lib/caseJobs";
import { createJobSink, type JobSink } from "@/lib/jobSink";
import type { Json } from "@/types/supabase";

// Hobby + Fluid compute allows 300s, matching Cloud Run. See lib/proxyDuration.ts.
export const runtime = "nodejs";
export const maxDuration = 300;

const GAME_PLAN_TOO_LONG_MESSAGE = "Game plan generation is taking too long, please retry";

function jsonResponse(body: unknown, status: number): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

function errorFrame(message: string): string {
    return `data: ${JSON.stringify({ type: "error", message })}\n\n`;
}

export async function POST(request: NextRequest): Promise<Response> {
    try {
        const body = await request.json();
        const { caseId, case_analysis, case_info, language_code = "en" } = body;

        if (!caseId || !case_analysis || !case_info) {
            return jsonResponse(
                { ok: false, error: "caseId, case_analysis, and case_info are required" },
                400
            );
        }

        // Fetch case to verify ownership, check for a running job, and check credits
        const supabase = await getSupabaseServerClient();
        let caseRow: { owner_id: string | null; game_plan_job?: Json | null } | null = null;
        {
            const { data, error } = await supabase
                .from("cases")
                .select("owner_id, game_plan_job")
                .eq("id", caseId)
                .single();
            if (!error && data) {
                caseRow = data;
            } else if (error?.code === "42703") {
                // game_plan_job column not migrated yet: behave as before.
                const fallback = await supabase
                    .from("cases")
                    .select("owner_id")
                    .eq("id", caseId)
                    .single();
                caseRow = fallback.error ? null : fallback.data;
            }
        }

        if (!caseRow) {
            return jsonResponse({ ok: false, error: "Case not found" }, 404);
        }

        // One game plan per case at a time. Checked before any credit is used.
        if (isCaseJobRunning(caseRow.game_plan_job)) {
            return jsonResponse(
                { ok: false, error: "already_running", job: parseCaseJob(caseRow.game_plan_job) },
                409
            );
        }

        const { data: userRes } = await supabase.auth.getUser();
        if (userRes?.user && caseRow.owner_id === userRes.user.id) {
            const adminClient = getSupabaseAdminClient();
            const creditResult = await checkAndConsumeUserCredits(
                userRes.user.id,
                "game_plan",
                adminClient
            );
            if (!creditResult.allowed) {
                await captureServerEvent(
                    distinctIdFromRequest(request, userRes.user.id),
                    "rate_limit_hit",
                    { limit: "user_game_plan" }
                );
                return jsonResponse({ ok: false, error: creditResult.error }, 402);
            }
        }

        const analyticsDistinctId = distinctIdFromRequest(
            request,
            userRes?.user?.id ?? null
        );
        const gamePlanStartedAt = Date.now();
        const incomingAuthorization = request.headers.get("authorization");

        const gamePlanPayload = {
            case_analysis,
            case_info,
            language_code,
        };

        // Progress is written with the same user-scoped client that saves the
        // game plan, created during the request so RLS applies exactly as before.
        const recorder = createJobRecorder(
            async (job: CaseJob) => {
                const { error } = await supabase
                    .from("cases")
                    .update({ game_plan_job: job as unknown as Json })
                    .eq("id", caseId);
                if (error) throw new Error(error.message);
            },
            { kind: "game_plan" }
        );

        /**
         * The generation itself. Runs to the end even when the client disconnects;
         * frames are forwarded through the sink only while someone is listening.
         */
        const runJob = async (sink: JobSink): Promise<void> => {
            let gamePlanReported = false;
            const reportFailure = async (errorCode: string) => {
                if (gamePlanReported) return;
                gamePlanReported = true;
                await captureServerEvent(analyticsDistinctId, "game_plan_failed", {
                    duration_ms: Date.now() - gamePlanStartedAt,
                    error_code: errorCode,
                });
            };
            // Same budget as the analysis route: stop 15 s before maxDuration.
            const deadlineAt = gamePlanStartedAt + analysisProxyDeadlineMs();

            try {
                const started = recorder.start();
                // No request.signal here: a client disconnect must not abort the backend call.
                const response = await backendFetch(backendPaths.generateGamePlanStreaming, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(gamePlanPayload),
                    incomingAuthorization,
                });
                await started;

                if (!response.ok) {
                    await response.text().catch(() => "");
                    await captureServerEvent(analyticsDistinctId, "backend_error", {
                        route: "/api/game-plan/generate",
                        status: response.status,
                    });
                    await reportFailure(`http_${response.status}`);
                    const message = `External API error! status: ${response.status}`;
                    await recorder.fail(message);
                    sink.send(errorFrame(message));
                    return;
                }

                const reader = response.body?.getReader();
                if (!reader) {
                    await reportFailure("no_body");
                    const message = "No response body from external API";
                    await recorder.fail(message);
                    sink.send(errorFrame(message));
                    return;
                }

                const decoder = new TextDecoder();
                let gamePlanResult: any = null;
                let buffer = "";
                const pendingWrites: Promise<void>[] = [];

                const readOrDeadline = () => {
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    const readPromise = reader.read().then(
                        (chunk) => ({ timedOut: false as const, chunk }),
                        (error: unknown) => {
                            throw error;
                        },
                    );
                    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
                        timer = setTimeout(
                            () => resolve({ timedOut: true }),
                            Math.max(0, deadlineAt - Date.now()),
                        );
                    });
                    return Promise.race([readPromise, timeoutPromise]).finally(() => {
                        if (timer) clearTimeout(timer);
                    });
                };

                try {
                    while (true) {
                        const next = await readOrDeadline();
                        if (next.timedOut) {
                            await reader.cancel().catch(() => undefined);
                            if (!gamePlanResult) {
                                await reportFailure("timeout");
                                await recorder.fail(GAME_PLAN_TOO_LONG_MESSAGE);
                                sink.send(errorFrame(GAME_PLAN_TOO_LONG_MESSAGE));
                                return;
                            }
                            break;
                        }

                        const { done, value } = next.chunk;
                        if (done) break;

                        buffer += decoder.decode(value, { stream: true });
                        const lines = buffer.split("\n");

                        // Keep the last incomplete line in the buffer
                        buffer = lines.pop() || "";

                        for (const line of lines) {
                            if (line.startsWith("data: ")) {
                                const dataStr = line.slice(6).trim();
                                if (!dataStr) continue;

                                try {
                                    const event = JSON.parse(dataStr);

                                    // Forward event to client
                                    sink.send(`data: ${JSON.stringify(event)}\n\n`);

                                    if (event?.type === "status" || event?.type === "reasoning") {
                                        recorder.event(event);
                                    }

                                    if (event?.type === "error") {
                                        pendingWrites.push(
                                            recorder.fail(
                                                typeof event.message === "string" && event.message
                                                    ? event.message
                                                    : "Game plan generation failed"
                                            )
                                        );
                                    }

                                    // Capture the final result
                                    if (event?.type === "complete" && event.result) {
                                        gamePlanResult = event.result;
                                        console.log("Game plan result captured");
                                    }
                                } catch {
                                    console.error("Failed to parse game plan event");
                                }
                            }
                        }
                    }
                } finally {
                    try {
                        reader.releaseLock();
                    } catch {
                        // cancel() already released the reader.
                    }
                    await Promise.all(pendingWrites);
                }

                // Save the game plan to the database
                if (gamePlanResult && caseId) {
                    console.log("Saving game plan to database for case:", caseId);
                    const { error } = await supabase
                        .from("cases")
                        .update({ game_plan: gamePlanResult })
                        .eq("id", caseId);

                    if (error) {
                        console.error("Failed to save game plan to database:", error.message);
                        await recorder.fail("The game plan could not be saved to the case.");
                    } else {
                        console.log("Game plan saved successfully to database");
                        await recorder.complete();
                    }
                }

                if (gamePlanResult) {
                    gamePlanReported = true;
                    await captureServerEvent(
                        analyticsDistinctId,
                        "game_plan_generated",
                        { duration_ms: Date.now() - gamePlanStartedAt }
                    );
                } else {
                    await reportFailure("no_result");
                    await recorder.fail("The game plan generation ended without a result.");
                }
            } catch (error) {
                console.error(
                    "Streaming error:",
                    error instanceof Error ? error.message : "unknown"
                );
                await reportFailure("stream_error");
                const message = error instanceof Error ? error.message : "Unknown error";
                await recorder.fail(message);
                sink.send(errorFrame(message));
            } finally {
                sink.close();
            }
        };

        // Start the work now, independent of the response stream, and keep the
        // function alive until it finishes (waitUntil on Vercel). maxDuration
        // still bounds the whole job.
        const sink = createJobSink();
        const jobPromise = runJob(sink).catch((error: unknown) => {
            console.error(
                "Game plan job crashed:",
                error instanceof Error ? error.message : "unknown"
            );
        });
        after(jobPromise);

        return new Response(sink.stream, {
            headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            },
        });
    } catch (error) {
        console.error(
            "Game plan generation error:",
            error instanceof Error ? error.message : "unknown"
        );
        return jsonResponse({ ok: false, error: "Failed to generate game plan" }, 500);
    }
}

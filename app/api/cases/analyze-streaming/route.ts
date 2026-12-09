import { NextResponse, after } from "next/server";
import type { NextRequest } from "next/server";
import { backendFetch, backendPaths } from "@/lib/backend";
import { getSupabaseServerClient } from "@/lib/supabaseServer";
import { getSupabaseAdminClient } from "@/lib/supabaseAdmin";
import { checkAndConsumeUserCredits } from "@/lib/rateLimit";
import { captureServerEvent, distinctIdFromRequest } from "@/lib/analytics/server";
import type { Json } from "@/types/supabase";
import { isSubstantiveCaseEntityRelationships } from "@/lib/types/caseEntityRelationships";
import {
    ANALYSIS_TOO_LONG_MESSAGE,
    analysisDurationExceeded,
    analysisErrorFrame,
    analysisProxyDeadlineMs,
    interpretSseBlock,
    takeCompleteSseEvents,
} from "@/lib/analysisStream";
import { createJobRecorder, isCaseJobRunning, parseCaseJob, type CaseJob } from "@/lib/caseJobs";
import { createJobSink, type JobSink } from "@/lib/jobSink";

// Hobby + Fluid compute allows 300s, matching Cloud Run. See lib/proxyDuration.ts.
export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(
    request: NextRequest
): Promise<NextResponse> {
    try {
        const { caseId, language_code = "en" } = await request.json();

        if (!caseId) {
            return NextResponse.json(
                { ok: false, error: "Case ID is required" },
                { status: 400 }
            );
        }

        const supabase = await getSupabaseServerClient();

        const { data: caseData, error: caseError } = await supabase
            .from("cases")
            .select("*")
            .eq("id", caseId)
            .single();

        if (caseError || !caseData) {
            console.error("Case fetch error:", caseError);
            return NextResponse.json(
                { ok: false, error: "Case not found" },
                { status: 404 }
            );
        }

        // One analysis per case at a time. Checked before any credit is used.
        if (isCaseJobRunning(caseData.analysis_job)) {
            return NextResponse.json(
                { ok: false, error: "already_running", job: parseCaseJob(caseData.analysis_job) },
                { status: 409 }
            );
        }

        // Credit check for authenticated users who own the case
        const { data: userRes } = await supabase.auth.getUser();
        if (userRes?.user && caseData.owner_id === userRes.user.id) {
            const adminClient = getSupabaseAdminClient();
            const creditResult = await checkAndConsumeUserCredits(
                userRes.user.id,
                "analysis",
                adminClient
            );
            if (!creditResult.allowed) {
                await captureServerEvent(
                    distinctIdFromRequest(request, userRes.user.id),
                    "rate_limit_hit",
                    { limit: "user_analysis" }
                );
                return NextResponse.json(
                    { ok: false, error: creditResult.error },
                    { status: 402 }
                );
            }
        }

        const jurisdiction = (caseData.jurisdiction ?? {}) as {
            country?: string;
            state?: string;
            city?: string;
            court?: string;
        };

        const caseDetails = (caseData.case_details ?? {}) as {
            case_information?: Record<string, any>;
            contracts?: Record<string, any>;
            evidence_and_supporting_materials?: Record<string, any>;
            relevant_legal_precedents?: Record<string, any>;
            key_witness_and_testimony?: Record<string, any>;
            key_witnesses_and_testimony?: Record<string, any>;
            police_report?: Record<string, any>;
            potential_challenges_and_weaknesses?: Record<string, any>;
        };

        const caseInformation = caseDetails.case_information ?? {};
        const caseInfoRecord = caseInformation as Record<string, unknown>;
        const partiesHint = Array.isArray(caseInfoRecord.parties)
            ? (caseInfoRecord.parties as Record<string, unknown>[])
            : undefined;
        const entitiesHint = Array.isArray(caseInfoRecord.entities)
            ? (caseInfoRecord.entities as Record<string, unknown>[])
            : undefined;
        const contractsSummary =
            caseDetails.contracts?.summary ?? null;
        const evidenceSummary =
            caseDetails.evidence_and_supporting_materials?.summary ?? null;
        const legalPrecedentSummary =
            caseDetails.relevant_legal_precedents?.summary ?? null;
        const keyWitnessSummary =
            caseDetails.key_witness_and_testimony?.summary ??
            caseDetails.key_witnesses_and_testimony?.summary ??
            null;
        const policeReportSummary =
            caseDetails.police_report?.summary || null;
        const weaknessesSummary =
            caseDetails.potential_challenges_and_weaknesses?.summary ||
            null;

        const storedGraph = caseData.entity_relationship;
        const caseEntityRelationshipsPayload =
            isSubstantiveCaseEntityRelationships(storedGraph)
                ? { case_entity_relationships: storedGraph as Json }
                : {};

        const analyzePayload = {
            case_data: {
                country: (jurisdiction.country as string) || null,
                state_province: (jurisdiction.state as string) || null,
                city: (jurisdiction.city as string) || null,
                court: (jurisdiction.court as string) || null,
                case_type: caseData.case_type || null,
                role: caseData.role || null,
                tenancy_status: caseData.tenancy_status || null,
                case_number: null,
                case_title: caseInformation.caseName || null,
                case_description: caseInformation.caseDescription || null,
                case_summary: caseInformation.summary || null,
                charges: caseData.charges || [],
                evidence_summary: evidenceSummary || null,
                legal_precedent_summary: legalPrecedentSummary || null,
                key_witnesses_summary: keyWitnessSummary || null,
                police_report_summary: policeReportSummary || null,
                weaknesses_summary: weaknessesSummary || null,
                contracts_summary: contractsSummary || null,
                case_id: caseId,
                ...(partiesHint?.length ? { parties: partiesHint } : {}),
                ...(entitiesHint?.length ? { entities: entitiesHint } : {}),
                ...caseEntityRelationshipsPayload,
            },
            language_code,
        };

        console.log("Sending analysis request for case", caseId);

        const analyticsDistinctId = distinctIdFromRequest(
            request,
            userRes?.user?.id ?? null
        );
        const analysisStartedAt = Date.now();

        const incomingAuthorization = request.headers.get("authorization");

        // Progress is written with the same user-scoped client that saves the
        // result, created during the request so RLS applies exactly as before.
        const recorder = createJobRecorder(
            async (job: CaseJob) => {
                const { error } = await supabase
                    .from("cases")
                    .update({ analysis_job: job as unknown as Json })
                    .eq("id", caseId);
                if (error) throw new Error(error.message);
            },
            { kind: "analysis" }
        );

        /**
         * The analysis itself. Runs to the end even when the client disconnects;
         * frames are forwarded through the sink only while someone is listening.
         */
        const runJob = async (sink: JobSink): Promise<void> => {
            const send = (frame: string) => sink.send(frame);
            let analysisSettled = false;
            const finishAnalysis = async (
                outcome: "completed" | "failed",
                errorCode?: string
            ) => {
                if (analysisSettled) return;
                analysisSettled = true;
                const duration_ms = Date.now() - analysisStartedAt;
                if (outcome === "completed") {
                    await captureServerEvent(
                        analyticsDistinctId,
                        "analysis_completed",
                        { duration_ms }
                    );
                    return;
                }
                await captureServerEvent(analyticsDistinctId, "analysis_failed", {
                    duration_ms,
                    error_code: errorCode ?? "unknown",
                });
            };
            const failWith = async (message: string, errorCode: string) => {
                await finishAnalysis("failed", errorCode);
                await recorder.fail(message);
            };

            try {
                const started = recorder.start();
                await captureServerEvent(
                    analyticsDistinctId,
                    "analysis_started",
                    {}
                );
                // No request.signal here: a client disconnect must not abort the backend call.
                const analysisResponse = await backendFetch(
                    backendPaths.analyzeCaseStreaming,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify(analyzePayload),
                        incomingAuthorization,
                    }
                );
                await started;

                if (!analysisResponse.ok) {
                    await analysisResponse.text().catch(() => "");
                    console.error("Analysis API error status:", analysisResponse.status);
                    await captureServerEvent(
                        analyticsDistinctId,
                        "backend_error",
                        {
                            route: "/api/cases/analyze-streaming",
                            status: analysisResponse.status,
                        }
                    );
                    const message = `Analysis API error: ${analysisResponse.status}`;
                    await failWith(message, `http_${analysisResponse.status}`);
                    send(analysisErrorFrame(message));
                    return;
                }

                if (!analysisResponse.body) {
                    const message = "No response body from analysis API";
                    await failWith(message, "no_body");
                    send(analysisErrorFrame(message));
                    return;
                }

                const reader = analysisResponse.body.getReader();
                const decoder = new TextDecoder();
                let lastResult: any = null;
                let sawComplete = false;
                let buffer = "";
                const streamStartedAt = Date.now();
                const pendingFailures: Promise<void>[] = [];

                const forwardBlock = (block: string) => {
                    for (const action of interpretSseBlock(block)) {
                        if (action.action === "ignore") continue;
                        if (action.action === "event") {
                            if (action.type === "complete") {
                                sawComplete = true;
                                if (action.result !== undefined) {
                                    lastResult = action.result;
                                    console.log("Captured complete analysis event");
                                }
                            } else if (
                                action.type === "status" ||
                                action.type === "reasoning" ||
                                action.type === "error"
                            ) {
                                let parsed: { type?: unknown; step?: unknown; message?: unknown } = {};
                                try {
                                    parsed = JSON.parse(action.frame.slice(5).trim());
                                } catch {
                                    parsed = { type: action.type };
                                }
                                if (action.type === "error") {
                                    // Analytics keep their old shape: the run is reported
                                    // as failed ("no_result") once the stream ends.
                                    pendingFailures.push(
                                        recorder.fail(
                                            typeof parsed.message === "string" && parsed.message
                                                ? parsed.message
                                                : "Analysis failed"
                                        )
                                    );
                                } else {
                                    recorder.event(parsed);
                                }
                            }
                        }
                        send(action.frame);
                    }
                };

                const readOrDeadline = () => {
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    const readPromise = reader.read().then(
                        (chunk) => ({ timedOut: false as const, chunk }),
                        () => ({
                            timedOut: false as const,
                            chunk: { done: true as const, value: undefined },
                        }),
                    );
                    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
                        const waitMs = Math.max(
                            0,
                            streamStartedAt + analysisProxyDeadlineMs() - Date.now(),
                        );
                        timer = setTimeout(() => resolve({ timedOut: true }), waitMs);
                    });
                    return Promise.race([readPromise, timeoutPromise]).finally(() => {
                        if (timer) clearTimeout(timer);
                    });
                };

                try {
                    while (true) {
                        if (analysisDurationExceeded(streamStartedAt, Date.now(), sawComplete)) {
                            await reader.cancel().catch(() => undefined);
                            send(analysisErrorFrame(ANALYSIS_TOO_LONG_MESSAGE));
                            await failWith(ANALYSIS_TOO_LONG_MESSAGE, "timeout");
                            return;
                        }

                        const next = await readOrDeadline();
                        if (next.timedOut || analysisDurationExceeded(streamStartedAt, Date.now(), sawComplete)) {
                            await reader.cancel().catch(() => undefined);
                            if (!sawComplete) {
                                send(analysisErrorFrame(ANALYSIS_TOO_LONG_MESSAGE));
                                await failWith(ANALYSIS_TOO_LONG_MESSAGE, "timeout");
                                return;
                            }
                            break;
                        }

                        const { done, value } = next.chunk;
                        if (done) break;

                        buffer += decoder.decode(value, { stream: true });
                        const split = takeCompleteSseEvents(buffer);
                        buffer = split.rest;
                        for (const event of split.events) {
                            forwardBlock(event);
                        }
                    }

                    buffer += decoder.decode();
                    if (buffer.trim()) {
                        forwardBlock(buffer);
                    }
                } finally {
                    try {
                        reader.releaseLock();
                    } catch {
                        // cancel() already released the reader.
                    }
                    await Promise.all(pendingFailures);
                }

                console.log("Stream reading completed. lastResult exists:", !!lastResult);

                // After streaming is complete, update the database with final result
                if (lastResult) {
                    console.log("Saving final analysis result for case", caseId);

                    try {
                        const updateRow: {
                            result: typeof lastResult;
                            entity_relationship?: Json;
                        } = { result: lastResult };
                        if (
                            lastResult &&
                            typeof lastResult === "object" &&
                            "case_entity_relationships" in lastResult
                        ) {
                            const raw = (
                                lastResult as {
                                    case_entity_relationships?: Json;
                                }
                            ).case_entity_relationships;
                            updateRow.entity_relationship =
                                raw === undefined ? null : raw;
                        }

                        const { data: updateData, error: updateError } = await supabase
                            .from("cases")
                            .update(updateRow)
                            .eq("id", caseId)
                            .select("id");

                        if (updateError) {
                            console.error(
                                "Failed to update case with analysis result:",
                                updateError.message,
                                updateError.details,
                                updateError.hint
                            );
                            await recorder.fail("The result could not be saved to the case.");
                            // Still send the warning but don't throw to allow stream to close gracefully
                            send(
                                `data: ${JSON.stringify({
                                    type: "warning",
                                    message: "Result saved but database update failed. Result may need to be regenerated.",
                                })}\n\n`
                            );
                        } else {
                            console.log(
                                "Successfully saved streaming analysis result to database for case:",
                                caseId,
                                "Updated rows:",
                                updateData?.length
                            );
                            await recorder.complete();
                        }
                    } catch (dbError) {
                        console.error(
                            "Database update threw exception:",
                            dbError instanceof Error ? dbError.message : "unknown"
                        );
                        await recorder.fail("The result could not be saved to the case.");
                        send(
                            `data: ${JSON.stringify({
                                type: "warning",
                                message: "Database error occurred while saving results.",
                            })}\n\n`
                        );
                    }
                } else {
                    console.warn("No lastResult to save to database");
                    await failWith("The analysis ended without a result.", "no_result");
                }

                await finishAnalysis("completed");
            } catch (error) {
                console.error(
                    "Streaming error:",
                    error instanceof Error ? error.message : "unknown"
                );
                const errorMessage =
                    error instanceof Error ? error.message : "Unknown error";
                await failWith(errorMessage, "stream_error");
                send(analysisErrorFrame(errorMessage));
            } finally {
                console.log("Closing stream controller");
                sink.close();
            }
        };

        // Start the work now, independent of the response stream, and keep the
        // function alive until it finishes (waitUntil on Vercel). maxDuration
        // still bounds the whole job.
        const sink = createJobSink();
        const jobPromise = runJob(sink).catch((error: unknown) => {
            console.error(
                "Analysis job crashed:",
                error instanceof Error ? error.message : "unknown"
            );
        });
        after(jobPromise);
        const customReadable = sink.stream;

        return new NextResponse(customReadable, {
            headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache, no-transform",
                Connection: "keep-alive",
                "X-Accel-Buffering": "no",
            },
        });
    } catch (e: unknown) {
        const message = e instanceof Error ? e.message : "Unknown error";
        console.error("Case streaming analysis error:", message);
        console.error("Full error:", e);
        return NextResponse.json(
            { ok: false, error: message },
            { status: 500 }
        );
    }
}


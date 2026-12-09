import { cache } from "react";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies, headers } from "next/headers";
import type { Database } from "@/types/supabase";
import { bindBearerUser, selectBearerToken } from "@/lib/supabaseBearerAuth";

/**
 * Ask Supabase Auth whether a bearer access token belongs to a real user.
 * `cache` dedupes this within one incoming request, so a route (and its
 * stream) that creates several Supabase clients validates the token once.
 */
const bearerIsValid = cache(
    async (supabaseUrl: string, supabaseAnonKey: string, token: string): Promise<boolean> => {
        try {
            const probe = createClient<Database>(supabaseUrl, supabaseAnonKey, {
                auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
            });
            const { data, error } = await probe.auth.getUser(token);
            return !error && Boolean(data?.user);
        } catch {
            return false;
        }
    },
);

export async function getSupabaseServerClient() {
    const cookieStore = await cookies();

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseAnonKey) {
        throw new Error(
            "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY environment variables."
        );
    }

    // Mobile app: Supabase access token in `Authorization: Bearer`, used only
    // when there is no Supabase session cookie. PostgREST then runs as that
    // user, so RLS applies exactly as it does for the browser cookie session.
    let bearerToken: string | null = null;
    try {
        const headerStore = await headers();
        bearerToken = selectBearerToken({
            authorization: headerStore.get("authorization"),
            cookies: cookieStore.getAll(),
        });
    } catch {
        bearerToken = null;
    }

    // Validate with Supabase before letting PostgREST see the token. An
    // invalid or expired token must behave like no login at all, not make
    // every database query fail with a JWT error.
    if (bearerToken && !(await bearerIsValid(supabaseUrl, supabaseAnonKey, bearerToken))) {
        bearerToken = null;
    }

    const supabase = createServerClient<Database>(supabaseUrl, supabaseAnonKey, {
        ...(bearerToken
            ? { global: { headers: { Authorization: `Bearer ${bearerToken}` } } }
            : {}),
        cookies: {
            getAll() {
                return cookieStore.getAll().map((c) => ({ name: c.name, value: c.value }));
            },
            setAll(cookiesToSet) {
                try {
                    cookiesToSet.forEach(({ name, value, options }) => {
                        cookieStore.set(name, value, options as any);
                    });
                } catch {
                    /* noop on edge where mutable cookies may be restricted */
                }
            },
        },
    });

    if (bearerToken) {
        bindBearerUser(supabase.auth, bearerToken);
    }

    return supabase;
}

/**
 * Lets the native mobile app call the web app's /api routes as a signed-in
 * user by sending its Supabase access token in `Authorization: Bearer`.
 *
 * Browser requests keep using the Supabase session cookie. The bearer token
 * is only used when the request has no Supabase session cookie, so browser
 * behavior is unchanged even if a bearer header happens to be present.
 *
 * This module is pure (no Next.js imports) so it can be unit tested.
 */

type NamedCookie = { name: string; value?: string };

/** Matches the Supabase SSR auth cookie and its chunks (`sb-<ref>-auth-token`, `.0`, `.1`, ...). */
const SUPABASE_AUTH_COOKIE = /^sb-.+-auth-token(?:\.\d+)?$/;

/** Extract the token from an `Authorization: Bearer <token>` header value. */
export function parseBearerToken(authorization: string | null | undefined): string | null {
    if (!authorization) return null;
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization.trim());
    if (!match) return null;
    const token = match[1];
    // A JWT has three dot-separated base64url parts. Anything else is not a Supabase access token.
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
    return token;
}

export function hasSupabaseSessionCookie(cookies: readonly NamedCookie[]): boolean {
    return cookies.some(
        (cookie) => SUPABASE_AUTH_COOKIE.test(cookie.name) && (cookie.value === undefined || cookie.value !== ""),
    );
}

/**
 * The bearer token to authenticate this request with, or null when the
 * request should use cookies only (no bearer header, or a session cookie).
 */
export function selectBearerToken(input: {
    authorization: string | null | undefined;
    cookies: readonly NamedCookie[];
}): string | null {
    const token = parseBearerToken(input.authorization);
    if (!token) return null;
    if (hasSupabaseSessionCookie(input.cookies)) return null;
    return token;
}

/** Minimal shape of the Supabase client pieces this wrapper needs. */
export type AuthLike = {
    getUser: (jwt?: string) => Promise<{ data: { user: unknown }; error: unknown }>;
};

/**
 * Make `supabase.auth.getUser()` (called with no argument, as every route
 * does) validate the bearer token. If Supabase rejects it (invalid, expired,
 * revoked), return the same "no user" result a request without a cookie
 * gets, so routes treat it as unauthenticated. Never logs the token.
 */
export function bindBearerUser<T extends AuthLike>(auth: T, token: string): void {
    const original = auth.getUser.bind(auth);
    const wrapped = async (jwt?: string) => {
        if (jwt !== undefined) return original(jwt);
        let result: Awaited<ReturnType<T["getUser"]>>;
        try {
            result = (await original(token)) as typeof result;
        } catch {
            return { data: { user: null }, error: null };
        }
        if (result.error || !result.data?.user) {
            return { data: { user: null }, error: null };
        }
        return result;
    };
    (auth as { getUser: unknown }).getUser = wrapped;
}

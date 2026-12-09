import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bindBearerUser,
  hasSupabaseSessionCookie,
  parseBearerToken,
  selectBearerToken,
} from "./supabaseBearerAuth.ts";

const TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2ln";
const OTHER = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTIifQ.c2ln";

describe("parseBearerToken", () => {
  it("reads a bearer JWT, case-insensitively", () => {
    assert.equal(parseBearerToken(`Bearer ${TOKEN}`), TOKEN);
    assert.equal(parseBearerToken(`bearer ${TOKEN}`), TOKEN);
  });
  it("ignores missing, non-bearer and malformed values", () => {
    assert.equal(parseBearerToken(null), null);
    assert.equal(parseBearerToken(""), null);
    assert.equal(parseBearerToken("Basic abc"), null);
    assert.equal(parseBearerToken("Bearer"), null);
    assert.equal(parseBearerToken("Bearer not-a-jwt"), null);
  });
});

describe("session cookie detection", () => {
  it("detects the auth cookie and its chunks", () => {
    assert.equal(hasSupabaseSessionCookie([{ name: "sb-abc-auth-token", value: "x" }]), true);
    assert.equal(hasSupabaseSessionCookie([{ name: "sb-abc-auth-token.0", value: "x" }]), true);
  });
  it("ignores the PKCE code verifier and unrelated cookies", () => {
    assert.equal(
      hasSupabaseSessionCookie([
        { name: "sb-abc-auth-token-code-verifier", value: "x" },
        { name: "ph_distinct", value: "x" },
      ]),
      false,
    );
  });
  it("ignores an empty auth cookie", () => {
    assert.equal(hasSupabaseSessionCookie([{ name: "sb-abc-auth-token", value: "" }]), false);
  });
});

describe("selectBearerToken", () => {
  it("cookie only: no bearer", () => {
    assert.equal(
      selectBearerToken({ authorization: null, cookies: [{ name: "sb-abc-auth-token", value: "x" }] }),
      null,
    );
  });
  it("bearer only: uses the bearer", () => {
    assert.equal(selectBearerToken({ authorization: `Bearer ${TOKEN}`, cookies: [] }), TOKEN);
  });
  it("both: the session cookie wins", () => {
    assert.equal(
      selectBearerToken({
        authorization: `Bearer ${TOKEN}`,
        cookies: [{ name: "sb-abc-auth-token.0", value: "x" }],
      }),
      null,
    );
  });
});

describe("bindBearerUser", () => {
  function fakeAuth(result: { user: unknown; error: unknown } | "throw") {
    const calls: (string | undefined)[] = [];
    return {
      calls,
      auth: {
        async getUser(jwt?: string) {
          calls.push(jwt);
          if (result === "throw") throw new Error("network");
          return { data: { user: result.user }, error: result.error };
        },
      },
    };
  }

  it("valid bearer: getUser() with no argument validates the bearer", async () => {
    const { auth, calls } = fakeAuth({ user: { id: "user-1" }, error: null });
    bindBearerUser(auth, TOKEN);
    const res = await auth.getUser();
    assert.deepEqual(calls, [TOKEN]);
    assert.deepEqual(res.data.user, { id: "user-1" });
  });

  it("explicit jwt argument is passed through unchanged", async () => {
    const { auth, calls } = fakeAuth({ user: { id: "user-2" }, error: null });
    bindBearerUser(auth, TOKEN);
    await auth.getUser(OTHER);
    assert.deepEqual(calls, [OTHER]);
  });

  it("invalid or expired bearer: unauthenticated with no error", async () => {
    const { auth } = fakeAuth({ user: null, error: { message: "invalid JWT" } });
    bindBearerUser(auth, TOKEN);
    const res = await auth.getUser();
    assert.equal(res.data.user, null);
    assert.equal(res.error, null);
  });

  it("thrown failure: unauthenticated with no error", async () => {
    const { auth } = fakeAuth("throw");
    bindBearerUser(auth, TOKEN);
    const res = await auth.getUser();
    assert.equal(res.data.user, null);
    assert.equal(res.error, null);
  });
});

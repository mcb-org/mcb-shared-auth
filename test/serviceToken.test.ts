import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import {
  authenticate,
  clientSecretMatches,
  generateAccessToken,
  generateServiceToken,
  hashClientSecret,
  requireServiceScope,
  serviceTokenClient,
  verifyServiceToken,
  type AuthenticatedRequest,
  type ServiceRequest,
} from "../index";

const SECRET = "unit-test-secret";

const run = (
  middleware: (req: never, res: never, next: (e?: unknown) => void) => void,
  token?: string,
) => {
  const req = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  } as unknown as ServiceRequest & AuthenticatedRequest;
  let error: unknown = "not called";
  middleware(req as never, {} as never, (e?: unknown) => {
    error = e;
  });
  return { req, error: error as { statusCode?: number } | undefined };
};

const serviceToken = (scopes: string[], expiresIn = 300) =>
  generateServiceToken(
    { service: "mcb-hrm-client", scopes },
    { jwtSecret: SECRET, expiresIn },
  );

test("a service token verifies with its service and scopes", () => {
  const claims = verifyServiceToken(serviceToken(["a:read", "b:write"]));
  assert.equal(claims.service, "mcb-hrm-client");
  assert.deepEqual(claims.scopes, ["a:read", "b:write"]);
});

test("an internal endpoint needs every scope it names", () => {
  const ok = run(requireServiceScope("a:read"), serviceToken(["a:read"]));
  assert.equal(ok.error, undefined);
  assert.equal(ok.req.service?.service, "mcb-hrm-client");

  const missing = run(
    requireServiceScope("a:read", "b:write"),
    serviceToken(["a:read"]),
  );
  assert.equal(missing.error?.statusCode, 403);
  assert.equal(run(requireServiceScope("a:read")).error?.statusCode, 401);
});

test("user tokens never open internal endpoints, whatever the role", () => {
  const admin = generateAccessToken(
    { id: "u1", email: "a@b.co", role: "SUPER_ADMIN" },
    { jwtSecret: SECRET, accessTokenExpiresIn: "5m" } as never,
  );
  assert.equal(
    run(requireServiceScope("a:read"), admin).error?.statusCode,
    401,
  );
});

test("service tokens never open user endpoints", () => {
  assert.equal(
    run(authenticate as never, serviceToken(["a:read"])).error?.statusCode,
    401,
  );
});

test("forged, expired and look-alike service tokens are refused", () => {
  const forged = jwt.sign(
    { sub: "service:x", type: "service", scope: "a:read" },
    "another-secret",
    { audience: "mcb-internal", issuer: "mcb-auth" },
  );
  const expired = serviceToken(["a:read"], -10);
  const wrongType = jwt.sign(
    { sub: "service:x", type: "access", scope: "a:read" },
    SECRET,
    { audience: "mcb-internal", issuer: "mcb-auth" },
  );
  const userSubject = jwt.sign(
    { sub: "u1", type: "service", scope: "a:read" },
    SECRET,
    { audience: "mcb-internal", issuer: "mcb-auth" },
  );
  for (const token of [forged, expired, wrongType, userSubject]) {
    assert.equal(
      run(requireServiceScope("a:read"), token).error?.statusCode,
      401,
    );
  }
});

test("client secrets are compared by hash", () => {
  const hash = hashClientSecret("s3cret");
  assert.equal(clientSecretMatches("s3cret", hash), true);
  assert.equal(clientSecretMatches("s3cret!", hash), false);
  assert.equal(clientSecretMatches("s3cret", "abc"), false);
});

test("the token client reuses a token until shortly before it expires", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ accessToken: `t${calls}`, expiresIn: 300 }),
      { status: 200 },
    );
  }) as typeof fetch;
  const client = serviceTokenClient({
    authUrl: "http://auth",
    clientId: "c",
    clientSecret: "s",
    fetchImpl,
  });
  const [a, b] = await Promise.all([client.get(), client.get()]);
  assert.equal(a, "t1");
  assert.equal(b, "t1");
  assert.equal(await client.get(), "t1");
  assert.equal(calls, 1);
  client.clear();
  assert.equal(await client.get(), "t2");
});

import jwt from "jsonwebtoken";
import { createHash, timingSafeEqual } from "node:crypto";
import { JWT_SECRET } from "../config";
import { AppError } from "./appError";

/**
 * Service-to-service tokens.
 *
 * A background job or a Kafka consumer has no user, so it cannot call another
 * service with a user's token. Instead it asks the auth service for a service
 * token (client credentials), which says which service it is and which scopes
 * it holds, e.g. "verification:read".
 *
 * Service tokens are kept apart from user tokens in both directions:
 *   - their audience is "mcb-internal" and their type "service", so
 *     `authenticate` (user endpoints) refuses them;
 *   - `requireServiceScope` (internal endpoints) refuses user tokens.
 * A leaked service token therefore opens only the internal endpoints its
 * scopes name, for at most a few minutes.
 */

export const SERVICE_AUDIENCE = "mcb-internal";
const ISSUER = "mcb-auth";

export interface ServiceClaims {
  /** The calling service, e.g. "mcb-hrm-client". */
  service: string;
  scopes: string[];
}

export const generateServiceToken = (
  claims: ServiceClaims,
  config: { jwtSecret: string; expiresIn?: number },
): string =>
  jwt.sign(
    {
      sub: `service:${claims.service}`,
      type: "service",
      scope: claims.scopes.join(" "),
    },
    config.jwtSecret,
    {
      algorithm: "HS256",
      expiresIn: config.expiresIn ?? 300,
      audience: SERVICE_AUDIENCE,
      issuer: ISSUER,
    },
  );

export const verifyServiceToken = (token: string): ServiceClaims => {
  if (!JWT_SECRET) {
    throw new AppError("Authentication is not configured", 500);
  }
  const decoded = jwt.verify(token, JWT_SECRET, {
    algorithms: ["HS256"],
    audience: SERVICE_AUDIENCE,
    issuer: ISSUER,
  }) as jwt.JwtPayload;
  if (
    decoded.type !== "service" ||
    typeof decoded.sub !== "string" ||
    !decoded.sub.startsWith("service:")
  ) {
    throw new AppError("Invalid service token", 401);
  }
  return {
    service: decoded.sub.slice("service:".length),
    scopes:
      typeof decoded.scope === "string"
        ? decoded.scope.split(" ").filter(Boolean)
        : [],
  };
};

/** SHA-256 hex of a client secret: what the auth service stores. */
export const hashClientSecret = (secret: string): string =>
  createHash("sha256").update(secret, "utf8").digest("hex");

/** Constant-time check of a presented secret against its stored hash. */
export const clientSecretMatches = (secret: string, storedHash: string) => {
  const a = Buffer.from(hashClientSecret(secret), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * For a calling service: fetches a service token from the auth service and
 * reuses it until shortly before it expires.
 *
 *   const tokens = serviceTokenClient({ authUrl, clientId, clientSecret });
 *   fetch(url, { headers: { authorization: `Bearer ${await tokens.get()}` } });
 */
export const serviceTokenClient = (options: {
  authUrl: string;
  clientId: string;
  clientSecret: string;
  scopes?: string[];
  fetchImpl?: typeof fetch;
}) => {
  const doFetch = options.fetchImpl ?? fetch;
  let cached: { token: string; expiresAt: number } | null = null;
  let inFlight: Promise<string> | null = null;

  const fetchToken = async (): Promise<string> => {
    const res = await doFetch(
      `${options.authUrl.replace(/\/+$/, "")}/api/v1/auth/service/token`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: options.clientId,
          clientSecret: options.clientSecret,
          ...(options.scopes ? { scope: options.scopes.join(" ") } : {}),
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) {
      throw new Error(`Service token request failed: ${res.status}`);
    }
    const body = (await res.json()) as {
      accessToken: string;
      expiresIn: number;
    };
    // Renew 30 seconds early so a token never expires mid-request.
    cached = {
      token: body.accessToken,
      expiresAt: Date.now() + (body.expiresIn - 30) * 1000,
    };
    return body.accessToken;
  };

  return {
    get: async (): Promise<string> => {
      if (cached && cached.expiresAt > Date.now()) return cached.token;
      inFlight ??= fetchToken().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
    clear: () => {
      cached = null;
    },
  };
};

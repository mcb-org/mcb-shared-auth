import type { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/appError";
import { verifyServiceToken, type ServiceClaims } from "../utils/serviceToken";

export type ServiceRequest = Request & { service?: ServiceClaims };

/**
 * Guards an internal endpoint: only a service token holding every named scope
 * passes. User tokens are refused, whatever their role.
 *
 *   router.get("/internal/v1/...", requireServiceScope("verification:read"), handler)
 *
 * Mount internal routes under /internal so the gateway can refuse them from
 * the internet; this check still applies on the private network.
 */
export const requireServiceScope =
  (...scopes: string[]) =>
  (req: ServiceRequest, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return next(new AppError("Service token required", 401));

    let claims: ServiceClaims;
    try {
      claims = verifyServiceToken(token);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 500) {
        return next(error);
      }
      return next(new AppError("Invalid or expired service token", 401));
    }
    if (!scopes.every((s) => claims.scopes.includes(s))) {
      return next(new AppError("Missing scope", 403));
    }
    req.service = claims;
    return next();
  };

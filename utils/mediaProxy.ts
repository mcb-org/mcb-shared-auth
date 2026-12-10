import type { Request, Response, NextFunction } from "express";
import { AppError } from "./appError";
import { logger } from "./logger";

const DEFAULT_TIMEOUT_MS = 15_000;
const FORWARDED_HEADERS = ["authorization", "user-agent", "x-correlation-id"];
const ALLOWED_METHODS = new Set(["GET", "POST", "DELETE"]);
/** The media API's public surface. Anything else is not forwarded. */
const ALLOWED_PATH =
  /^\/(purposes|files(\/[A-Za-z0-9-]+(\/(complete|download))?)?)$/;

/**
 * Lets a client expose the media API under its own prefix
 * (/api/v1/hrm/media/files and so on), so its UI only talks to one service,
 * the same way `authProxy` does for sign-in:
 *
 *   app.use("/api/v1/hrm/media", mediaProxy(MEDIA_SERVICE_URL));
 *
 * It holds no media logic and no access rules: the media service decides
 * everything from the caller's own token, which is forwarded unchanged, and
 * its status and JSON come back unchanged. File bytes never pass through
 * here: uploads and downloads use the signed links the media service returns.
 *
 * Only the media API's own paths and methods are forwarded, so a client's
 * prefix cannot be used to reach anything else on the media service.
 * Unreachable or slow media service = 502, with the cause logged, not returned.
 */
export const mediaProxy = (
  mediaServiceUrl: string,
  options: { timeoutMs?: number } = {},
) => {
  const base = mediaServiceUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async (req: Request, res: Response, next: NextFunction) => {
    if (!ALLOWED_METHODS.has(req.method) || !ALLOWED_PATH.test(req.path)) {
      return next(new AppError("Not found", 404));
    }

    const headers: Record<string, string> = {};
    for (const name of FORWARDED_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    if (req.ip) headers["x-forwarded-for"] = req.ip;
    const hasBody = req.method === "POST";
    if (hasBody) headers["content-type"] = "application/json";

    const query = req.originalUrl.includes("?")
      ? req.originalUrl.slice(req.originalUrl.indexOf("?"))
      : "";

    let upstream: globalThis.Response;
    let text: string;
    try {
      upstream = await fetch(`${base}/api/v1/media${req.path}${query}`, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await upstream.text();
    } catch (error) {
      logger.error(
        `Media service request failed (${req.method} ${req.path}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return next(new AppError("Media service unavailable", 502));
    }

    const contentType = upstream.headers.get("content-type");
    if (contentType) res.setHeader("content-type", contentType);
    return res.status(upstream.status).send(text);
  };
};

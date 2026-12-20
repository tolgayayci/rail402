import type { MiddlewareHandler } from "hono";
import { GTAG, TRACKER } from "./analytics.ts";

/**
 * The Explorer's Content-Security-Policy: its own stylesheet and script only, no plugins, no base
 * rewriting, no framing, forms only to itself. Pages contain no inline script or style, so nothing
 * on-chain text could carry ever runs.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/**
 * The policy with the optional analytics tracker on (`EXPLORER_ANALYTICS_SITE_ID`): its gateway is the
 * one other origin, allowed to serve the pinned script and to receive its events. Nothing else changes.
 */
export const ANALYTICS_CONTENT_SECURITY_POLICY = `default-src 'self'; script-src 'self' ${TRACKER.origin}; connect-src 'self' ${TRACKER.origin}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;

/**
 * The policy for the analytics that are on: the Veristar gateway (`EXPLORER_ANALYTICS_SITE_ID`) and
 * Google's GA4 origins (`EXPLORER_GA_MEASUREMENT_ID`). With neither, the strict policy above.
 */
export function contentSecurityPolicy(
  options: { readonly analytics?: boolean; readonly ga?: boolean } = {},
): string {
  const veristar = options.analytics === true;
  const ga = options.ga === true;
  if (!ga) return veristar ? ANALYTICS_CONTENT_SECURITY_POLICY : CONTENT_SECURITY_POLICY;
  const list = (origins: readonly string[]) => ["'self'", ...origins].join(" ");
  return [
    "default-src 'self'",
    `script-src ${list([...(veristar ? [TRACKER.origin] : []), ...GTAG.scriptOrigins])}`,
    `connect-src ${list([...(veristar ? [TRACKER.origin] : []), ...GTAG.connectOrigins])}`,
    `img-src ${list(GTAG.imgOrigins)}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

/**
 * Security headers on every response. `no-transform` keeps a proxy in front from rewriting pages or
 * injecting scripts the policy would block.
 */
export function securityHeaders(
  options: { readonly analytics?: boolean; readonly ga?: boolean } = {},
): MiddlewareHandler {
  const policy = contentSecurityPolicy(options);
  return async (c, next) => {
    await next();
    c.header("Content-Security-Policy", policy);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("Cross-Origin-Opener-Policy", "same-origin");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    c.header("X-Frame-Options", "DENY");
    c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
    const cache = c.res.headers.get("Cache-Control");
    if (cache === null) c.header("Cache-Control", "no-store, no-transform");
    else if (!cache.includes("no-transform")) c.header("Cache-Control", `${cache}, no-transform`);
  };
}

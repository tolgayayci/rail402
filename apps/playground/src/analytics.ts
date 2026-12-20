/**
 * Optional, privacy-first page analytics (Veristar): a pinned tracker release, loaded only when
 * `ANALYTICS_SITE_ID` is set. It sets no cookies, stores no IP addresses and sends nothing when the
 * browser signals Global Privacy Control. The browser runs the file only if it matches `integrity`, so
 * the gateway cannot change the code the page runs, and `data-domains` limits it to the Playground's
 * own host. Without a site id the page, its policy and the server are exactly as before.
 * Guide: https://docs.veristar.app
 */
export const TRACKER = Object.freeze({
  origin: "https://in.veristar.app",
  version: "1.4.0",
  integrity: "sha384-8bYExYW1FMGfNg5LETdGYFjtJPLfyY+gJQwWA0rL5xNM7Xl+3wK99GxSV3+siv/A",
});

/** The tag the server adds to the page's head; site id and host are validated configuration. */
export function trackerTag(siteId: string, publicUrl: string): string {
  const host = new URL(publicUrl).hostname;
  return (
    `<script defer src="${TRACKER.origin}/v/${TRACKER.version}/sdk.js" integrity="${TRACKER.integrity}" ` +
    `crossorigin="anonymous" data-website-id="${siteId}" data-domains="${host}"></script>`
  );
}

/**
 * Optional Google Analytics 4, loaded only when `GA_MEASUREMENT_ID` is set. The page loads Google's
 * `gtag.js` and a short same-origin file that starts it, so the policy still allows no inline script.
 * Unlike the tracker above, Google serves `gtag.js` unpinned and it sets first-party cookies.
 * Without a measurement id the page, its policy and the server are exactly as before.
 */
export const GTAG = Object.freeze({
  /** The script's origin; its events go to the Google origins below. */
  origin: "https://www.googletagmanager.com",
  configPath: "/gtag-config.js",
  /** The origins Google lists for a GA4 Content-Security-Policy. */
  scriptOrigins: ["https://*.googletagmanager.com"],
  connectOrigins: [
    "https://*.google-analytics.com",
    "https://*.analytics.google.com",
    "https://*.googletagmanager.com",
  ],
  imgOrigins: ["https://*.google-analytics.com", "https://*.googletagmanager.com"],
});

/** A GA4 measurement id: `G-` and upper-case letters and digits. */
export const MEASUREMENT_ID = /^G-[A-Z0-9]{4,20}$/;

/** The tags the server adds to the page's head: Google's loader, then the same-origin config file. */
export function gtagTags(measurementId: string): string {
  return (
    `<script async src="${GTAG.origin}/gtag/js?id=${measurementId}"></script>` +
    `<script src="${GTAG.configPath}"></script>`
  );
}

/** The same-origin file that queues GA4's start and configuration for `gtag.js`. */
export function gtagConfigScript(measurementId: string): string {
  return (
    "window.dataLayer = window.dataLayer || [];\n" +
    "function gtag() { window.dataLayer.push(arguments); }\n" +
    'gtag("js", new Date());\n' +
    `gtag("config", ${JSON.stringify(measurementId)});\n`
  );
}

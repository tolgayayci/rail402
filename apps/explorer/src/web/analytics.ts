/**
 * Optional, privacy-first page analytics (Veristar): a pinned tracker release, loaded only when
 * `EXPLORER_ANALYTICS_SITE_ID` is set. It sets no cookies, stores no IP addresses and sends nothing when
 * the browser signals Global Privacy Control. The browser runs the file only if it matches `integrity`,
 * so the gateway cannot change the code the pages run, and `data-domains` limits it to the Explorer's
 * own host. Without a site id the pages and their policy are exactly as before.
 * Guide: https://docs.veristar.app
 */
export const TRACKER = Object.freeze({
  origin: "https://in.veristar.app",
  version: "1.4.0",
  integrity: "sha384-8bYExYW1FMGfNg5LETdGYFjtJPLfyY+gJQwWA0rL5xNM7Xl+3wK99GxSV3+siv/A",
});

/**
 * What the page shell needs to render the analytics tags: the Veristar site id and the host it may
 * report from, and the Google Analytics 4 measurement id; each part is present only when it is on.
 */
export interface Analytics {
  readonly siteId?: string | undefined;
  readonly host: string;
  readonly gaMeasurementId?: string | undefined;
}

export const TRACKER_SRC = `${TRACKER.origin}/v/${TRACKER.version}/sdk.js`;

/**
 * Optional Google Analytics 4, loaded only when `EXPLORER_GA_MEASUREMENT_ID` is set. Pages load
 * Google's `gtag.js` and a short same-origin file that starts it, so the policy still allows no inline
 * script. Unlike the tracker above, Google serves `gtag.js` unpinned and it sets first-party cookies.
 * Without a measurement id the pages and their policy are exactly as before.
 */
export const GTAG = Object.freeze({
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

/** The same-origin file that queues GA4's start and configuration for `gtag.js`. */
export function gtagConfigScript(measurementId: string): string {
  return (
    "window.dataLayer = window.dataLayer || [];\n" +
    "function gtag() { window.dataLayer.push(arguments); }\n" +
    'gtag("js", new Date());\n' +
    `gtag("config", ${JSON.stringify(measurementId)});\n`
  );
}

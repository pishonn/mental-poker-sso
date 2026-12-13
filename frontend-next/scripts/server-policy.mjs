// FS-13 / FS-20: response policy of the local Vite servers (`vite` dev server
// and `vite preview`, which also serves the managed local demo and the e2e
// builds). Imported by vite.config.ts and by test/dependencies.test.ts.
//
//   * cors: false — no Access-Control-Allow-Origin for any origin: another
//     website open in the developer's browser cannot read responses of the
//     dev/preview server (GHSA-vg6x-rcgg-rjx6 class). The app itself is
//     same-origin and needs no CORS from these servers.
//   * frame protection — `frame-ancestors 'none'` and `X-Frame-Options: DENY`
//     as RESPONSE headers (a meta CSP cannot carry frame-ancestors). IPFS
//     gateways that cannot send them are covered by the app's own top-level
//     check (src/app/originIsolation.ts isFramed).
//   * Host/WebSocket origin checks are the patched Vite's own defaults
//     (>= 5.4.12: `server.allowedHosts`, HMR token); package.json pins 5.4.21.
export const FRAME_HEADERS = Object.freeze({
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer"
});

// "localhost": loopback only, and the origin registered in the demo realm
// (scripts/match-origin.mjs LOCAL_MATCH_ORIGIN).
export const SERVER_POLICY = Object.freeze({
  host: "localhost",
  strictPort: true,
  cors: false,
  headers: FRAME_HEADERS
});

export const PREVIEW_POLICY = Object.freeze({
  strictPort: true,
  cors: false,
  headers: FRAME_HEADERS
});

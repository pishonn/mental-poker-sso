export function createLiveBrowserRoutes(allowedOrigins) {
  const scopes = new WeakMap();

  async function install(context) {
    // Keep Playwright interception at one level for the entire context. Probes
    // choose a response without continuing or fulfilling the request themselves.
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (!allowedOrigins.has(url.origin) && !["blob:", "data:"].includes(url.protocol)) {
        await route.abort();
        return;
      }
      if (request.method() !== "POST") {
        await route.continue();
        return;
      }
      let page;
      try {
        page = request.frame().page();
      } catch {
        // Playwright may not have a frame for the first popup navigation.
      }
      const scope = scopes.get(page);
      const probe = scope?.probes.get(request.url());
      if (!probe) {
        await route.continue();
        return;
      }

      const complete = async () => {
        let response;
        try {
          response = await probe(request, (options) => route.fetch({ ...options, maxRedirects: 0, timeout: 10_000 }));
        } catch (error) {
          scope.failure ??= error;
          await route.abort();
          return;
        }
        if (response === undefined) await route.continue();
        else await route.fulfill(response);
      };
      const pending = complete().catch((error) => { scope.failure ??= error; });
      scope.pending.add(pending);
      try {
        await pending;
      } finally {
        scope.pending.delete(pending);
      }
    });
  }

  async function withProbes(page, probes, run, release) {
    if (scopes.has(page)) throw new Error("A browser probe is already active on this page");
    const scope = { probes: new Map(probes), pending: new Set(), failure: undefined };
    scopes.set(page, scope);
    let result;
    try {
      result = await run();
    } finally {
      // Stop dispatching new requests before releasing any held response.
      scopes.delete(page);
      release?.();
      await Promise.all(scope.pending);
    }
    if (scope.failure) throw scope.failure;
    return result;
  }

  return { install, withProbes };
}

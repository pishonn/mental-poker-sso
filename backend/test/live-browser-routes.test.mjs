import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveBrowserRoutes } from "./live-browser-routes.mjs";

const rpcUrl = "http://127.0.0.1:8545/";

async function setup() {
  const routes = createLiveBrowserRoutes(new Set([new URL(rpcUrl).origin]));
  let handler;
  await routes.install({
    route(pattern, callback) {
      assert.equal(pattern, "**/*");
      assert.equal(handler, undefined);
      handler = callback;
    }
  });
  return { ...routes, dispatch: handler };
}

function requestRoute(page, { url = rpcUrl, method = "POST", beforeFulfill } = {}) {
  const actions = [];
  const response = {};
  return {
    actions,
    response,
    request: () => ({
      url: () => url,
      method: () => method,
      frame() {
        if (!page) throw new Error("Frame not yet available");
        return { page: () => page };
      }
    }),
    async fetch(options) {
      actions.push(["fetch", options]);
      return response;
    },
    async fulfill(options) {
      actions.push(["fulfill", options]);
      await beforeFulfill?.();
    },
    async continue() { actions.push(["continue"]); },
    async abort() { actions.push(["abort"]); }
  };
}

test("one browser router applies probes only to the owning page's local POST", async () => {
  const { dispatch, withProbes } = await setup();
  const owner = {};
  const external = "https://outside.invalid/";
  const probed = requestRoute(owner);
  const otherPage = requestRoute({});
  const popupNavigation = requestRoute(undefined);
  const preflight = requestRoute(owner, { method: "OPTIONS" });
  const outside = requestRoute(owner, { url: external });
  const response = { status: 503 };
  const probe = async () => response;
  await withProbes(owner, [[rpcUrl, probe], [external, assert.fail]], async () => {
    await Promise.all([probed, otherPage, popupNavigation, preflight, outside].map(dispatch));
  });
  assert.deepEqual(probed.actions, [["fulfill", response]]);
  for (const request of [otherPage, popupNavigation, preflight]) {
    assert.deepEqual(request.actions, [["continue"]]);
  }
  assert.deepEqual(outside.actions, [["abort"]]);
});

test("scope cleanup releases and drains a held response without handling later requests twice", async () => {
  const { dispatch, withProbes } = await setup();
  const owner = {};
  const fetched = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fulfilling = Promise.withResolvers();
  const finishFulfill = Promise.withResolvers();
  const held = requestRoute(owner, {
    beforeFulfill() {
      fulfilling.resolve();
      return finishFulfill.promise;
    }
  });
  const probe = async (_, fetchResponse) => {
    const response = await fetchResponse({ postData: "local test data" });
    fetched.resolve();
    await release.promise;
    return { response };
  };
  let pending;
  let finished = false;
  const scope = withProbes(owner, [[rpcUrl, probe]], async () => {
    pending = dispatch(held);
    await fetched.promise;
  }, release.resolve).then(() => { finished = true; });
  try {
    await fulfilling.promise;
    const later = requestRoute(owner);
    await dispatch(later);
    assert.deepEqual(later.actions, [["continue"]]);
    assert.equal(finished, false);
  } finally {
    finishFulfill.resolve();
    await Promise.all([scope, pending]);
  }
  assert.deepEqual(held.actions, [
    ["fetch", { postData: "local test data", maxRedirects: 0, timeout: 10_000 }],
    ["fulfill", { response: held.response }]
  ]);
});

test("a failed browser probe aborts once and fails its scope without leaking to the next request", async () => {
  const { dispatch, withProbes } = await setup();
  const owner = {};
  const failed = requestRoute(owner);
  const failure = new Error("probe failed");
  await assert.rejects(withProbes(owner, [[rpcUrl, () => { throw failure; }]], () => dispatch(failed)), (error) => {
    return error === failure;
  });
  assert.deepEqual(failed.actions, [["abort"]]);
  const later = requestRoute(owner);
  await dispatch(later);
  assert.deepEqual(later.actions, [["continue"]]);
});

test("a failed route completion is reported without a second completion attempt", async () => {
  const { dispatch, withProbes } = await setup();
  const owner = {};
  const failure = new Error("route completion failed");
  const request = requestRoute(owner, { beforeFulfill() { throw failure; } });
  const response = { status: 503 };
  await assert.rejects(withProbes(owner, [[rpcUrl, () => response]], () => dispatch(request)), (error) => {
    return error === failure;
  });
  assert.deepEqual(request.actions, [["fulfill", response]]);
});

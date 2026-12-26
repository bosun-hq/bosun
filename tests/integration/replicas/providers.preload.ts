// Preloaded into API processes under test. The processes run the production entry point unchanged; only calls to
// outside providers (email, GitHub, Web Push) go to the test's stand-in.
const target = Bun.env.BOSUN_TEST_PROVIDERS;
if (!target) throw new Error("BOSUN_TEST_PROVIDERS is required");
const hosts = new Set(["api.resend.com", "github.com", "api.github.com", "push.example.test"]);
const realFetch = globalThis.fetch;
const routed = (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (!hosts.has(url.host)) return realFetch(input, init);
  return realFetch(target + url.pathname, new Request(request, { headers: { ...Object.fromEntries(request.headers), "x-test-host": url.host } }));
};
globalThis.fetch = Object.assign(routed, { preconnect: realFetch.preconnect });

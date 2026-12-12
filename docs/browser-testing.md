# Real WebKit navigation tests

## Run

Node 22+; the production script still has **zero runtime dependencies**. The existing
`npm test` / `node --test tests/*.test.mjs` needs neither npm installation nor network.
Browser tests live under `tests/browser/` so that glob cannot accidentally collect them.

On supported Linux/macOS hosts:

```sh
npm ci
npx --no-install playwright install --with-deps webkit
npm run test:browser -- --list  # discovery only; does not launch WebKit
npm run test:browser           # required real-navigation regression suite
npm run test:browser:risk      # separate, opt-in href-race evidence
```

`@playwright/test` and its engine packages are locked to 1.65.2 in the lockfile;
there is no custom runner, server, or Playwright configuration. CI runs the required
regression cases in an independent `webkit` job on Ubuntu, without retries or
expected-failure/skip annotations. Browser download/launch/test failures fail the job.
The existing Node/build job stays independent and does not install dependencies.

## What is real, and what is a fixture?

One shared helper fulfills main-frame navigation requests with small HTML fixtures
and aborts every other request. No request is forwarded to Google. It installs
`src/redirect.js` with the inventory from `config/google-domains.json` via a single
`page.addInitScript`, before author scripts. Only the domain placeholder is expanded;
settings, location, History APIs, form serialization and native activation are not mocked
or replaced by the fixture. The runtime itself now thinly wraps native `pushState` and
`replaceState`: the author call reaches the native method first with its receiver and
arguments, and only a successful canonical HTTPS `www.google.com` homepage write is
cleaned with the captured native `replaceState` (no recursive wrapper call). This is
not a mock History implementation. Before installing the runtime, the fixture saves
native method references for exception comparisons and deliberate wrapper bypass;
a real `history.replaceState` seeds state-preservation cases. Native entry observation
can immediately clean a cached write too, so failure tests compare against the settled
baseline and require failed calls to emit no additional entry-change event.
Post-load author writes are made by `page.evaluate`
after `page.goto` has loaded, without dispatching synthetic lifecycle or History events.
These tests exercise source behavior, not userscript metadata/manager injection policies.

The regression set checks:

- Same-origin raw URL cleanup preserves real `history.state`, document identity and
  history length, with exactly one document request and no reload.
- An initial canonical `https://www.google.com/?authuser=1&client=safari&...#...`
  becomes the plain homepage while retaining state and history length.
- After load, real author `pushState` and `replaceState` calls targeting `/`, `/webhp`
  or `/webhp/` with no nonblank `q` remove **all** parameters and the hash, including
  `authuser`, locale and unknown parameters. Immediate assertions before yielding
  catch the no-event writeback regression; two animation frames also check stability.
  State, document identity and the native undefined return survive; push adds exactly
  one entry, replace adds none, and neither emits `popstate`/`hashchange` nor makes
  another request (all request events, not just document requests, are checked).
- Those History wrappers leave search URLs, root/webhp nonblank `q` (including a
  later duplicate `q`), maps/service URLs, and homepage writes on regional or
  bare-apex Google origins byte-for-byte intact. This checks the post-write wrapper's
  scope, not the separate initial-document or link-cleaning rules.
- Cached-native, prototype and prototype-after-instance-overwrite calls exercise
  real `navigation.currententrychange`, not just wrapper execution. The pre-runtime
  observer sees the trusted dirty write event and one trusted clean replacement;
  both occur before the author call returns, with no synthetic lifecycle events,
  extra documents or requests. Search and service writes produce only their original
  event and retain their URLs. Navigation support is required by this WebKit suite,
  not skipped when absent. These tests do not prove cross-world wBlock behavior.
- Wrong receivers, missing arguments, cross-origin URLs and uncloneable state throw
  the same native error types as saved, unmocked methods. A URL coercion error keeps
  object identity. Failed calls do not change the URL, state, history length or document,
  and do not trigger cleanup or requests.
- A regional document causes one canonical navigation; back/forward proves the
  regional entry was replaced rather than retained.
- Capture-time link cleanup precedes a later author listener, while native navigation,
  back and forward remain functional.
- Pure-fragment links on homepage and search trigger native hashchange, scroll and
  a history entry, without another document request. Homepage address cleanup may
  subsequently remove the visible hash; the test does not mistake that for a reload.
- A real button activation submits GET: the intercepted request preserves duplicate
  `q`, Unicode, functional filters and submitter; tracking/client fields are absent.
  An author `new FormData(form)` inspection during submit remains unfiltered and
  controls remain enabled/unmodified. The first request uses the original regional
  action, followed by document-level canonicalization. This does **not** claim that
  the userscript reroutes form action before the first request.

`@risk` intentionally verifies the current limitation: a later page click listener can
rewrite a repaired href before native activation, sending an unclean regional request.
It is excluded from the required suite by an explicit grep, not silently skipped or
marked expected-to-fail. Run it separately; if the product fixes this limitation,
change this evidence test instead of treating its failure as a product regression.

## Limits and local verification

Discovery and syntax checks do not mean browser execution passed. iSH/Alpine on iOS
cannot reliably run the bundled desktop WebKit. Its shared workspace can also reject
npm bin symlinks (`EPERM`); for discovery there only:

```sh
npm ci --ignore-scripts --bin-links=false
node --check tests/browser/browser-navigation.spec.mjs
node node_modules/@playwright/test/cli.js test tests/browser --browser=webkit --grep-invert=@risk --list
```

Actual Playwright execution must be confirmed by a supported host or the PR CI job.
These tests do not assert BFCache hits/persistence, Google server behavior, DNS/TLS or
network latency. Classic History state contents are tested, but independent Navigation
API state, entry object identity and old-engine fallback are not browser-verified here.
Cleanup itself emits an additional native entry-change event. Desktop Playwright WebKit is not iOS Safari, wBlock, or a guarantee of
userscript document-start timing in those environments; device verification is separate.

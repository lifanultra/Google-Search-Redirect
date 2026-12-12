# Google Search Redirect

[English](README.md) | [简体中文](README.zh-CN.md)

A lightweight userscript for streamlined Google search navigation.

## Features

- Normalizes eligible Google search pages and cleans selected query parameters without reloading results solely for cleanup.
- Homepages (`/` or `/webhp`, without a non-empty `q`) become `https://www.google.com/` with **all** query parameters and fragments removed, including `authuser` and `client`. Canonical homepage cleanup also runs on page/history restoration and after page calls to `pushState` / `replaceState`, without reloading.
- Updates search links on demand and locally unwraps known Google result redirects, up to three layers.
- Preserves search settings, remaining query encoding, duplicate parameters, and fragments. Eligible GET forms are cleaned through native `formdata`.
- Provides per-tab, per-origin loop protection; does not download domain lists or upload search terms.

## Installation

Install or update using the same URL in a userscript manager that supports `document-start`:

[Install / update Google Search Redirect](https://raw.githubusercontent.com/lifanultra/Google-Search-Redirect/refs/heads/main/Google-Search-Redirect.js)

On iPhone Safari, grant the manager access to the relevant Google domains in extension settings. For wBlock, see the [setup guide](docs/wblock.md). Update the existing installation rather than enabling multiple copies.

## Settings

Edit `SETTINGS` near the top of the installed script:

| Setting | Default | Description |
|---|---|---|
| `cleanTracking` | `true` | Remove `utm_*` parameters |
| `cleanClient` | `true` | Remove `client`, `sourceid`, and `rls` |
| `cleanAddressBar` | `true` | Clean same-origin addresses without reloading, preserving history state |
| `fixLinkTypos` | `true` | Correct exact `google.con` and `www.google.con` hosts in observed search links |
| `directResultLinks` | `true` | Locally unwrap known Google result links |

Updates may overwrite local settings. Parameter cleanup does not guarantee faster searches. Removing `authuser` from the homepage removes that URL's explicit account selection; it does not sign out or change cookies. Search results retain account and other functional parameters.

With `cleanAddressBar` enabled, eligible documents retain thin `history.pushState` / `replaceState` wrappers and also observe native `navigation.currententrychange` where supported. Only plain canonical homepages are cleaned, without polling, reloading, or adding another history entry. Native events observe cached originals, prototype calls and same-document writes after wrapper replacement. Safari/iOS supports this API from 26.2; older engines retain the wrappers and lifecycle hooks. Disabling the setting installs neither wrappers nor the native listener.

Native observation is not proof of cross-world wBlock compatibility. Without that API, cached originals, replaced wrappers and isolated execution can still bypass observation; initially ineligible paths still exit. Cleanup preserves classic `history.state` contents, not complete transparency: its extra replacement emits a native entry-change event and can reset separate Navigation API state. Entry objects and state reference identity are not guaranteed.

## Releases

Releases use the `YYYY.MM.DD.HHmm` format (China Standard Time). The release workflow checks the generated script and tests, then publishes the script as a GitHub Release asset. Update `config/version.json` and regenerate the script for each code release. The installation URL follows `main` immediately, independently of Release workflow status.

## Compatibility and limitations

The script handles supported Google search hosts and paths. It does not modify other Google service hosts. Browser navigation, direct form submission, some AJAX searches, and long-press previews may bypass its listeners; POST forms and forms with target or submit-button overrides are conservatively skipped. WebKit may select a form request destination before `formdata` runs.

Userscripts cannot correct a hostname before Safari's first request or run on DNS and certificate error pages. For request-layer rules and Safari setup, see the [optional WebExtension documentation](extensions/safari/README.md). Implementation details and sources are available in the [research notes](docs/research.md) and [source list](docs/research-sources.json).

## Development and tests

Node.js **22+** is required. Script generation and Node tests need no installed dependencies. Real WebKit navigation tests use development-only Playwright; see [browser testing](docs/browser-testing.md).

```sh
npm run build
npm run check:generated
npm test
```

Edit `src/redirect.js` and `config/google-domains.json`; `scripts/build.mjs` generates `Google-Search-Redirect.js` offline. Run `node scripts/browser-fixture.mjs` to generate a WebKit DOM/FormData fixture. Automated tests do not replace testing on real Google pages, userscript managers, or signed Safari extensions.

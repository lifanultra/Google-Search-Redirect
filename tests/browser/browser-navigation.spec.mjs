import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

const template = readFileSync(new URL('../../src/redirect.js', import.meta.url), 'utf8');
const suffixes = JSON.parse(readFileSync(new URL('../../config/google-domains.json', import.meta.url), 'utf8'));
if (!template.includes('/* GOOGLE_SUFFIXES */')) throw Error('Missing domain inventory placeholder');
const runtime = template.replace('/* GOOGLE_SUFFIXES */', JSON.stringify(suffixes));
const origin = 'https://www.google.com';
const regional = 'https://www.google.de';
const state = { google: { retained: true }, index: 17 };

// One init script guarantees probe/state setup precedes the unmodified runtime.
// The fixture never replaces or mocks native window/location/History APIs.
// The runtime may thinly wrap History methods; saved native references provide baselines.
async function harness(page, { body = '', script = '', seedState = false, observeNavigation = false } = {}) {
    const requests = [];
    await page.route('**/*', async route => {
        const request = route.request();
        if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) {
            await route.abort();
            return;
        }
        requests.push({ url: request.url(), method: request.method(), body: request.postData() });
        await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta charset="utf-8"><title>Navigation fixture</title>
                <script>${script}</script></head><body>${body}</body></html>`,
        });
    });
    await page.addInitScript({ content: `
        window.__navigationProbe = {
            id: crypto.randomUUID(), readyState: document.readyState, historyLength: history.length,
            nativeHistory: { pushState: history.pushState, replaceState: history.replaceState },
            hashes: [], clicks: [], entryChanges: []
        };
        ${seedState ? `history.replaceState(${JSON.stringify(state)}, '', location.href);` : ''}
        ${observeNavigation ? `
            // Observe before the runtime listener: a native bypass must really
            // expose the dirty address, followed by the runtime's native cleanup.
            if (window.navigation?.addEventListener) {
                window.navigation.addEventListener('currententrychange', event => {
                    // Dispatch-time history.length can precede WebKit's back/forward
                    // list update. Assert committed length after the native call returns.
                    window.__navigationProbe.entryChanges.push({
                        type: event.type, trusted: event.isTrusted, navigationType: event.navigationType,
                        href: location.href, state: history.state,
                        readyState: document.readyState
                    });
                });
            }
        ` : ''}
        window.addEventListener('hashchange', event => {
            window.__navigationProbe.hashes.push(event.newURL);
        });
        ${runtime}
    ` });
    return requests;
}

// Playwright creates an isolated context per test. Wrong browser selection must fail.
test.beforeEach(async ({ page, browserName }) => {
    expect(browserName).toBe('webkit');
    page.__runtimeErrors = [];
    page.on('pageerror', error => page.__runtimeErrors.push(error.message));
});
test.afterEach(async ({ page }) => {
    expect(page.__runtimeErrors).toEqual([]);
});

test('same-origin cleanup retains real history.state without a reload', async ({ page }) => {
    const requests = await harness(page, { seedState: true });
    const input = `${origin}/search?q=C%2B%2B%20%E4%B8%AD%E6%96%87&q=a+b&x=%2f&utm_source=a&client=safari#top`;
    const clean = `${origin}/search?q=C%2B%2B%20%E4%B8%AD%E6%96%87&q=a+b&x=%2f#top`;
    await page.goto(input);
    await expect(page).toHaveURL(clean);
    const before = await page.evaluate(() => ({
        id: window.__navigationProbe.id,
        length: history.length,
        state: history.state,
        readyState: window.__navigationProbe.readyState,
    }));
    expect(before.state).toEqual(state);
    expect(before.length).toBe(await page.evaluate(() => window.__navigationProbe.historyLength));
    expect(before.readyState).toBe('loading');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await page.evaluate(() => ({ id: window.__navigationProbe.id, length: history.length, state: history.state })))
        .toEqual({ id: before.id, length: before.length, state });
    expect(requests).toEqual([{ url: input.split('#')[0], method: 'GET', body: null }]);
});

// Calls originate in the already-loaded page, not init scripts or synthetic events.
// Snapshot before yielding so lifecycle events cannot hide a missed History write.
async function authorHistoryWrite(page, method, url, nextState) {
    return page.evaluate(async ({ method, url, nextState }) => {
        const originalDocument = document;
        const snapshot = () => ({
            href: location.href, state: history.state, length: history.length,
            id: window.__navigationProbe.id, sameDocument: document === originalDocument,
        });
        const events = [];
        const onEvent = event => events.push(event.type);
        window.addEventListener('popstate', onEvent);
        window.addEventListener('hashchange', onEvent);
        const before = snapshot();
        const result = history[method](nextState, '', url);
        const immediate = snapshot();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const settled = snapshot();
        window.removeEventListener('popstate', onEvent);
        window.removeEventListener('hashchange', onEvent);
        return { before, immediate, settled, returnedUndefined: result === undefined, events };
    }, { method, url, nextState });
}

function expectHistoryWrite(observation, method, href, nextState) {
    const expected = {
        href, state: nextState,
        length: observation.before.length + (method === 'pushState' ? 1 : 0),
        id: observation.before.id, sameDocument: true,
    };
    expect(observation.returnedUndefined).toBe(true);
    expect(observation.immediate).toEqual(expected);
    expect(observation.settled).toEqual(expected);
    expect(observation.events).toEqual([]);
}

// These calls bypass the installed instance wrapper. A pre-runtime observer
// proves the native write reintroduces authuser before currententrychange cleanup.
async function nativeHistoryWrite(page, method, source, url, nextState) {
    return page.evaluate(async ({ method, source, url, nextState }) => {
        const probe = window.__navigationProbe;
        const native = probe.nativeHistory[method];
        const originalDocument = document;
        const snapshot = () => ({
            href: location.href, state: history.state, length: history.length,
            id: probe.id, sameDocument: document === originalDocument,
        });
        const wrapperInstalled = history[method] !== native;
        const prototypeIsNative = History.prototype[method] === native;
        const originalInstanceMethod = history[method];
        let instanceCalls = 0;
        if (source === 'prototype after instance overwrite') {
            history[method] = function (...args) {
                instanceCalls++;
                return native.apply(this, args);
            };
        }
        const events = [];
        const lifecycle = ['DOMContentLoaded', 'load', 'pageshow', 'popstate', 'hashchange'];
        const onEvent = event => events.push(event.type);
        for (const name of lifecycle) window.addEventListener(name, onEvent, true);
        probe.entryChanges.length = 0;
        const before = snapshot();
        const invoke = source === 'cached native' ? native : History.prototype[method];
        const result = invoke.call(history, nextState, '', url);
        const immediate = snapshot();
        const immediateEntries = probe.entryChanges.slice();
        // Yield only to verify stability, never to make the cleanup assertion pass.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const settled = snapshot();
        const settledEntries = probe.entryChanges.slice();
        for (const name of lifecycle) window.removeEventListener(name, onEvent, true);
        if (source === 'prototype after instance overwrite') history[method] = originalInstanceMethod;
        return {
            before, immediate, settled, returnedUndefined: result === undefined, events,
            wrapperInstalled, prototypeIsNative, instanceCalls, immediateEntries, settledEntries,
        };
    }, { method, source, url, nextState });
}

async function expectNavigationSupport(page) {
    // Playwright 1.65.2 WebKit must implement this feature: missing support is a
    // failure, not a skip or a silent fallback to wrappers/lifecycle listeners.
    expect(await page.evaluate(() => ({
        listener: typeof window.navigation?.addEventListener,
        currentEntryChange: !!window.navigation && 'oncurrententrychange' in window.navigation,
        readyState: document.readyState,
    }))).toEqual({ listener: 'function', currentEntryChange: true, readyState: 'complete' });
}

function expectNativeEntryChanges(observation, method, dirty, clean, nextState) {
    expect(observation.wrapperInstalled).toBe(true);
    expect(observation.prototypeIsNative).toBe(true);
    expect(observation.instanceCalls).toBe(0);
    const entry = (href, navigationType) => ({
        type: 'currententrychange', trusted: true, navigationType, href, state: nextState,
        readyState: 'complete',
    });
    const expected = [entry(dirty, method === 'pushState' ? 'push' : 'replace')];
    if (clean !== dirty) expected.push(entry(clean, 'replace'));
    // The first real event sees the dirty native write. Only an executing runtime
    // listener can produce the second, clean native replace event before return.
    expect(observation.immediateEntries).toEqual(expected);
    expect(observation.settledEntries).toEqual(expected);
    expectHistoryWrite(observation, method, clean, nextState);
}

for (const method of ['pushState', 'replaceState']) {
    for (const source of ['cached native', 'prototype', 'prototype after instance overwrite']) {
        test(`real currententrychange cleans post-load ${source} ${method} homepage writes`, async ({ page }) => {
            const allRequests = [];
            page.on('request', request => allRequests.push(request.url()));
            const requests = await harness(page, { observeNavigation: true });
            const start = `${origin}/`;
            await page.goto(start);
            await expectNavigationSupport(page);
            for (const path of ['/', '/webhp', '/webhp/']) {
                const input = `${path}?authuser=1&authuser=2&client=safari&hl=zh-CN&q=&q=%20&unknown=%2f#account`;
                const nextState = { source, method, path, nested: { retained: true }, index: 31 };
                const observation = await nativeHistoryWrite(page, method, source, input, nextState);
                expectNativeEntryChanges(observation, method, origin + input, `${origin}/`, nextState);
            }
            expect(requests).toEqual([{ url: start, method: 'GET', body: null }]);
            expect(allRequests).toEqual([start]);
        });

        test(`real currententrychange preserves post-load ${source} ${method} search and service writes`, async ({ page }) => {
            const allRequests = [];
            page.on('request', request => allRequests.push(request.url()));
            const requests = await harness(page, { observeNavigation: true });
            const start = `${origin}/search?q=scope`;
            await page.goto(start);
            await expectNavigationSupport(page);
            const paths = [
                '/search?q=C%2B%2B&q=a+b&authuser=1&client=safari&utm_source=page&x=%2f#results',
                '/?q=term&authuser=1&client=safari#results',
                '/?q=&q=%20&q=term&authuser=1&client=safari#results',
                '/webhp?q=term&authuser=1&client=safari#results',
                '/webhp/?q=term&authuser=1&client=safari#results',
                '/maps?authuser=1&client=safari&unknown=%2f#map',
                '/services?authuser=1&client=safari&unknown=%2f#service',
            ];
            for (const [index, path] of paths.entries()) {
                const nextState = { source, method, index, nested: { retained: true } };
                const observation = await nativeHistoryWrite(page, method, source, path, nextState);
                expectNativeEntryChanges(observation, method, origin + path, origin + path, nextState);
            }
            expect(requests).toEqual([{ url: start, method: 'GET', body: null }]);
            expect(allRequests).toEqual([start]);
        });
    }
}

test('initial canonical homepage address loses account, locale, all parameters and hash without reload', async ({ page }) => {
    const requests = await harness(page, { seedState: true });
    const input = `${origin}/?authuser=1&client=safari&hl=zh-CN&unknown=keep-no#account`;
    await page.goto(input);
    await expect(page).toHaveURL(`${origin}/`);
    expect(await page.evaluate(() => ({ state: history.state, unchangedLength: history.length === window.__navigationProbe.historyLength })))
        .toEqual({ state, unchangedLength: true });
    expect(requests).toEqual([{ url: input.split('#')[0], method: 'GET', body: null }]);
});

for (const method of ['pushState', 'replaceState']) {
    for (const path of ['/', '/webhp', '/webhp/']) {
        test(`post-load ${method} cleans canonical homepage ${path} synchronously without navigation`, async ({ page }) => {
            const allRequests = [];
            page.on('request', request => allRequests.push(request.url()));
            const requests = await harness(page);
            const start = `${origin}/`;
            await page.goto(start);
            expect(await page.evaluate(() => document.readyState)).toBe('complete');
            const blankQuery = path === '/' ? '' : '&q=&q=%20';
            const input = `${path}?authuser=1&client=safari&hl=zh-CN${blankQuery}&unknown=remove#account`;
            const nextState = { google: { retained: true }, method, path, index: 23 };
            const observation = await authorHistoryWrite(page, method, input, nextState);
            expectHistoryWrite(observation, method, `${origin}/`, nextState);
            expect(requests).toEqual([{ url: start, method: 'GET', body: null }]);
            expect(allRequests).toEqual([start]);
        });
    }
}

for (const method of ['pushState', 'replaceState']) {
    test(`post-load ${method} leaves search, root query searches and maps URLs byte-for-byte intact`, async ({ page }) => {
        const allRequests = [];
        page.on('request', request => allRequests.push(request.url()));
        const requests = await harness(page);
        const start = `${origin}/search?q=scope`;
        await page.goto(start);
        const paths = [
            '/search?q=C%2B%2B&q=a+b&authuser=1&client=safari&utm_source=page&x=%2f#results',
            '/?q=term&authuser=1&client=safari#results',
            '/?q=&q=%20&q=term&authuser=1&client=safari#results',
            '/webhp?q=term&authuser=1&client=safari#results',
            '/maps?authuser=1&client=safari&unknown=%2f#map',
        ];
        for (const [index, path] of paths.entries()) {
            const nextState = { method, index, nested: { intact: true } };
            expectHistoryWrite(await authorHistoryWrite(page, method, path, nextState), method, origin + path, nextState);
        }
        expect(requests).toEqual([{ url: start, method: 'GET', body: null }]);
        expect(allRequests).toEqual([start]);
    });

    // Each origin gets Playwright's fresh page/context. These cases test History
    // scope, not a cross-site navigation out of a rewritten regional homepage.
    for (const site of [regional, 'https://google.com']) {
        test(`post-load ${method} does not clean homepage writes outside canonical HTTPS www.google.com (${site})`, async ({ page }) => {
            const allRequests = [];
            page.on('request', request => allRequests.push(request.url()));
            const requests = await harness(page);
            const start = `${site}/maps`;
            await page.goto(start);
            const path = '/?authuser=1&client=safari&unknown=%2f#account';
            const nextState = { method, site };
            expectHistoryWrite(await authorHistoryWrite(page, method, path, nextState), method, site + path, nextState);
            expect(requests).toEqual([{ url: start, method: 'GET', body: null }]);
            expect(allRequests).toEqual([start]);
        });
    }

    test(`post-load ${method} retains native receiver, argument and throw semantics without cleanup on failure`, async ({ page }) => {
        const allRequests = [];
        page.on('request', request => allRequests.push(request.url()));
        const requests = await harness(page, { seedState: true });
        const start = `${origin}/search?q=throws`;
        await page.goto(start);
        const observation = await page.evaluate(method => {
            const originalDocument = document;
            // Exercise a real cached write first; the native entry observer may
            // already clean it. Failed calls below must change neither this baseline
            // nor emit another entry change, regardless of the observation path.
            window.__navigationProbe.nativeHistory.replaceState.call(
                history, history.state, '', '/?authuser=1&client=safari#untouched-on-failure',
            );
            const snapshot = () => ({ href: location.href, length: history.length, state: history.state });
            const before = snapshot();
            const entryEvents = [];
            const onEntry = event => entryEvents.push(event.navigationType);
            navigation.addEventListener('currententrychange', onEntry);
            const native = window.__navigationProbe.nativeHistory[method];
            const active = history[method];
            const failure = invoke => {
                try { invoke(); return { threw: false }; }
                catch (error) {
                    return { threw: true, name: error.name, domException: error instanceof DOMException, typeError: error instanceof TypeError };
                }
            };
            const cases = [
                ['receiver', fn => fn.call({}, { retained: true }, '', '/?authuser=1&client=safari')],
                ['missing arguments', fn => fn.call(history, { retained: true })],
                ['cross origin', fn => fn.call(history, { retained: true }, '', 'https://example.org/?authuser=1')],
                ['uncloneable state', fn => fn.call(history, { callback() {} }, '', '/?authuser=1&client=safari')],
            ];
            const results = cases.map(([label, invoke]) => ({
                label, native: failure(() => invoke(native)), actual: failure(() => invoke(active)), after: snapshot(),
            }));
            // A user-supplied URL coercion error must propagate as the same object.
            const sentinel = new Error('author URL conversion failed');
            let sameError = false;
            try { active.call(history, {}, '', { toString() { throw sentinel; } }); }
            catch (error) { sameError = error === sentinel; }
            navigation.removeEventListener('currententrychange', onEntry);
            return { before, results, sameError, entryEvents, after: snapshot(), sameDocument: document === originalDocument };
        }, method);
        const names = ['TypeError', 'TypeError', 'SecurityError', 'DataCloneError'];
        for (const [index, result] of observation.results.entries()) {
            expect(result.native.threw, result.label).toBe(true);
            expect(result.native.name, result.label).toBe(names[index]);
            expect(result.actual, result.label).toEqual(result.native);
            expect(result.after, result.label).toEqual(observation.before);
        }
        expect(observation.before.state).toEqual(state);
        expect(observation.sameError).toBe(true);
        expect(observation.entryEvents).toEqual([]);
        expect(observation.after).toEqual(observation.before);
        expect(observation.sameDocument).toBe(true);
        expect(requests).toEqual([{ url: start, method: 'GET', body: null }]);
        expect(allRequests).toEqual([start]);
    });
}

test('regional document replaces once with the main site, not an extra history entry', async ({ page }) => {
    const requests = await harness(page);
    const previous = `${origin}/before`;
    const input = `${regional}/search?q=region%20test&tbm=isch&utm_source=a&client=safari#results`;
    const target = `${origin}/search?q=region%20test&tbm=isch#results`;
    await page.goto(previous);
    await Promise.all([
        page.waitForURL(target),
        page.evaluate(url => location.assign(url), input),
    ]);
    expect(requests.map(request => request.url)).toEqual([
        previous, input.split('#')[0], target.split('#')[0],
    ]);
    await page.goBack();
    await expect(page).toHaveURL(previous);
    await page.goForward();
    await expect(page).toHaveURL(target);
    // The regional entry is absent on traversal; this does not assert BFCache use.
    expect(requests.filter(request => request.url === input.split('#')[0])).toHaveLength(1);
});

test('document-start link repair still permits native back and forward', async ({ page }) => {
    const start = `${origin}/search?q=first`;
    const target = `${origin}/search?q=second&hl=de`;
    const requests = await harness(page, {
        body: `<a id="next" href="${regional}/search?q=second&amp;hl=de&amp;utm_source=link">Next</a>`,
        // An author capture listener parsed later must see the early repair.
        script: `document.addEventListener('click', event => {
            const link = event.target.closest('a');
            if (link) sessionStorage.setItem('author-click', JSON.stringify({
                href: link.href, prevented: event.defaultPrevented
            }));
        }, true);`,
    });
    await page.goto(start);
    await Promise.all([page.waitForURL(target), page.locator('#next').click()]);
    expect(JSON.parse(await page.evaluate(() => sessionStorage.getItem('author-click'))))
        .toEqual({ href: target, prevented: false });
    expect(requests.map(request => request.url)).toEqual([start, target]);
    await page.goBack();
    await expect(page).toHaveURL(start);
    await page.goForward();
    await expect(page).toHaveURL(target);
});

for (const path of ['/', '/search?q=fragment']) {
    test(`fragment-only link activates natively without a document request (${path})`, async ({ page }) => {
        const requests = await harness(page, {
            body: '<a id="jump" href="#footer">Jump</a><div style="height:2200px"></div><h2 id="footer">Footer</h2>',
            script: `document.addEventListener('click', event => {
                if (event.target.id === 'jump') window.__navigationProbe.clicks.push({
                    raw: event.target.getAttribute('href'), prevented: event.defaultPrevented
                });
            });`,
        });
        await page.goto(origin + path);
        const before = await page.evaluate(() => ({ id: window.__navigationProbe.id, length: history.length }));
        await page.locator('#jump').click();
        await expect.poll(() => page.evaluate(() => window.__navigationProbe.hashes.length)).toBe(1);
        expect(await page.evaluate(() => window.__navigationProbe.hashes[0])).toBe(origin + path + '#footer');
        expect(await page.evaluate(() => window.__navigationProbe.clicks)).toEqual([{ raw: '#footer', prevented: false }]);
        await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(1000);
        expect(await page.locator('#jump').getAttribute('href')).toBe('#footer');
        expect(await page.evaluate(() => ({ id: window.__navigationProbe.id, length: history.length })))
            .toEqual({ id: before.id, length: before.length + 1 });
        expect(requests).toHaveLength(1);
        // Homepage lifecycle cleanup may remove the visible hash AFTER native scrolling.
    });
}

test('native GET submit sends the cleaned payload, duplicates and submitter to the original action', async ({ page }) => {
    const requests = await harness(page, {
        body: `<form id="search" method="get" action="${regional}/search?discard=action-query">
            <input name="q" value="中文 + &amp; C++">
            <input name="q" value="second"><input name="hl" value="zh-CN">
            <input name="tbs" value="qdr:w"><input name="utm_source" value="fixture">
            <input name="client" value="safari"><input name="sourceid" value="test">
            <input name="rls" value="test"><input disabled name="disabled" value="no">
            <button id="submit" name="btnK" value="Search" type="submit">Search</button>
        </form>`,
        script: `document.addEventListener('submit', event => {
            const form = event.target;
            const inspection = new FormData(form);
            sessionStorage.setItem('submit-inspection', JSON.stringify({
                action: form.action, method: form.method,
                tracking: inspection.get('utm_source'),
                controlValue: form.elements.utm_source.value,
                controlDisabled: form.elements.utm_source.disabled
            }));
        });`,
    });
    await page.goto(`${origin}/search?q=form`);
    await Promise.all([
        page.waitForURL(url => url.origin === origin && url.searchParams.get('q') === '中文 + & C++'),
        page.locator('#submit').click(),
    ]);
    expect(requests).toHaveLength(3); // initial, native regional GET, canonical replace
    const submitted = requests[1];
    const url = new URL(submitted.url);
    expect(submitted.method).toBe('GET');
    expect(submitted.body).toBeNull();
    expect(url.origin + url.pathname).toBe(`${regional}/search`);
    expect([...url.searchParams]).toEqual([
        ['q', '中文 + & C++'], ['q', 'second'], ['hl', 'zh-CN'], ['tbs', 'qdr:w'], ['btnK', 'Search'],
    ]);
    expect(new URL(requests[2].url).search).toBe(url.search);
    expect(JSON.parse(await page.evaluate(() => sessionStorage.getItem('submit-inspection')))).toEqual({
        action: `${regional}/search?discard=action-query`, method: 'get',
        tracking: 'fixture', controlValue: 'fixture', controlDisabled: false,
    });
});

// Opt-in evidence of a limitation, NOT a skipped or expected-failure correctness test.
// A later author listener can beat our capture-time href repair before native activation.
test('@risk later page click handler can overwrite the repaired href', async ({ page }) => {
    const early = `${origin}/search?q=early`;
    const late = `${regional}/search?q=late&utm_source=page`;
    const requests = await harness(page, {
        body: `<a id="race" href="${regional}/search?q=early&amp;utm_source=link">Race</a>`,
        script: `document.addEventListener('click', event => {
            const link = event.target.closest('a');
            if (!link) return;
            sessionStorage.setItem('race-early', link.href);
            link.href = ${JSON.stringify(late)};
        });`,
    });
    await page.goto(`${origin}/search?q=race`);
    await Promise.all([
        page.waitForURL(`${origin}/search?q=late`),
        page.locator('#race').click(),
    ]);
    expect(await page.evaluate(() => sessionStorage.getItem('race-early'))).toBe(early);
    expect(requests[1].url).toBe(late); // the unclean regional request really happened
    expect(requests[2].url).toBe(`${origin}/search?q=late`);
});

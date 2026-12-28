/* global after, before, beforeEach, describe, it, process */

// Run against a source server with npx mocha --no-config tests/e2e/spec/stylesheet-loader.e2e.spec.js.
import assert from 'node:assert/strict';
import { Builder } from 'selenium-webdriver';
import { Options, ServiceBuilder } from 'selenium-webdriver/chrome.js';
import paths from '../paths.js';

const appUrl = process.env.KIWIX_TEST_URL || 'http://127.0.0.1:8080/www/index.html';
const rayCharles = Array.from({ length: 15 }, (_, index) =>
    paths.rayCharlesBaseFile.replace(/zimaa$/, 'zima' + String.fromCharCode(97 + index)));

const red = 'body { color: rgb(201, 0, 0); }';
const blue = 'body { color: rgb(0, 0, 201); }';

// Runs in the browser. Stub archive I/O and resource application at the module boundary,
// leaving the application's article navigation, stylesheet loader and completion UI in use.
async function installFaults () {
    const { default: { ZIMArchive } } = await import('./js/lib/zimArchive.js');
    const { default: uiUtil } = await import('./js/lib/uiUtil.js');
    const lookup = ZIMArchive.prototype.getDirEntryByPath;
    const read = ZIMArchive.prototype.readUtf8File;
    const insert = uiUtil.replaceCSSLinkWithInlineCSS;
    const transform = uiUtil.resolveCSSResources;
    const spinnerDisplay = uiUtil.spinnerDisplay;
    const fixture = {
        plans: [],
        pending: {},
        archives: [],
        lookups: [],
        inserted: [],
        errors: [],
        warnings: [],
        completions: 0
    };
    window.loaderFixture = fixture;

    for (const level of ['error', 'warn']) {
        const log = console[level];
        console[level] = (...args) => {
            fixture[level === 'error' ? 'errors' : 'warnings'].push(args.map(String).join(' '));
            log.apply(console, args);
        };
    }

    fixture.resolve = (key, css) => {
        const [namespace, url] = key.split('/');
        fixture.pending[key].resolve({
            namespace,
            url,
            getMimetype: () => 'text/css',
            readData: () => Promise.resolve(new TextEncoder().encode(css))
        });
    };

    ZIMArchive.prototype.getDirEntryByPath = function (key) {
        if (!key.startsWith('-/loader-test-')) return lookup.call(this, key);
        fixture.lookups.push(key);
        return new Promise((resolve, reject) => { fixture.pending[key] = { resolve, reject }; });
    };

    ZIMArchive.prototype.readUtf8File = function (entry, callback) {
        if (!/text\/html/i.test(entry.getMimetype()) || !fixture.plans.length) {
            return read.call(this, entry, callback);
        }
        const { name, keys, cache } = fixture.plans.shift();
        fixture.heading = name;
        fixture.completions = 0;
        fixture.archives.push(this);
        for (const [key, value] of Object.entries(cache || {})) this.cssCache.set(key, value);
        const links = keys.map(key => '<link rel="stylesheet" data-kiwixurl="' + key + '">').join('');
        return Promise.resolve().then(() => callback(entry,
            '<html><head>' + links + '</head><body><h1>' + name + '</h1></body></html>'));
    };

    uiUtil.replaceCSSLinkWithInlineCSS = (link, css) => {
        const key = link.getAttribute('data-kiwixurl');
        if (key?.startsWith('-/loader-test-')) fixture.inserted.push(key);
        if (key === fixture.throwInsert) throw new Error('Injected insertion failure');
        return insert(link, css);
    };

    uiUtil.resolveCSSResources = (css, key, archive) => {
        if (key === fixture.rejectTransform) return Promise.reject(new Error('Injected transform rejection'));
        return transform(css, key, archive);
    };

    uiUtil.spinnerDisplay = (show, ...args) => {
        const doc = document.getElementById('articleContent').contentDocument;
        if (!show && fixture.heading && doc?.querySelector('h1')?.textContent === fixture.heading) {
            fixture.completions++;
        }
        return spinnerDisplay(show, ...args);
    };
}

describe('Restricted stylesheet loader', function () {
    this.timeout(30000);
    let driver;
    const first = '-/loader-test-first.css';
    const second = '-/loader-test-second.css';

    before(async function () {
        const options = new Options().addArguments('--headless=new', '--window-size=1440,900');
        const builder = new Builder().forBrowser('chrome').setChromeOptions(options);
        if (process.env.KIWIX_CHROMEDRIVER) {
            builder.setChromeService(new ServiceBuilder(process.env.KIWIX_CHROMEDRIVER));
        }
        driver = await builder.build();
    });

    after(async function () {
        if (driver) await driver.quit();
    });

    beforeEach(async function () {
        await driver.get(appUrl);
        await driver.executeScript(() => {
            localStorage.setItem('kiwixjs-contentInjectionMode', 'jquery');
            localStorage.setItem('kiwixjs-defaultModeChangeAlertDisplayed', 'true');
            localStorage.setItem('kiwixjs-assetsCache', 'true');
        });
        await driver.navigate().refresh();
        await driver.wait(() => driver.executeScript(() => typeof window.setLocalArchiveFromFileSelect === 'function'), 8000);
        await driver.executeScript(installFaults);
    });

    async function plan (name, keys, cache) {
        await driver.executeScript((name, keys, cache) => window.loaderFixture.plans.push({ name, keys, cache }),
            name, keys, cache || {});
    }

    async function open (files = rayCharles) {
        // Selecting files through a browser FileList also works when the native picker API is enabled.
        await driver.executeScript(async sources => {
            const transfer = new DataTransfer();
            for (const source of sources) {
                const url = new URL(source, location.origin);
                const response = await fetch(url);
                if (!response.ok) throw new Error('Could not load fixture ' + source);
                transfer.items.add(new File([await response.blob()], url.pathname.split('/').pop()));
            }
            document.getElementById('archiveFiles').files = transfer.files;
            window.setLocalArchiveFromFileSelect();
        }, files.map(file => '/tests/zims/' + file.replace(/\\/g, '/').split('/tests/zims/')[1]));
    }

    function snapshot () {
        return driver.executeScript(() => {
            const fixture = window.loaderFixture;
            const frame = document.getElementById('articleContent');
            const doc = frame.contentDocument;
            return {
                heading: doc?.querySelector('h1')?.textContent,
                visible: frame.getBoundingClientRect().height > 0,
                color: doc?.body ? doc.defaultView.getComputedStyle(doc.body).color : null,
                caching: getComputedStyle(document.getElementById('cachingAssets')).display !== 'none',
                completions: fixture.completions,
                inserted: fixture.inserted,
                lookups: fixture.lookups,
                errors: fixture.errors,
                warnings: fixture.warnings
            };
        });
    }

    async function waitFor (predicate, description) {
        return driver.wait(async () => {
            const state = await snapshot();
            return predicate(state) && state;
        }, 8000, description);
    }

    async function completed (heading, count) {
        const state = await waitFor(s => s.heading === heading && s.visible && !s.caching && s.completions >= count,
            heading + ' should finish rendering');
        assert.equal(state.completions, count);
        return state;
    }

    async function settle (key, action, css = red) {
        await driver.executeAsyncScript((key, action, css, done) => {
            const fixture = window.loaderFixture;
            if (action === 'success') fixture.resolve(key, css);
            else if (action === 'missing') fixture.pending[key].resolve(null);
            else fixture.pending[key].reject(new Error('Injected lookup rejection'));
            setTimeout(done, 0);
        }, key, action, css);
    }

    async function expectPending (heading, key) {
        const state = await waitFor(s => s.heading === heading && s.lookups.includes(key),
            heading + ' should begin lookup of ' + key);
        assert.equal(state.completions, 0);
        assert.equal(state.caching, true);
    }

    for (const action of ['success', 'reject']) {
        it('ignores a stale lookup ' + action + ' after switching archives', async function () {
            await plan('Old archive', [first]);
            await open();
            await expectPending('Old archive', first);
            await plan('New archive', [second]);
            await open([paths.gutenbergRoBaseFile]);
            await expectPending('New archive', second);
            await settle(first, action);
            const state = await snapshot();
            assert.equal(state.caching, true);
            assert.equal(state.completions, 0);
            assert.deepEqual(state.inserted, []);
            assert.ok(!state.errors.some(message => message.includes('Injected lookup rejection')));
            await settle(second, 'success', blue);
            assert.equal((await completed('New archive', 1)).color, 'rgb(0, 0, 201)');
            assert.deepEqual(await driver.executeScript(key =>
                window.loaderFixture.archives.map(archive => archive.cssCache.has(key)), first), [false, false]);
        });
    }

    it('ignores an old lookup when the same archive replaces its iframe document', async function () {
        await plan('Old document', [first]);
        await open();
        await expectPending('Old document', first);
        await plan('New document', [second]);
        await driver.executeScript(() => {
            const fixture = window.loaderFixture;
            fixture.oldDocument = document.getElementById('articleContent').contentDocument;
            window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
        });
        await expectPending('New document', second);
        assert.ok(await driver.executeScript(() =>
            window.loaderFixture.oldDocument !== document.getElementById('articleContent').contentDocument &&
            window.loaderFixture.archives[0] === window.loaderFixture.archives[1]));
        await settle(first, 'success');
        assert.deepEqual((await snapshot()).inserted, []);
        await settle(second, 'success', blue);
        assert.equal((await completed('New document', 1)).color, 'rgb(0, 0, 201)');
    });

    it('completes when a stylesheet URL has malformed percent encoding', async function () {
        await plan('Malformed URL', [first + '%ZZ']);
        await open();
        const state = await completed('Malformed URL', 1);
        assert.deepEqual(state.lookups, []);
        assert.ok(state.errors.some(message => message.includes('URIError')));
    });

    it('completes when cached stylesheet insertion throws', async function () {
        await plan('Cached failure', [first], { [first]: red });
        await driver.executeScript(key => { window.loaderFixture.throwInsert = key; }, first);
        await open();
        const state = await completed('Cached failure', 1);
        assert.deepEqual(state.lookups, []);
        assert.deepEqual(state.inserted, [first]);
        assert.ok(state.errors.some(message => message.includes('Injected insertion failure')));
    });

    it('completes and negatively caches a missing directory entry', async function () {
        await plan('Missing entry', [first]);
        await open();
        await expectPending('Missing entry', first);
        await settle(first, 'missing');
        const state = await completed('Missing entry', 1);
        assert.deepEqual(state.inserted, []);
        assert.equal(await driver.executeScript(key =>
            window.loaderFixture.archives[0].cssCache.get(key), first), '');
    });

    it('applies the original stylesheet when transformation rejects', async function () {
        await plan('Transform rejection', [first]);
        await driver.executeScript(key => { window.loaderFixture.rejectTransform = key; }, first);
        await open();
        await expectPending('Transform rejection', first);
        await settle(first, 'success');
        const state = await completed('Transform rejection', 1);
        assert.equal(state.color, 'rgb(201, 0, 0)');
        assert.ok(state.warnings.some(message => message.includes('Injected transform rejection')));
    });

    it('renders an article with no stylesheet links', async function () {
        await plan('No links', []);
        await open();
        const state = await completed('No links', 1);
        assert.deepEqual(state.lookups, []);
        assert.deepEqual(state.inserted, []);
    });

    it('waits for every resource when lookups complete in reverse order', async function () {
        await plan('Reversed order', [first, second]);
        await open();
        await expectPending('Reversed order', second);
        await settle(second, 'success', blue);
        const partial = await snapshot();
        assert.deepEqual(partial.inserted, [second]);
        assert.equal(partial.completions, 0);
        assert.equal(partial.caching, true);
        await settle(first, 'success');
        const state = await completed('Reversed order', 1);
        assert.deepEqual(state.inserted, [second, first]);
        assert.equal(state.color, 'rgb(0, 0, 201)');
    });

    it('completes once after a cache hit, a rejection and a successful resource', async function () {
        const last = '-/loader-test-last.css';
        await plan('Mixed completion', [first, second, last], { [first]: red });
        await open();
        await expectPending('Mixed completion', last);
        await settle(second, 'reject');
        const partial = await snapshot();
        assert.equal(partial.completions, 0);
        assert.deepEqual(partial.inserted, [first]);
        await settle(last, 'success', blue);
        const state = await completed('Mixed completion', 1);
        assert.deepEqual(state.inserted, [first, last]);
        assert.deepEqual(state.lookups, [second, last]);
        assert.equal(state.color, 'rgb(0, 0, 201)');
    });
});

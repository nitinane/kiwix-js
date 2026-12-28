import { strict as assert } from 'node:assert';
import { Buffer } from 'node:buffer';
import uiUtil from '../../../www/js/lib/uiUtil.js';

/* global describe, it, before, after */

describe('CSS resource path resolution', function () {
    it('resolves a relative image from a legacy Wikimedia stylesheet', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('../../I/s/Sound-icon.svg', '-/s/style.css'),
            'I/s/Sound-icon.svg'
        );
    });

    it('resolves a relative font path', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('../fonts/custom.woff2', 'C/assets/css/main.css'),
            'C/assets/fonts/custom.woff2'
        );
    });

    it('resolves an image in the same directory', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('logo.png', 'C/styles/main.css'),
            'C/styles/logo.png'
        );
    });

    it('resolves nested relative paths', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('../../images/icon.png', 'C/site/assets/css/main.css'),
            'C/site/images/icon.png'
        );
    });

    it('ignores embedded data URLs', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('data:image/png;base64,AAAA', 'C/style.css'),
            null
        );
    });

    it('ignores external URLs', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('https://example.com/logo.png', 'C/style.css'),
            null
        );
    });

    it('ignores blob URLs', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('blob:http://localhost/example', 'C/style.css'),
            null
        );
    });

    it('ignores fragment-only references', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('#gradient', 'C/style.css'),
            null
        );
    });

    it('ignores empty references', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('   ', 'C/style.css'),
            null
        );
    });

    it('handles malformed percent encoding without throwing', function () {
        assert.equal(
            uiUtil.resolveCSSResourcePath('../images/%ZZ.png', 'C/styles/main.css'),
            null
        );
    });
});

describe('CSS resource retrieval', function () {
    it('skips an empty resource path without querying the archive', async function () {
        let queried = false;

        const archive = {
            getDirEntryByPath: async function () {
                queried = true;
                return null;
            }
        };

        const result = await uiUtil.getCSSResourceDataURI(archive, '');

        assert.equal(result, null);
        assert.equal(queried, false);
    });

    it('handles a missing archive entry', async function () {
        const archive = {
            getDirEntryByPath: async function () {
                return null;
            }
        };

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'I/s/missing.png'
        );

        assert.equal(result, null);
    });

    it('skips unsupported MIME types without reading their contents', async function () {
        let read = false;

        const archive = {
            getDirEntryByPath: async function () {
                return {
                    getMimetype: () => 'text/html',
                    readData: async function () {
                        read = true;
                        return new Uint8Array([1]);
                    }
                };
            }
        };

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'C/article.html'
        );

        assert.equal(result, null);
        assert.equal(read, false);
    });

    it('handles archive lookup failures', async function () {
        const archive = {
            getDirEntryByPath: async function () {
                throw new Error('Archive lookup failed');
            }
        };

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'I/s/icon.svg'
        );

        assert.equal(result, null);
    });

    it('handles binary read failures', async function () {
        const archive = {
            getDirEntryByPath: async function () {
                return {
                    getMimetype: () => 'image/png',
                    readData: async function () {
                        throw new Error('Unable to read resource');
                    }
                };
            }
        };

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'I/s/icon.png'
        );

        assert.equal(result, null);
    });

    it('handles empty binary resources', async function () {
        const archive = {
            getDirEntryByPath: async function () {
                return {
                    getMimetype: () => 'font/woff2',
                    readData: async () => new Uint8Array(0)
                };
            }
        };

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'C/fonts/empty.woff2'
        );

        assert.equal(result, null);
    });
});

describe('Successful CSS resource conversion', function () {
    const originalFileReader = globalThis.FileReader;

    before(function () {
        if (!originalFileReader) {
            globalThis.FileReader = class {
                async readAsDataURL (blob) {
                    const bytes = await blob.arrayBuffer();
                    const encoded = Buffer.from(bytes).toString('base64');

                    this.result = 'data:' + blob.type + ';base64,' + encoded;
                    this.onloadend();
                }
            };
        }
    });

    after(function () {
        if (!originalFileReader) {
            delete globalThis.FileReader;
        }
    });

    function createArchive (mimeType, content) {
        return {
            getDirEntryByPath: async function () {
                return {
                    getMimetype: () => mimeType,
                    readData: async () => content
                };
            }
        };
    }

    it('replaces relative image URLs with data URIs', async function () {
        const archive = createArchive(
            'image/png', new Uint8Array([1, 2, 3])
        );

        const css = '.icon { background: url("../images/icon.png"); }';

        const result = await uiUtil.resolveCSSResources(
            css, 'C/styles/main.css', archive
        );

        assert.equal(
            result,
            '.icon { background: url("data:image/png;base64,AQID"); }'
        );
    });

    it('replaces relative font URLs', async function () {
        const archive = createArchive(
            'font/woff2', new Uint8Array([4, 5, 6])
        );

        const css = '@font-face { src: url(../fonts/custom.woff2); }';

        const result = await uiUtil.resolveCSSResources(
            css, 'C/styles/main.css', archive
        );

        assert.equal(
            result,
            '@font-face { src: url("data:font/woff2;base64,BAUG"); }'
        );
    });

    it('reads duplicate resources only once', async function () {
        let lookups = 0;

        const archive = {
            getDirEntryByPath: async function () {
                lookups++;

                return {
                    getMimetype: () => 'image/png',
                    readData: async () => new Uint8Array([1, 2, 3])
                };
            }
        };

        const css = '.a { background: url(icon.png); } ' +
            '.b { background: url("./icon.png"); }';

        const result = await uiUtil.resolveCSSResources(
            css, 'C/styles/main.css', archive
        );

        assert.equal(lookups, 1);
        assert.equal(result.split('data:image/png;base64,AQID').length - 1, 2);
    });

    it('preserves missing resource references', async function () {
        const archive = {
            getDirEntryByPath: async () => null
        };

        const css = '.icon { background: url("missing.png"); }';

        const result = await uiUtil.resolveCSSResources(
            css, 'C/styles/main.css', archive
        );

        assert.equal(result, css);
    });

    it('preserves embedded and external URLs without archive lookups', async function () {
        let lookups = 0;

        const archive = {
            getDirEntryByPath: async function () {
                lookups++;
                return null;
            }
        };

        const css = '.a { background: url("data:image/png;base64,AQID"); } ' +
            '.b { background: url("https://example.com/icon.png"); }';

        const result = await uiUtil.resolveCSSResources(
            css, 'C/styles/main.css', archive
        );

        assert.equal(result, css);
        assert.equal(lookups, 0);
    });

    it('preserves CSS comments and quoted text', async function () {
        const archive = createArchive(
            'image/png', new Uint8Array([1, 2, 3])
        );

        const css = '/* url(icon.png) */ .a::before { content: "url(icon.png)"; }';

        const result = await uiUtil.resolveCSSResources(
            css, 'C/styles/main.css', archive
        );

        assert.equal(result, css);
    });

    it('preserves SVG resource fragments', async function () {
        const archive = createArchive(
            'image/svg+xml', new Uint8Array([1, 2, 3])
        );

        const css = '.icon { background: url("icons.svg#search"); }';

        const result = await uiUtil.resolveCSSResources(
            css, 'C/styles/main.css', archive
        );

        assert.equal(
            result,
            '.icon { background: url("data:image/svg+xml;base64,AQID#search"); }'
        );
    });

    it('resolves the legacy Wikimedia sound icon using its archive key', async function () {
        let requestedPath;

        const archive = {
            getDirEntryByPath: async function (path) {
                requestedPath = path;

                return {
                    getMimetype: () => 'image/svg+xml',
                    readData: async () => new Uint8Array([1, 2, 3])
                };
            }
        };

        const css = 'div.listenlist { background: url("../../I/s/Sound-icon.svg"); }';

        const result = await uiUtil.resolveCSSResources(
            css, '-/s/style.css', archive
        );

        assert.equal(requestedPath, 'I/s/Sound-icon.svg');
        assert.ok(result.includes('data:image/svg+xml;base64,AQID'));
    });

    it('converts image bytes into a data URI', async function () {
        const archive = createArchive(
            'image/png', new Uint8Array([1, 2, 3])
        );

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'I/s/icon.png'
        );

        assert.equal(result, 'data:image/png;base64,AQID');
    });

    it('converts font bytes into a data URI', async function () {
        const archive = createArchive(
            'font/woff2', new Uint8Array([4, 5, 6])
        );

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'C/fonts/custom.woff2'
        );

        assert.equal(result, 'data:font/woff2;base64,BAUG');
    });

    it('preserves UTF-8 SVG content during conversion', async function () {
        const svg = '<svg><text>café</text></svg>';
        const archive = createArchive(
            'image/svg+xml', new TextEncoder().encode(svg)
        );

        const result = await uiUtil.getCSSResourceDataURI(
            archive, 'I/s/Sound-icon.svg'
        );

        assert.equal(
            result,
            'data:image/svg+xml;base64,' +
                Buffer.from(svg).toString('base64')
        );
    });
});
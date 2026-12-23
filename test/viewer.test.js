const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { renderViewer } = require('../server/viewer');

const template = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const state = { cameras: ['A', 'B'], deviceNames: { A: 'Front', B: 'Side' }, login: { status: 'ok' } };
const snapshot = { jpeg: Buffer.from('cached'), capturedAt: '2026-01-01T00:00:00.000Z' };

test('the initial HTML contains the visible saved image before scripts run', () => {
    const html = renderViewer(template, state, undefined, sn => {
        assert.equal(sn, 'A');
        return snapshot;
    });
    const img = html.match(/<img id="camera-snapshot"[^>]+>/)[0];
    assert.ok(img.includes(`src="data:image/jpeg;base64,${snapshot.jpeg.toString('base64')}"`));
    assert.ok(img.includes(`data-time="${Date.parse(snapshot.capturedAt)}"`));
    assert.doesNotMatch(img, /hidden/);
    assert.match(html, /id="camera-name"[^>]+hidden/);
    assert.doesNotMatch(html, /No snapshot yet/);
});

test('only the selected authorized camera is read', () => {
    for (const [value, expected] of [['B', 'B'], ['UNKNOWN', 'A'], ['../x', 'A']]) {
        const reads = [];
        renderViewer(template, state, `other=123; eufyWebClientLastDevice=${value}; test=xyz`, sn => {
            reads.push(sn);
            return snapshot;
        });
        assert.deepEqual(reads, [expected]);
    }
});

test('logged out and empty caches never embed an image', () => {
    const loggedOut = renderViewer(template, null, '', () => assert.fail('unexpected cache read'));
    const missing = renderViewer(template, state, '', () => null);
    for (const html of [loggedOut, missing]) {
        assert.doesNotMatch(html, /data:image/);
        assert.match(html, /id="camera-snapshot"[^>]+hidden/);
    }
});

test('camera names cannot close the embedded JSON script', () => {
    const input = { ...state, deviceNames: { A: '</script><img src=x>$&' } };
    const html = renderViewer(template, input, '', () => null);
    const data = html.match(/id="viewer-state">(.+?)<\/script>/)[1];
    assert.doesNotMatch(data, /</);
    assert.deepEqual(JSON.parse(data), input);
});

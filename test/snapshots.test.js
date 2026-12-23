const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate } = require('node:timers/promises');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eufy-snapshots-'));
process.env.DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
const utils = require('../server/utils');
const { createSnapshotService } = require('../server/snapshots');

function setup(t, cameras) {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const devices = new Map();
    const stationSnByDevice = new Map();
    for (const [sn, snapshotLive] of Object.entries(cameras)) {
        devices.set(sn, { camera: () => ({ snapshotLive }) });
        stationSnByDevice.set(sn, 'BASE');
    }
    const context = { devices, stationSnByDevice, isConnected: () => true, getStreamingDevice: () => context.streaming };
    const service = createSnapshotService(context);
    t.after(service.stop);
    return { service, context };
}

test('captures on login and every three minutes without viewers, then stops', async t => {
    const camera = t.mock.fn(async () => ({ jpeg: Buffer.from('new') }));
    const { service, context } = setup(t, { CAM1: camera, SENSOR: undefined });
    service.start();
    await setImmediate();
    assert.equal(camera.mock.callCount(), 1);
    assert.equal(utils.loadSnapshotFromDisk('CAM1').toString(), 'new');
    assert.ok(utils.loadSnapshotDatetime('CAM1'));
    t.mock.timers.tick(179_999);
    assert.equal(camera.mock.callCount(), 1);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(camera.mock.callCount(), 2);
    const device = context.devices.get('CAM1');
    context.devices.delete('CAM1');
    t.mock.timers.tick(180_000);
    assert.equal(camera.mock.callCount(), 2);
    service.stop();
    context.devices.set('CAM1', device);
    t.mock.timers.tick(180_000);
    assert.equal(camera.mock.callCount(), 2);
});

test('shares pending captures and prioritizes the selected camera at a busy station', async t => {
    const order = [];
    const first = Promise.withResolvers();
    const { service } = setup(t, {
        A: () => { order.push('A'); return first.promise; },
        B: () => { order.push('B'); return { jpeg: Buffer.from('b') }; },
        C: () => { order.push('C'); return { jpeg: Buffer.from('c') }; }
    });
    service.start();
    const viewer = service.capture('A');
    const selected = service.capture('C');
    assert.deepEqual(order, ['A']);
    first.resolve({ jpeg: Buffer.from('a') });
    assert.equal((await viewer).jpeg.toString(), 'a');
    assert.equal((await selected).jpeg.toString(), 'c');
    await setImmediate();
    assert.deepEqual(order, ['A', 'C', 'B']);
});

test('failed, retained and older frames leave the most recent good image intact', async t => {
    const { service } = setup(t, {
        CAM2: async () => ({ jpeg: Buffer.from('event'), retained: true }),
        CAM3: async () => { throw new Error('offline'); }
    });
    const time = new Date().toISOString();
    for (const sn of ['CAM2', 'CAM3']) utils.saveSnapshot(sn, Buffer.from('good'), time);
    await service.capture('CAM2');
    await assert.rejects(service.capture('CAM3'), /offline/);
    assert.equal(utils.saveSnapshot('CAM2', Buffer.from('old'), '2020-01-01T00:00:00.000Z'), false);
    for (const sn of ['CAM2', 'CAM3']) {
        assert.equal(utils.loadSnapshotFromDisk(sn).toString(), 'good');
        assert.equal(utils.loadSnapshotDatetime(sn), time);
    }
});

test('live view takes priority and shutdown ignores late results', async t => {
    const pending = Promise.withResolvers();
    const { service, context } = setup(t, { FRONT: () => pending.promise, BACK: () => pending.promise });
    const front = service.capture('FRONT');
    context.streaming = 'BACK';
    service.prioritizeStream('BACK');
    await assert.rejects(front, { name: 'AbortError' });
    await assert.rejects(service.capture('FRONT'), { code: 'EBUSY' });
    const back = service.capture('BACK');
    service.stop();
    pending.resolve({ jpeg: Buffer.from('late') });
    assert.equal(await back, null);
    await setImmediate();
    assert.equal(utils.loadSnapshotFromDisk('FRONT'), undefined);
    assert.equal(utils.loadSnapshotFromDisk('BACK'), undefined);
});

test('a stuck camera times out without blocking the next one on the station', async t => {
    const timeout = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => timeout.signal, { times: 1 });
    const { service } = setup(t, {
        STUCK: () => new Promise(() => {}),
        READY: async () => ({ jpeg: Buffer.from('ready') })
    });
    const stuck = service.capture('STUCK');
    const ready = service.capture('READY');
    timeout.abort(new DOMException('Timed out', 'TimeoutError'));
    await assert.rejects(stuck, { name: 'TimeoutError' });
    assert.equal((await ready).jpeg.toString(), 'ready');
});

const { once } = require('node:events');
const utils = require('./utils');

const REFRESH_MS = 3 * 60 * 1000;
const CAPTURE_TIMEOUT_MS = 30_000;

// A station can serve one snapshot at a time. Share a capture between the timer
// and all viewers of that camera, and let viewer requests go next in the queue.
function createSnapshotService({ devices, stationSnByDevice, isConnected, getStreamingDevice }) {
    const queues = new Map();
    let timer;

    function refresh() {
        if (!isConnected()) return;
        for (const sn of devices.keys()) {
            capture(sn, true).catch(error => {
                if (error.name !== 'AbortError' && error.code !== 'EBUSY') {
                    utils.log(`Snapshot for ${sn}: ${error.message}`, 'warn');
                }
            });
        }
    }

    async function capture(sn, background = false) {
        if (!devices.get(sn)?.camera?.()?.snapshotLive || !/^[A-Z0-9]+$/i.test(sn)) return null;
        const station = stationSnByDevice.get(sn);
        const queue = queues.get(station) || [];
        const index = queue.findIndex(job => job.sn === sn);
        if (index === 0 || (background && index > 0)) return queue[index].promise;
        const job = index > 0 ? queue.splice(index, 1)[0] : { sn, ...Promise.withResolvers() };
        if (background) queue.push(job);
        else queue.splice(1, 0, job);
        if (queue.length === 1) {
            queues.set(station, queue);
            runQueue(station, queue);
        }
        return job.promise;
    }

    async function takeSnapshot(station, job) {
        const { sn } = job;
        const streaming = getStreamingDevice();
        if (streaming && streaming !== sn && stationSnByDevice.get(streaming) === station) {
            throw Object.assign(new Error('Station busy with live view'), { code: 'EBUSY' });
        }
        const device = devices.get(sn);
        const camera = device?.camera?.();
        if (!isConnected() || !camera?.snapshotLive) return null;

        job.controller = new AbortController();
        const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]);
        // The SDK's final FFmpeg decode may outlive the signal. Release the queue
        // on timeout and never let a late result overwrite the cache.
        const snapshot = await Promise.race([
            camera.snapshotLive({ signal }),
            once(signal, 'abort').then(() => signal.throwIfAborted())
        ]);
        signal.throwIfAborted();
        if (devices.get(sn) !== device || !isConnected()) return null;
        if (!snapshot?.jpeg?.length || snapshot.retained) return snapshot;

        const capturedAt = new Date().toISOString();
        utils.saveSnapshot(sn, snapshot.jpeg, capturedAt);
        return { jpeg: snapshot.jpeg, capturedAt };
    }

    async function runQueue(station, queue) {
        while (queue.length) {
            const job = queue[0];
            try {
                job.resolve(await takeSnapshot(station, job));
            } catch (error) {
                job.reject(error);
            }
            queue.shift();
        }
        if (queues.get(station) === queue) queues.delete(station);
    }

    function prioritizeStream(sn) {
        const active = queues.get(stationSnByDevice.get(sn))?.[0];
        if (active && active.sn !== sn) active.controller?.abort();
    }

    function stop() {
        clearInterval(timer);
        for (const queue of queues.values()) {
            for (const job of queue.splice(0)) {
                job.controller?.abort();
                job.resolve(null);
            }
        }
        queues.clear();
    }

    function start() {
        stop();
        timer = setInterval(refresh, REFRESH_MS);
        timer.unref();
        refresh();
    }

    return { start, stop, capture, prioritizeStream };
}

module.exports = { createSnapshotService };

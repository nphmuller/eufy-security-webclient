/**
 * Camera snapshots and optional playback using the shared player.
 */
const liveButton = document.getElementById('device-video-btn');
const liveVideo = document.getElementById('device-video-video');
const liveCamera = document.getElementById('camera-select');
const liveStatus = document.getElementById('live-status');
const livePlaceholder = document.getElementById('camera-name');
const snapshotImage = document.getElementById('camera-snapshot');
const liveDeviceKey = 'eufyWebClientLastDevice';
const SNAPSHOT_REFRESH_MS = 30_000;
let liveSocket;
let liveReconnect;
let liveReady = false;
let snapshotTimer;
let snapshotRequest = null;
let snapshotTime = null;

// UI hooks for the shared player.
function debugConsoleLog() {}
function uiDebugLog() {}
function uiLockDeviceList(streaming) {
    liveCamera.disabled = streaming || snapshotRequest !== null;
}

function uiUpdateVideoButton(streaming) {
    const stopped = !liveVideo.hidden && !streaming;
    liveButton.textContent = streaming ? 'Stop Live View' : 'Start Live View';
    liveButton.disabled = !streaming && (!liveReady || !liveCamera.value);
    uiLockDeviceList(streaming);
    liveVideo.hidden = !streaming;
    snapshotImage.hidden = streaming || !snapshotTime;
    livePlaceholder.hidden = streaming || !!snapshotTime;

    if (streaming) liveStatus.textContent = liveVideo.paused ? 'Starting live view…' : 'Live';
    else if (snapshotTime) liveStatus.textContent = `Snapshot received at ${snapshotTime.toLocaleTimeString()}`;
    else if (snapshotRequest) liveStatus.textContent = 'Taking snapshot…';
    else if (!liveReady) liveStatus.textContent = 'Connecting…';
    else liveStatus.textContent = liveCamera.value ? '' : 'No cameras found. Check device access in Advanced.';

    if (stopped) scheduleSnapshot();
}

function clearSnapshot() {
    const url = snapshotImage.getAttribute('src');
    if (url) {
        snapshotImage.removeAttribute('src');
        URL.revokeObjectURL(url);
    }
    snapshotTime = null;
}

function cancelSnapshot() {
    clearTimeout(snapshotTimer);
    snapshotRequest?.abort();
    snapshotRequest = null;
}

function canCaptureSnapshot() {
    return liveReady && !!liveCamera.value && !isStreaming && !document.hidden && !snapshotRequest;
}

function scheduleSnapshot(delay = SNAPSHOT_REFRESH_MS) {
    clearTimeout(snapshotTimer);
    if (canCaptureSnapshot()) snapshotTimer = setTimeout(takeSnapshot, delay);
}

function liveLoadDevices(state) {
    const selected = liveCamera.value;
    let saved = selected;
    try { saved ||= localStorage.getItem(liveDeviceKey); } catch (e) { /* storage unavailable */ }
    liveCamera.replaceChildren();
    for (const [index, serial] of (state.cameras || []).entries()) {
        const option = document.createElement('option');
        option.value = serial;
        option.textContent = state.deviceNames?.[serial] || `Camera ${index + 1}`;
        liveCamera.appendChild(option);
    }
    if (Array.from(liveCamera.options).some(option => option.value === saved)) liveCamera.value = saved;
    document.getElementById('camera-choice').hidden = liveCamera.options.length < 2;
    livePlaceholder.textContent = liveCamera.selectedOptions[0]?.textContent || 'No snapshot yet';
    const wasReady = liveReady;
    liveReady = state.login?.status === 'ok';
    const cameraChanged = liveCamera.value !== selected;
    if (!liveReady || cameraChanged) {
        cancelSnapshot();
        clearSnapshot();
    }
    uiUpdateVideoButton(isStreaming);
    if (!liveReady) liveStatus.textContent = 'Open Advanced to sign in to Eufy or complete verification.';
    else if (!wasReady || cameraChanged) scheduleSnapshot(0);
}

function liveConnect() {
    liveSocket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api');
    const socket = liveSocket;
    const requestDevices = () => socket.send(JSON.stringify({ command: 'start_listening' }));
    socket.addEventListener('open', requestDevices);
    socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(data);
        if (message.messageId === 'start_listening' && message.success) {
            liveLoadDevices(message.result.state);
        }
        if (message.type !== 'event' || message.event.source !== 'system') return;
        const event = message.event;
        if (['login ok', 'login error', 'captcha request', 'verify code request'].includes(event.event)) {
            requestDevices();
        }
        if (isStreaming && event.serialNumber === liveCamera.value) {
            if (event.event === 'livestream start failed') videoOnStartFailed(event.message);
            if (event.event === 'stream_stopped_by_station') videoOnStartFailed('The camera stopped the stream. Try starting it again.');
            if (event.event === 'stream_time_limit') videoOnTimeLimit();
        }
    });
    socket.addEventListener('close', () => {
        if (liveSocket !== socket) return;
        liveReady = false;
        cancelSnapshot();
        clearSnapshot();
        videoStopStream();
        liveStatus.textContent = 'Disconnected. Reconnecting…';
        liveReconnect = setTimeout(liveConnect, 3000);
    });
}

async function takeSnapshot() {
    if (!canCaptureSnapshot()) return;

    const started = performance.now();
    const request = new AbortController();
    snapshotRequest = request;
    uiUpdateVideoButton(false);

    let url;
    try {
        const serialNumber = encodeURIComponent(liveCamera.value);
        const response = await fetch(`/snapshot/${serialNumber}`, { method: 'POST', signal: request.signal });
        if (!response.ok) {
            const message = response.headers.get('Content-Type')?.startsWith('text/plain')
                ? await response.text()
                : 'Could not load a fresh snapshot. Try again.';
            if (snapshotRequest === request) {
                clearSnapshot();
                videoShowError(message);
            }
            return;
        }

        const photo = await response.blob();
        if (snapshotRequest !== request) return;
        url = URL.createObjectURL(photo);
        const image = new Image();
        image.src = url;
        await image.decode();
        if (snapshotRequest !== request) return;
        clearSnapshot();
        snapshotImage.src = url;
        snapshotTime = new Date();
        url = null; // The displayed image now owns the URL.
        videoHideError();
    } catch {
        if (snapshotRequest !== request) return;
        clearSnapshot();
        videoShowError('Could not load a fresh snapshot. Try again.');
    } finally {
        if (url) URL.revokeObjectURL(url);
        if (snapshotRequest === request) {
            snapshotRequest = null;
            uiUpdateVideoButton(false);
            const delay = snapshotTime ? SNAPSHOT_REFRESH_MS - (performance.now() - started) : SNAPSHOT_REFRESH_MS;
            scheduleSnapshot(Math.max(0, delay));
        }
    }
}

liveButton.addEventListener('click', () => {
    if (isStreaming) {
        videoStopStream();
        videoHideError();
        scheduleSnapshot(0);
    } else if (liveReady && liveCamera.value) {
        cancelSnapshot();
        clearSnapshot();
        uiUpdateVideoButton(false);
        liveVideo.muted = liveVideo.defaultMuted;
        videoStartStream(location.origin, liveCamera.value, false);
        if (!isStreaming) scheduleSnapshot();
    }
});

liveCamera.addEventListener('change', () => {
    cancelSnapshot();
    clearSnapshot();
    livePlaceholder.textContent = liveCamera.selectedOptions[0].textContent;
    videoHideError();
    uiUpdateVideoButton(isStreaming);
    try { localStorage.setItem(liveDeviceKey, liveCamera.value); } catch (e) { /* storage unavailable */ }
    scheduleSnapshot(0);
});

liveVideo.addEventListener('playing', () => {
    if (isStreaming) liveStatus.textContent = 'Live';
});

window.addEventListener('pagehide', () => {
    clearTimeout(liveReconnect);
    const socket = liveSocket;
    liveSocket = null;
    liveReady = false;
    cancelSnapshot();
    clearSnapshot();
    videoStopStream();
    socket?.close();
});

window.addEventListener('pageshow', ({ persisted }) => {
    if (persisted) liveConnect();
});

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        cancelSnapshot();
        uiUpdateVideoButton(isStreaming);
    } else {
        scheduleSnapshot(0);
    }
});

liveConnect();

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
let snapshotTime = snapshotImage.dataset.time ? new Date(Number(snapshotImage.dataset.time)) : null;

// UI hooks for the shared player.
function debugConsoleLog() {}
function uiDebugLog() {}
function uiLockDeviceList(streaming) {
    liveCamera.disabled = streaming;
}

function uiUpdateVideoButton(streaming) {
    const stopped = !liveVideo.hidden && !streaming;
    liveButton.textContent = streaming ? 'Stop Live View' : 'Start Live View';
    liveButton.disabled = !streaming && (!liveReady || !liveCamera.value);
    uiLockDeviceList(streaming);
    liveVideo.hidden = !streaming;
    const hasSnapshot = snapshotImage.hasAttribute('src');
    snapshotImage.hidden = streaming || !hasSnapshot;
    livePlaceholder.hidden = streaming || hasSnapshot;

    if (streaming) liveStatus.textContent = liveVideo.paused ? 'Starting live view…' : 'Live';
    else if (hasSnapshot) {
        const time = snapshotTime?.toDateString() === new Date().toDateString()
            ? snapshotTime.toLocaleTimeString() : snapshotTime?.toLocaleString();
        const label = time ? `Snapshot from ${time}` : 'Last saved snapshot';
        liveStatus.textContent = snapshotRequest ? `${label} · Refreshing…` : label;
    } else if (snapshotRequest) liveStatus.textContent = 'Taking snapshot…';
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
    saved ||= snapshotImage.dataset.camera;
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
    const cameraChanged = liveCamera.value !== (selected || snapshotImage.dataset.camera || '');
    if (!liveReady || cameraChanged) {
        cancelSnapshot();
        clearSnapshot();
    }
    uiUpdateVideoButton(isStreaming);
    if (!liveReady) liveStatus.textContent = 'Open Advanced to sign in to Eufy or complete verification.';
    else if (!wasReady || cameraChanged) {
        rememberCamera();
        takeSnapshot();
    }
}

// Make the browser's selection available to the server on the next page load.
function rememberCamera() {
    if (!liveCamera.value || liveCamera.options.length < 2) return;
    try {
        localStorage.setItem(liveDeviceKey, liveCamera.value);
    } catch (e) { /* storage unavailable */ }
    try {
        const secure = location.protocol === 'https:' ? '; Secure' : '';
        document.cookie = `${liveDeviceKey}=${encodeURIComponent(liveCamera.value)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    } catch (e) { /* cookies unavailable */ }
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
        videoStopStream();
        liveStatus.textContent = 'Disconnected. Reconnecting…';
        liveReconnect = setTimeout(liveConnect, 3000);
    });
}

async function loadSnapshot(endpoint, method, request) {
    const response = await fetch(endpoint, { method, signal: request.signal });
    if (!response.ok) {
        if (method === 'GET') return; // No saved image yet.
        const message = response.headers.get('Content-Type')?.startsWith('text/plain')
            ? await response.text() : 'Could not load a fresh snapshot. Try again.';
        if (snapshotRequest === request) videoShowError(message);
        return;
    }

    const photo = await response.blob();
    if (request.signal.aborted) return;
    let url = URL.createObjectURL(photo);
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        if (request.signal.aborted) return;
        const previous = snapshotImage.getAttribute('src');
        snapshotImage.src = url;
        url = null; // The displayed image now owns the URL.
        if (previous) URL.revokeObjectURL(previous);
        const time = response.headers.get('X-Snapshot-Time');
        snapshotTime = time ? new Date(time) : null;
        if (method === 'POST') {
            request.abort(); // A slower cache response must never replace a fresh image.
            videoHideError();
        }
        uiUpdateVideoButton(false);
        return true;
    } finally {
        if (url) URL.revokeObjectURL(url);
    }
}

async function takeSnapshot() {
    if (!canCaptureSnapshot()) return;

    const started = performance.now();
    const request = new AbortController();
    snapshotRequest = request;
    uiUpdateVideoButton(false);

    const endpoint = `/snapshot/${encodeURIComponent(liveCamera.value)}`;
    const cached = !snapshotImage.hasAttribute('src') && loadSnapshot(endpoint, 'GET', request);
    const [, fresh] = await Promise.allSettled([cached, loadSnapshot(endpoint, 'POST', request)]);
    if (snapshotRequest !== request) return;
    if (fresh.status === 'rejected') videoShowError('Could not load a fresh snapshot. Try again.');
    snapshotRequest = null;
    uiUpdateVideoButton(false);
    const elapsed = fresh.value ? performance.now() - started : 0;
    scheduleSnapshot(Math.max(0, SNAPSHOT_REFRESH_MS - elapsed));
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
    rememberCamera();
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

const initialState = JSON.parse(document.getElementById('viewer-state').textContent);
if (initialState) liveLoadDevices(initialState);
liveConnect();

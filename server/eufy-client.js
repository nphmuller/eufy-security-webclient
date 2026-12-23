/**
 * Eufy Security Client Module
 *
 * Manages connection to Eufy Security system (via @mega-yfue/eufy-sdk) and provides:
 * - Login handling incl. captcha / 2FA (answered through the web UI)
 * - Device discovery and management
 * - Live streaming control
 * - Event handling and broadcasting
 * - WebSocket API command handlers
 * - Snapshot management and updates
 */

const fs = require('fs');
const path = require('path');
const utils = require('./utils');
const { loadSdk, getSdkVersion } = require('./eufy-sdk');
const { buildDeviceProperties } = require('./property-meta');
const { createSnapshotService } = require('./snapshots');
const events = require('./events');

const transcode = require('./transcode');
const wsApi = require('./ws-api');

const eufyVersion = getSdkVersion();

// State management
let sdk = null;                             // Loaded SDK module namespace
let eufyClient = null;                      // EufyMega client instance
let loggedIn = false;                       // True once login() resolved with status ok
let loginState = { status: 'idle' };        // Login progress: idle | captcha | 2fa | ok | error
let wsEvnentHandlersRegistered = false;     // Flag to prevent duplicate handler registration
let currentStreamingSN = null;              // Serial number of currently streaming device
let activeStream = null;                    // Live stream consumer of the current device
let pendingStreamStart = null;              // Identity of the in-flight camera.live() request
const stations = new Set();                 // Serial numbers of discovered stations
const devices = new Map();                  // Serial number -> Device (strong refs, the SDK only holds them weakly)
const p2pPaths = new Map();                 // Station serial -> { path: direct|relay|closed|timeout, detail, since }
const relayReady = new Set();               // Stations whose relay answered, connect not logged yet

/**
 * Semantic SDK event -> legacy broadcast event name used by the web UI.
 * Events without a SDK equivalent (alarms, jam, temperature, ...) are not emitted anymore.
 */
const EVENT_NAME_MAP = {
    motion: 'motion detected',
    personDetected: 'person detected',
    cryingDetected: 'crying detected',
    petDetection: 'pet detected',
    vehicleDetected: 'vehicle detected',
    soundDetected: 'sound detected',
    doorbellPress: 'rings',
    packageDelivered: 'package delivered',
    packageStranded: 'packet stranded',
    packageTaken: 'package taken',
    strangerDetected: 'stranger person detected',
};

const EVENT_PICTURE_DIR = path.join(utils.dataDir, 'event-pictures');

// Legacy numeric pan/tilt direction (as sent by the UI) -> SDK PtzDirection
const PTZ_DIRECTIONS = { 1: 'left', 2: 'right', 3: 'up', 4: 'down' };

/**
 * Snapshot Saved Event Handler
 * Triggered when transcode module saves a new snapshot to disk.
 * Loads the snapshot and broadcasts it to all WebSocket clients.
 */
transcode.event.on('snapshotSaved', (deviceSN) => {
    const jpg = utils.loadSnapshotFromDisk(deviceSN);
    if (!jpg) {
        utils.log(`❌ Failed to load snapshot from disk for device: ${deviceSN}`, 'warn');
        return;
    }

    // Broadcast updated snapshot to all WebSocket clients
    wsApi.wsBroadcast({
        "type": "event",
        "event": {
            "source": "device",
            "event": "property changed",
            "serialNumber": deviceSN,
            "name": "picture",
            "value": {
                "data": {
                    "type": "Buffer",
                    "data": Array.from(jpg)
                }, "type": {
                    "ext": "jpg",
                    "mime": "image/jpeg"
                },
                "isSnapshot": true,
                "isRecent": "snapshot"
            }
        }
    });

    utils.log(`📡 Broadcasted snapshot update for device: ${deviceSN}`, 'debug');
});

/**
 * Broadcast helper for device events
 */
function broadcastDeviceEvent(event, serialNumber, extra = {}) {
    wsApi.wsBroadcast({
        type: 'event',
        event: { source: 'device', event, serialNumber, ...extra }
    });
}

/**
 * Broadcast helper for system level events (login dialogs etc.)
 */
function broadcastSystemEvent(event, extra = {}) {
    wsApi.wsBroadcast({
        type: 'event',
        event: { source: 'system', event, ...extra }
    });
}

/**
 * Public login state for the web UI
 * @returns {Object} status plus captcha image / 2FA method when applicable
 */
function getLoginState() {
    return { ...loginState };
}

/**
 * Connect to Eufy Security System
 * Creates the SDK client and starts the login flow. Captcha / 2FA are answered later
 * through setCaptcha() / setVerifyCode() (web UI).
 * @param {Object} eufyConfig - Configuration object with username, password, country, persistentDir
 */
async function connect(eufyConfig) {
    try {
        utils.log('Initializing Eufy Security Client...', 'info');
        registerDeviceListHandler();

        // Prevent duplicate connections
        if (eufyClient && isConnected()) {
            utils.log('✓ Eufy client is already connected.', 'warn');
            return;
        }

        // Validate required configuration parameters
        if (!(eufyConfig.username && eufyConfig.password && eufyConfig.persistentDir && eufyConfig.country)) {
            throw new Error('Eufy configuration parameters are missing. Please check the settings.');
        }

        sdk = await loadSdk();

        // Event history and event thumbnails come from the station (not part of the SDK API)
        events.init({
            getClient: () => eufyClient,
            getInfo: (sn) => deviceInfo.get(sn),
            listDeviceSerials: () => Array.from(deviceInfo.keys())
        });

        // WebSocket handlers must exist before login finishes, otherwise the UI
        // cannot connect to answer captcha / 2FA requests
        registerWebSocketHandlers();

        loggedIn = false;
        loginState = { status: 'idle' };

        eufyClient = new sdk.EufyMega({
            email: eufyConfig.username,
            password: eufyConfig.password,
            countryCode: eufyConfig.country,
            store: new sdk.FileSessionStore(path.join(eufyConfig.persistentDir, 'eufy-session.json')),
            logger: utils.createSdkLogger(trackP2pPath),   // filtered by SDK_LOG_LEVEL
        });
        registerClientEvents(eufyClient);

        await handleLoginResult(await eufyClient.login());
    } catch (error) {
        loginState = { status: 'error', message: error.message };
        utils.log('❌ Error during initialization: ' + error.message, 'error');
    }
}

/**
 * Register SDK client level event handlers
 * @param {EufyMega} client - SDK client instance
 */
function registerClientEvents(client) {
    client.on('connect', () => utils.log('🔌 Eufy realtime connection established.', 'debug'));
    client.on('disconnect', () => utils.log('⚠️ Eufy realtime connection closed.', 'warn'));
    client.on('pushConnect', () => utils.log('🔌 Eufy push connection established.', 'debug'));
    client.on('pushDisconnect', () => utils.log('⚠️ Eufy push connection closed.', 'warn'));

    client.on('error', (error) => {
        const message = error && error.message ? error.message : String(error);
        utils.log('❌ Eufy error: ' + message, 'error');

        // "P2P connect timeout for <sn> (relay: <step>)": how far the connect got towards a relay
        const timeout = /^P2P connect timeout for (\S+)(?: \((.+)\))?/.exec(message);
        if (timeout) setP2pPath(timeout[1], 'timeout', timeout[2] || '');
    });

    client.on('p2pClose', (stationSn) => setP2pPath(stationSn, 'closed'));

    client.on('sessionExpired', (error) => {
        utils.log('❌ Eufy session expired: ' + (error && error.message ? error.message : error), 'error');
        snapshots.stop();
        loggedIn = false;
        loginState = { status: 'error', message: 'Session expired' };
        stations.clear();
        devices.clear();
        broadcastSystemEvent('login error', { message: loginState.message });
    });

    // Device discovery after the initial listing
    client.on('deviceAdded', (info) => {
        client.getDevice(info.sn).then(device => addDevice(device, info)).catch((error) =>
            utils.log(`❌ Failed to load new device ${info.sn}: ${error.message}`, 'error'));
    });
    client.on('deviceRemoved', (info) => {
        devices.delete(info.sn);
        utils.log(`⚠️ Device removed: ${info.name} (${info.sn})`, 'warn');
    });

    // Catch-all for all semantic device events
    client.on('event', (e) => handleDeviceEvent(e));
}

/**
 * Track over which path a station's P2P session connected (SDK logger tap).
 * The SDK keeps no public state for it after the connect, only its debug lines say it:
 * "[p2p] <sn> RLY_RDY from relay <addr>" right before "[p2p] <sn> connected <addr>" on a relayed connect,
 * "connected" alone on a direct one. If these lines change, the path just stays unknown.
 * @param {string} severity - SDK log severity
 * @param {*} message - First logger argument
 */
function trackP2pPath(severity, message) {
    if (typeof message !== 'string' || !message.startsWith('[p2p] ')) return;

    const relay = /^\[p2p\] (\S+) RLY_RDY from relay/.exec(message);
    if (relay) {
        relayReady.add(relay[1]);
        return;
    }
    const connected = /^\[p2p\] (\S+) connected \S+/.exec(message);
    if (connected) {
        const stationSn = connected[1];
        setP2pPath(stationSn, relayReady.delete(stationSn) ? 'relay' : 'direct');
    }
}

/**
 * Store and announce the P2P path of a station
 * @param {string} stationSn - Station serial number
 * @param {string} path - direct | relay | closed | timeout
 * @param {string} [detail] - Extra information (relay progress of a timeout)
 */
function setP2pPath(stationSn, path, detail = '') {
    const entry = { path, detail, since: Date.now() };
    p2pPaths.set(stationSn, entry);
    if (path === 'direct' || path === 'relay') {
        utils.log(`🔗 P2P session to ${stationSn} connected (${path})`, 'info');
    }
    broadcastSystemEvent('p2p path', { stationSn, ...entry });
}

/**
 * P2P path of all stations seen so far
 * @returns {Array<{stationSn: string, name: string, path: string, detail: string, since: number}>}
 */
function getP2pPaths() {
    return Array.from(p2pPaths, ([stationSn, entry]) => ({ stationSn, name: getDeviceName(stationSn), ...entry }));
}

/**
 * Drive the login state machine
 * @param {Object} result - LoginResult returned by login() / solveCaptcha() / submitVerifyCode()
 */
async function handleLoginResult(result) {
    switch (result.status) {
        case sdk.LoginStatus.Ok:
            utils.log('✓ Successfully connected to Eufy!', 'info');
            await loadDevices();
            loggedIn = true;
            loginState = { status: 'ok' };
            broadcastSystemEvent('login ok');
            snapshots.start();
            break;
        case sdk.LoginStatus.Captcha:
            loginState = { status: 'captcha', image: result.image };
            utils.log('🔐 Eufy requires a captcha - waiting for user input in the web UI.', 'warn');
            broadcastSystemEvent('captcha request', { image: result.image });
            break;
        case sdk.LoginStatus.TwoFactor:
            loginState = { status: '2fa', method: result.method };
            utils.log(`🔐 Eufy requires a 2FA code (${result.method}) - waiting for user input in the web UI.`, 'warn');
            broadcastSystemEvent('verify code request', { method: result.method });
            break;
        default:
            throw new Error(`Unexpected login status: ${JSON.stringify(result)}`);
    }
}

/**
 * Submit captcha answer from the web UI
 * @param {string} answer - Captcha text
 */
async function setCaptcha(answer) {
    if (!eufyClient || loginState.status !== 'captcha') throw new Error('No captcha requested');
    await handleLoginResult(await eufyClient.solveCaptcha(answer));
}

/**
 * Submit 2FA verification code from the web UI
 * @param {string} code - Verification code
 */
async function setVerifyCode(code) {
    if (!eufyClient || loginState.status !== '2fa') throw new Error('No verification code requested');
    await handleLoginResult(await eufyClient.submitVerifyCode(code));
}

/**
 * Load all devices of the account after a successful login
 */
async function loadDevices() {
    stations.clear();
    devices.clear();
    for (const info of await eufyClient.getDevices()) {
        try {
            addDevice(await eufyClient.getDevice(info.sn), info);
        } catch (error) {
            utils.log(`❌ Failed to load device ${info.sn}: ${error.message}`, 'error');
        }
    }
}

/**
 * Add Device
 * Registers a discovered device and derives its station
 * @param {Device} device - SDK device object
 * @param {Object} [info] - Cloud device info (name, stationSn)
 */
function addDevice(device, info) {
    const sn = device.sn;
    utils.log(`📷 Device found: ${(info && info.name) || ''} (${sn})`, 'debug');
    devices.set(sn, device);
    if (info) deviceInfo.set(sn, info);
    stationSnByDevice.set(sn, (info && info.stationSn) || sn);
    stations.add(stationSnByDevice.get(sn));
}
const stationSnByDevice = new Map();
const deviceInfo = new Map();                 // Serial number -> cloud device info (name, model, stationSn)
const snapshots = createSnapshotService({
    devices, stationSnByDevice, isConnected, getStreamingDevice: () => currentStreamingSN
});

/**
 * Device name by serial number (empty if the device has none)
 * @param {string} sn - Device serial number
 * @returns {string} Name or ''
 */
function getDeviceName(sn) {
    const info = deviceInfo.get(sn);
    return (info && info.name) || '';
}

/**
 * Serial numbers of all devices in a stable order: by name (case-insensitive, numbers natural),
 * devices without a name last, ties by serial number. The SDK's own order changes between runs.
 * @returns {string[]} Sorted serial numbers
 */
function getSortedDeviceSerials() {
    return Array.from(devices.keys()).sort((a, b) => {
        const nameA = getDeviceName(a);
        const nameB = getDeviceName(b);
        if (!nameA !== !nameB) return nameA ? -1 : 1;
        return nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true }) || a.localeCompare(b);
    });
}

/**
 * Serial number -> name for all devices that have one
 * @returns {Object} Map of serial number to name
 */
function getDeviceNames() {
    const names = {};
    for (const sn of devices.keys()) {
        const name = getDeviceName(sn);
        if (name) names[sn] = name;
    }
    return names;
}

/**
 * Presets stored on a pan/tilt camera (the camera reports 10 slots, the used ones are "enabled")
 * @param {Device} device - SDK device object with the ptz capability
 * @returns {Promise<Array<{id: number, isDefault: boolean}>|null>} Used presets, null if they cannot be read
 */
async function getStoredPresets(device) {
    const info = deviceInfo.get(device.sn);
    const stationSn = (info && info.stationSn) || device.sn;

    // The station's answer is not tied to the request: two lists in flight at once (two cameras of one
    // station) both get the first answer. So one list at a time per station.
    const previous = presetQueues.get(stationSn) || Promise.resolve();
    const result = previous.catch(() => { }).then(() => readPresets(device));
    presetQueues.set(stationSn, result);
    return result;
}

const presetQueues = new Map();   // station serial -> promise chain of preset list requests

/**
 * Read the preset list of a camera (one request, see getStoredPresets for the queue)
 * @param {Device} device - SDK device object with the ptz capability
 * @returns {Promise<Array<{id: number, isDefault: boolean}>|null>} Used presets, null if they cannot be read
 */
async function readPresets(device) {
    try {
        const ptz = device.ptz && device.ptz();
        const preset = ptz && ptz.preset();
        if (!preset || !preset.list) return null;

        await eufyClient.connectStation(device.sn);
        const list = await Promise.race([
            preset.list(),
            new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), 8000))
        ]);
        return (list || [])
            .filter(p => p.raw && p.raw.enable === 1)
            .map(p => ({ id: p.id, isDefault: p.raw.isdefault === 1 }))
            .sort((a, b) => a.id - b.id);
    } catch (error) {
        utils.log(`Presets of ${device.sn} not readable: ${error.message}`, 'debug');
        return null;
    }
}

function getViewerState() {
    if (!isConnected()) return null;
    const cameras = getSortedDeviceSerials().filter(sn => devices.get(sn)?.camera?.());
    const deviceNames = Object.fromEntries(cameras.map(sn => [sn, getDeviceName(sn)]));
    return { cameras, deviceNames, login: { status: 'ok' } };
}

function getCachedSnapshot(serialNumber) {
    if (!devices.get(serialNumber)?.camera?.()) return null;
    const jpeg = utils.loadSnapshotFromDisk(serialNumber);
    if (!jpeg?.length) return null;
    return { jpeg, capturedAt: utils.loadSnapshotDatetime(serialNumber) };
}

/**
 * Get Stored Picture
 * Latest push thumbnail retained by the SDK, in the format of the old 'picture' property
 * @param {Device} device - SDK device object
 * @param {boolean} [fresh] - Skip the persisted fallback (only a picture the SDK holds counts)
 * @returns {Promise<Object|null>} { data: Buffer, type: { ext, mime } } or null if none retained
 */
async function getStoredPicture(device, fresh = false) {
    const file = path.join(EVENT_PICTURE_DIR, `${device.sn}.jpg`);
    const type = { ext: 'jpg', mime: 'image/jpeg' };

    try {
        const camera = device.camera && device.camera();
        if (camera && camera.snapshotStored) {
            const data = await camera.snapshotStored();
            if (data) {
                // The SDK cache lives in memory only - keep the last picture across restarts
                try {
                    fs.mkdirSync(EVENT_PICTURE_DIR, { recursive: true });
                    fs.writeFileSync(file, data);
                } catch (error) {
                    utils.log(`❌ Failed to persist event picture for ${device.sn}: ${error.message}`, 'warn');
                }
                return { data, type };
            }
        }
    } catch (error) {
        // StoredSnapshotUnavailableError: not-observed / pending / download-failed / invalid-image
        utils.log(`No stored picture for device ${device.sn}: ${error.reason || error.message}`, 'debug');
    }

    // Fallback: picture persisted from an earlier event
    if (fresh) return null;
    try {
        if (fs.existsSync(file)) return { data: fs.readFileSync(file), type };
    } catch (error) {
        utils.log(`❌ Failed to read persisted event picture for ${device.sn}: ${error.message}`, 'warn');
    }
    return null;
}

// Picture fingerprint per device, to broadcast each thumbnail only once
const lastPictureHash = new Map();

/**
 * Broadcast the stored picture of a device after a detection event.
 * The thumbnail is downloaded asynchronously after the push arrives, so retry a few times.
 * @param {string} sn - Device serial number
 */
async function broadcastStoredPicture(sn) {
    const device = devices.get(sn);
    if (!device) return;

    // Try the SDK's push thumbnail first; if it does not arrive, ask the station for its newest event
    // (the event is written to the station's history once its recording started)
    for (const delay of [0, 2000, 4000, 8000, 15000, 30000]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));

        let picture = await getStoredPicture(device, true);
        if (!picture && delay >= 8000) {
            try {
                picture = await events.refreshLatestEventPicture(sn);
            } catch (error) {
                utils.log(`No station event picture for ${sn}: ${error.message}`, 'debug');
            }
        }
        if (!picture) continue;

        if (broadcastPicture(sn, picture)) return;
    }
}

/**
 * Broadcast a new event picture of a device (once per distinct image)
 * @param {string} sn - Device serial number
 * @param {Object} picture - { data: Buffer, type: { ext, mime } }
 * @returns {boolean} True if it was sent
 */
function broadcastPicture(sn, picture) {
    const hash = utils.generateChecksum(picture.data);
    if (lastPictureHash.get(sn) === hash) return false;   // still the previous event's image
    lastPictureHash.set(sn, hash);

    broadcastDeviceEvent('property changed', sn, {
        name: 'picture',
        value: checkDevicePictureProperty(sn, picture)
    });
    return true;
}

/**
 * Look up the newest event picture on the station in the background and send it if it is newer than
 * the one the UI got with the properties.
 * @param {string} sn - Device serial number
 */
function refreshEventPictureInBackground(sn) {
    events.refreshLatestEventPicture(sn)
        .then(picture => { if (picture) broadcastPicture(sn, picture); })
        .catch(error => utils.log(`No station event picture for ${sn}: ${error.message}`, 'debug'));
}

/**
 * Handle Device Event
 * Translates SDK semantic events into the event names the web UI knows and broadcasts them
 * @param {Object} e - Semantic event tagged with eventName
 */
function handleDeviceEvent(e) {
    const sn = e.deviceSn;

    switch (e.eventName) {
        case 'propertyChanged':
            utils.log(`Property changed on device ${sn} - ${e.property}: ${JSON.stringify(e.value)}`, 'debug');
            broadcastDeviceEvent('property changed', sn, { name: e.property, value: e.value });
            return;
        case 'dogDetected': {
            const name = e.kind === 'lick' ? 'dog lick detected' : e.kind === 'poop' ? 'dog poop detected' : 'dog detected';
            broadcastDeviceEvent(name, sn, { state: true });
            return;
        }
        case 'lockState':
            broadcastDeviceEvent('locked', sn, { state: true });
            return;
        case 'contactState':
            broadcastDeviceEvent('open', sn, { state: e.open === true });
            return;
    }

    const legacyName = EVENT_NAME_MAP[e.eventName];
    if (legacyName) {
        utils.log(`${legacyName} on device ${sn}`, 'debug');
        broadcastDeviceEvent(legacyName, sn, { state: true });
        broadcastStoredPicture(sn).catch(error =>
            utils.log(`❌ Failed to broadcast picture for ${sn}: ${error.message}`, 'error'));
    } else {
        utils.log(`Unmapped Eufy event '${e.eventName}' on device ${sn}`, 'trace');
    }
}

/**
 * Start Stream for Device
 * Initiates livestream for specified device serial number
 * Checks connection status and prevents duplicate streams
 * @param {string} serialNumber - Device serial number to start streaming
 */
async function startStreamForDevice(serialNumber) {
    // Verify Eufy client is connected
    if (!isConnected()) {
        currentStreamingSN = null;
        utils.log('❌ Eufy client is not connected. Cannot start livestream.', 'error');
        return;
    }

    // Already streaming this device
    if ((activeStream || pendingStreamStart) && currentStreamingSN === serialNumber) {
        utils.log(`ℹ️ Livestream for device ${serialNumber} is already active.`, 'warn');
        return;
    }

    // Only one stream at a time (single transcoder)
    stopActiveStream();

    utils.log(`📲 Starting livestream for device: ${serialNumber}`, 'debug');
    currentStreamingSN = serialNumber;
    snapshots.prioritizeStream(serialNumber);
    const start = pendingStreamStart = {};
    let stream;
    try {
        const device = devices.get(serialNumber) || await eufyClient.getDevice(serialNumber);
        if (pendingStreamStart !== start) return;
        const camera = device.camera && device.camera();
        if (!camera || !camera.live) {
            pendingStreamStart = null;
            failStreamStart(serialNumber, 'This device has no live stream.');
            return;
        }
        stream = await camera.live();
    } catch (error) {
        if (pendingStreamStart === start) {
            pendingStreamStart = null;
            failStreamStart(serialNumber, describeStreamStartError(error), error);
        }
        return;
    }
    if (pendingStreamStart !== start) {
        stopStreamConsumer(stream);
        return;
    }
    pendingStreamStart = null;
    activeStream = stream;

    // Coded video configuration (changes mid-session, authority for geometry)
    let videoConfig = { codec: 'h264', width: 0, height: 0 };

    stream.on('video-config', (config) => {
        videoConfig = config;
    });

    stream.on('video', (frame) => {
        utils.log(`📹 Video frame received - Size: ${frame.data.length} bytes`, 'trace');
        transcode.handleVideoData(frame.data, {
            videoCodec: frame.codec === 'h264' ? 'H264' : 'HEVC',
            videoFPS: 0,    // not reported by the SDK
            videoHeight: videoConfig.height || frame.height,
            videoWidth: videoConfig.width || frame.width,
        });
    });

    // Audio codecs the pipeline cannot use, logged once per stream
    const skippedAudioCodecs = new Set();

    stream.on('audio', (frame) => {
        // ffmpeg input is ADTS AAC-LC. AAC-ELD comes as raw access units at 16 kHz, which ffmpeg's
        // native decoder cannot decode (no ELD-480 tables below 24 kHz); G.711 is not supported either.
        if (frame.codec !== 'aac-lc') {
            if (!skippedAudioCodecs.has(frame.codec)) {
                skippedAudioCodecs.add(frame.codec);
                utils.log(`🔇 Audio codec ${frame.codec} of ${serialNumber} is not supported, streaming video only`, 'warn');
            }
            return;
        }
        utils.log(`🎵 Audio frame received - Size: ${frame.data.length} bytes`, 'trace');
        transcode.handleAudioData(frame.data, { audioCodec: 'AAC-LC' });
    });

    stream.on('error', (error) => {
        // The warm-up ended without a first keyframe: the stream will not start, tell the UI why
        if (error && error.name === 'LiveStreamStartError') {
            if (activeStream === stream) stopActiveStream();
            failStreamStart(serialNumber, describeStreamStartError(error), error);
            return;
        }
        utils.log(`❌ Livestream error for ${serialNumber}: ${error && error.message ? error.message : error}`, 'error');
    });

    stream.on('stop', () => {
        utils.log(`⏹️ Livestream stopped for device: ${serialNumber}`, 'debug');
        if (activeStream !== stream) return; // stopped by us (stop/switch)
        activeStream = null;

        // Source ended while clients are still watching (e.g. connection issues)
        if (utils.getActiveStreamClients().size !== 0) {
            utils.log('⚠️ Warning: Livestream stopped, but there are still active clients', 'warn');
            transcode.stopTranscoding();

            const currentClients = utils.getActiveStreamClients();
            broadcastSystemEvent('stream_stopped_by_station', { serialNumber });
            currentClients.forEach(client => client.response.end());
        }
        if (currentStreamingSN === serialNumber) currentStreamingSN = null;
    });

    utils.log(`▶️ Livestream started for device: ${serialNumber}`, 'info');
}

/**
 * Readable reason of a failed live stream start
 * @param {Error} error - LiveStreamStartError (reason, stage, timeoutMs, attempts), CameraDisabledError or any error
 * @returns {string} Message for the web UI
 */
function describeStreamStartError(error) {
    if (error && error.name === 'CameraDisabledError') return 'The camera is switched off.';
    if (!error || error.name !== 'LiveStreamStartError') return `Live stream could not be started: ${error && error.message ? error.message : error}`;

    const seconds = Math.round((error.timeoutMs || 0) / 1000);
    const within = seconds ? ` within ${seconds}s` : '';
    if (error.reason === 'source-error') return 'The connection to the camera failed before the first picture.';
    if (error.reason === 'source-ended') return 'The camera ended the stream before the first picture.';
    switch (error.stage) {
        case 'awaiting-first-frame': return `The camera did not answer${within} - it may be offline, asleep or out of range.`;
        case 'audio-only': return `The camera sent sound but no picture${within} - it may be switched off.`;
        case 'awaiting-keyframe': return `The camera sent video but no complete picture${within}.`;
        default: return `Live stream could not be started (${error.reason}, ${error.stage}).`;
    }
}

/**
 * A live stream did not start: log it, tell the web UI and end the HTTP clients waiting for it
 * @param {string} serialNumber - Device serial number
 * @param {string} message - Readable reason
 * @param {Error} [error] - Original error (its typed fields go to the log and the UI)
 */
function failStreamStart(serialNumber, message, error) {
    const details = error && error.name === 'LiveStreamStartError'
        ? { reason: error.reason, stage: error.stage, attempts: error.attempts, timeoutMs: error.timeoutMs }
        : {};
    utils.log(`❌ Livestream for ${serialNumber} did not start: ${message}` +
        (error ? ` (${error.name}${details.reason ? ` ${details.reason}/${details.stage}, ${details.attempts} attempts` : `: ${error.message}`})` : ''), 'error');

    if (currentStreamingSN === serialNumber) currentStreamingSN = null;
    broadcastSystemEvent('livestream start failed', { serialNumber, message, ...details });

    if (transcode.isTranscoding) transcode.stopTranscoding();
    utils.getActiveStreamClients().forEach(client => {
        if (client.device === serialNumber && !client.response.writableEnded) client.response.end();
    });
}

/**
 * Detach and forget the active livestream consumer
 */
function stopActiveStream() {
    pendingStreamStart = null;
    const stream = activeStream;
    activeStream = null;
    if (stream) stopStreamConsumer(stream);
}

function stopStreamConsumer(stream) {
    try {
        stream.stop();
    } catch (error) {
        utils.log(`❌ Error stopping livestream: ${error.message}`, 'error');
    }
}

/**
 * Stop Stream for Device
 * Stops active livestream for specified device serial number
 * @param {string} serialNumber - Device serial number to stop streaming
 */
async function stopStreamForDevice(serialNumber) {
    if ((!activeStream && !pendingStreamStart) || currentStreamingSN !== serialNumber) {
        utils.log(`ℹ️ Livestream for device ${serialNumber} is not active, no stop required.`, 'warn');
        return;
    }

    utils.log(`📲 Stopping livestream for device: ${serialNumber}`, 'debug');
    stopActiveStream();
    currentStreamingSN = null;
    utils.log(`⏹️ Livestream stop request sent for device: ${serialNumber}`, 'info');
}

// The viewer needs login state even before an Eufy account has been configured.
function registerDeviceListHandler() {
    wsApi.registerMessageHandler('start_listening', (message, ws) => {
        const serials = getSortedDeviceSerials();
        return {
            type: 'result',
            messageId: 'start_listening',
            success: true,
            result: {
                state: {
                    client: {
                        version: eufyVersion,
                    },
                    login: getLoginState(),
                    stations: Array.from(stations),
                    devices: serials,
                    cameras: serials.filter(sn => devices.get(sn)?.camera?.()),
                    deviceNames: getDeviceNames()
                }
            }
        };
    });
}

/**
 * Register WebSocket handlers that need an initialized SDK.
 */
function registerWebSocketHandlers() {
    if (wsEvnentHandlersRegistered) {
        return;
    }

    /**
     * driver.set_captcha / driver.set_verify_code Commands
     * Answers for a pending login
     */
    wsApi.registerMessageHandler('driver.set_captcha', async (message) => {
        try {
            await setCaptcha(message.captcha);
            return { type: 'result', messageId: 'driver.set_captcha', success: true, result: { login: getLoginState() } };
        } catch (error) {
            utils.log(`❌ Captcha error: ${error.message}`, 'error');
            return { type: 'result', messageId: 'driver.set_captcha', success: false, errorCode: error.message };
        }
    });

    wsApi.registerMessageHandler('driver.set_verify_code', async (message) => {
        try {
            await setVerifyCode(message.verifyCode);
            return { type: 'result', messageId: 'driver.set_verify_code', success: true, result: { login: getLoginState() } };
        } catch (error) {
            utils.log(`❌ Verify code error: ${error.message}`, 'error');
            return { type: 'result', messageId: 'driver.set_verify_code', success: false, errorCode: error.message };
        }
    });

    /**
     * driver.get_p2p_status Command
     * P2P path (direct / relay) of every station seen so far, for the debug tab
     */
    wsApi.registerMessageHandler('driver.get_p2p_status', () => {
        return { type: 'result', messageId: 'driver.get_p2p_status', success: true, result: { stations: getP2pPaths() } };
    });

    /**
     * station.get_properties Command
     * The SDK has no station objects, but a station is a regular device of the account
     */
    wsApi.registerMessageHandler('station.get_properties', async (message, ws) => {
        const device = devices.get(message.serialNumber);
        const { properties, meta } = device ? buildDeviceProperties(device, deviceInfo.get(device.sn)) : { properties: {}, meta: { groups: [] } };
        return {
            type: 'result',
            messageId: 'station.get_properties',
            success: true,
            result: {
                serialNumber: message.serialNumber,
                properties: properties,
                meta: meta
            }
        };
    });

    // Not supported by the SDK yet - answer so the UI does not wait
    ['station.download_image', 'station.database_query_latest_info'].forEach(command => {
        wsApi.registerMessageHandler(command, async () => ({
            type: 'result',
            messageId: command,
            success: false,
            errorCode: 'not supported'
        }));
    });

    /**
     * device.get_properties Command
     * Returns all properties for a specific device
     * Includes special handling for picture property to provide latest snapshot
     */
    wsApi.registerMessageHandler('device.get_properties', async (message, ws) => {
        if (!isConnected()) { ws.close(); }

        const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
        // Plain values under SDK names plus the SDK's description of them (labels, units, enum texts)
        const { properties, meta } = buildDeviceProperties(device, deviceInfo.get(device.sn));

        // Latest event thumbnail retained by the SDK (replaces the old 'picture' property)
        const picture = await getStoredPicture(device);
        if (picture) properties.picture = picture;

        // Check if a newer snapshot is available for picture property
        properties.picture = checkDevicePictureProperty(device.sn, properties.picture);

        // The station may know a newer event than the stored picture; it is sent as a picture update
        if (deviceInfo.has(device.sn) && device.camera && device.camera()) {
            refreshEventPictureInBackground(device.sn);
        }

        return {
            type: 'result',
            messageId: 'device.get_properties',
            success: true,
            result: {
                serialNumber: device.sn,
                properties: properties,
                meta: meta
            }
        };
    });

    /**
     * device.get_events Command
     * Events of one day (default today) from the station's history, newest first
     * message: { serialNumber, date: 'YYYYMMDD' }
     */
    wsApi.registerMessageHandler('device.get_events', async (message, ws) => {
        if (!isConnected()) { ws.close(); }

        try {
            const date = message.date ? String(message.date) : undefined;
            const list = await events.getEvents(message.serialNumber, date);
            return {
                type: 'result',
                messageId: 'device.get_events',
                success: true,
                result: { serialNumber: message.serialNumber, date: date || null, events: list }
            };
        } catch (error) {
            utils.log(`❌ Failed to read events of ${message.serialNumber}: ${error.message}`, 'error');
            return {
                type: 'result',
                messageId: 'device.get_events',
                success: false,
                errorCode: error.message,
                result: { serialNumber: message.serialNumber, date: message.date || null, events: [] }
            };
        }
    });

    /**
     * device.get_commands Command
     * Derives the command names the UI looks for from the device capabilities
     */
    wsApi.registerMessageHandler('device.get_commands', async (message, ws) => {
        if (!isConnected()) { ws.close(); }

        const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
        const commands = [];
        const camera = device.camera && device.camera();
        if (camera && camera.live) commands.push('deviceStartLivestream', 'deviceStopLivestream');
        let presets = null;
        if (device.has && device.has('ptz')) {
            commands.push('devicePanAndTilt', 'devicePresetPosition');
            presets = await getStoredPresets(device);
        }

        return {
            type: 'result',
            messageId: 'device.get_commands',
            success: true,
            result: {
                serialNumber: device.sn,
                commands: commands,
                presets: presets
            }
        };
    });

    /**
     * device.preset_position Command
     * Moves PTZ camera to a stored preset position
     */
    wsApi.registerMessageHandler('device.preset_position', async (message, ws) => {
        if (!isConnected()) { ws.close(); }

        try {
            const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
            const ptz = device.ptz && device.ptz();
            if (!ptz) throw new Error('not supported');
            // 'preview' sends the command the old client used for these cameras (6035, {value: slot}) and is
            // the one that moves a camera behind a HomeBase; 'goto' (6032) did nothing on a T8425
            const preset = ptz.preset();
            await (preset.preview ? preset.preview(message.position) : preset.goto(message.position));
        } catch (error) {
            utils.log(`❌ Error presetting position for device ${message.serialNumber}: ${error.message}`, 'error');
            return {
                type: "result",
                success: false,
                messageId: "device.preset_position",
                errorCode: error.message,
                value: message.position
            };
        }
        return {
            type: "result",
            success: true,
            messageId: "device.preset_position",
            result: {
                async: true
            }
        };
    });

    /**
     * device.pan_and_tilt Command
     * Controls PTZ camera movement in specified direction
     */
    wsApi.registerMessageHandler('device.pan_and_tilt', async (message, ws) => {
        if (!isConnected()) { ws.close(); }

        try {
            const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
            const ptz = device.ptz && device.ptz();
            if (!ptz) throw new Error('not supported');
            // UI sends the legacy numeric directions (1=left, 2=right, 3=up, 4=down)
            const direction = PTZ_DIRECTIONS[message.direction];
            if (!direction) throw new Error('unsupported direction');
            await ptz.rotate(direction);
        } catch (error) {
            utils.log(`❌ Error moving device ${message.serialNumber}: ${error.message}`, 'error');
            return {
                type: "result",
                success: false,
                messageId: "device.pan_and_tilt",
                errorCode: error.message
            };
        }
        return {
            type: "result",
            success: true,
            messageId: "device.pan_and_tilt",
            result: {
                async: true
            }
        };
    });

    wsEvnentHandlersRegistered = true;
    utils.log('📝 Eufy WebSocket handlers registered', 'debug');
}

/**
 * Check Device Picture Property
 * Determines if a newer snapshot is available and returns updated picture data
 * Uses MD5 checksums and timestamps to detect changes
 * @param {string} deviceSN - Device serial number
 * @param {Object} properties - Current picture properties
 * @returns {Object} Updated picture properties or original if no update available
 */
function checkDevicePictureProperty(deviceSN, properties) {
    try {
        // No event picture (e.g. after a restart, the SDK keeps them in memory only):
        // fall back to the latest snapshot saved from a video stream
        if (!properties || !properties.data) {
            const snapshot = utils.loadSnapshotFromDisk(deviceSN);
            if (snapshot) {
                return {
                    "data": {
                        "type": "Buffer",
                        "data": Array.from(snapshot)
                    },
                    "type": {
                        "ext": "jpg",
                        "mime": "image/jpeg"
                    },
                    "isSnapshot": true,
                    "isRecent": "snapshot"
                };
            }
        }

        if (properties && properties.data) {
            properties.isSnapshot = false;
            let isPictureRecent = true;

            // Calculate checksum of current picture data
            const checksum = utils.generateChecksum(properties.data);
            let previousChecksum = utils.loadPictureHash(deviceSN);

            // First time seeing this device
            if (!previousChecksum) {
                utils.log(`No previous picture checksum found for device ${deviceSN}, saving current checksum.`, 'debug');
                previousChecksum = utils.savePictureHash(deviceSN, checksum);
            } else if (checksum !== previousChecksum.hash) {
                // Picture data has changed - use current data
                utils.log(`🆕 Picture checksum changed for device ${deviceSN}`, 'debug');
                previousChecksum = utils.savePictureHash(deviceSN, checksum);
            }

            // Check if a newer snapshot file exists
            const snapshotTime = utils.loadSnapshotDatetime(deviceSN);
            if (snapshotTime) {
                utils.log(`Previous snapshot time for device ${deviceSN}: ${snapshotTime}`, 'debug');

                // Snapshot is newer than picture property - use snapshot
                if (new Date(previousChecksum.datetime) < new Date(snapshotTime)) {
                    utils.log(`New snapshot available for device ${deviceSN}, loading from disk.`, 'debug');

                    isPictureRecent = false;
                }

                const snapshot = utils.loadSnapshotFromDisk(deviceSN);
                if (snapshot) {
                    utils.log(`Replacing picture data with snapshot for device ${deviceSN}`, 'debug');
                    // Return snapshot data in expected format
                    return {
                        "data": {
                            "type": "Buffer",
                            "data": Array.from(snapshot)
                        },
                        "type": {
                            "ext": "jpg",
                            "mime": "image/jpeg"
                        },
                        "eventData": {
                            "type": "Buffer",
                            "data": Array.from(properties.data)
                        },
                        "eventType": {
                            "ext": properties.type.ext,
                            "mime": properties.type.mime
                        },
                        "isSnapshot": true,
                        "isRecent": isPictureRecent ? "event" : "snapshot"
                    }
                }
            }
        }
    } catch (error) {
        utils.log(`❌ Error checking picture property for device ${deviceSN}: ${error.message}`, 'error');
    }

    return properties;
}

/**
 * Is Connected
 * Checks if Eufy client is logged in
 * @returns {boolean} True if connected, false otherwise
 */
function isConnected() {
    return !!eufyClient && loggedIn && eufyClient.loggedIn;
}

/**
 * Close Connection
 * Gracefully closes connection to Eufy Security system
 * @returns {Promise} Promise that resolves when connection is closed
 */
async function close() {
    snapshots.stop();
    if (eufyClient) {
        utils.log('Closing connection to Eufy...', 'info');
        stopActiveStream();
        currentStreamingSN = null;
        loggedIn = false;
        loginState = { status: 'idle' };
        stations.clear();
        devices.clear();
        const client = eufyClient;
        eufyClient = null;
        return await client.disconnect();
    } else {
        utils.log('Eufy client is not initialized.', 'warn');
        return Promise.resolve();
    }
}

/**
 * Module Exports
 * Exposes Eufy client management functions
 */
module.exports = {
    connect,
    isConnected,
    getLoginState,
    setCaptcha,
    setVerifyCode,
    startStreamForDevice,
    stopStreamForDevice,
    captureSnapshot: snapshots.capture,
    getCachedSnapshot,
    getViewerState,
    getEventThumbnail: (recordId) => events.getThumbnail(recordId),
    getEventCropPicture: (pictureId) => events.getCropPicture(pictureId),
    close
};

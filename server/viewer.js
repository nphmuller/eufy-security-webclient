// Include just the selected camera's JPEG in the first response. The browser
// can paint it while the player scripts and WebSocket are still loading.
function renderViewer(template, state, cookie, getCachedSnapshot) {
    let image = 'hidden';
    if (state) {
        const preferred = /(?:^|;\s*)eufyWebClientLastDevice=([A-Za-z0-9]+)(?:;|$)/.exec(cookie)?.[1];
        const sn = state.cameras.includes(preferred) ? preferred : state.cameras[0];
        if (sn && /^[A-Za-z0-9]+$/.test(sn)) {
            const snapshot = getCachedSnapshot(sn);
            if (snapshot) {
                const time = Date.parse(snapshot.capturedAt);
                image = `data-camera="${sn}" src="data:image/jpeg;base64,${snapshot.jpeg.toString('base64')}"`;
                if (Number.isFinite(time)) image += ` data-time="${time}"`;
            }
        }
    }

    // Camera names are user-provided. Keep them inside the JSON script element.
    const json = JSON.stringify(state).replace(/</g, '\\u003c');
    return template.replace('{{snapshot}}', () => image).replace('{{viewerState}}', () => json);
}

module.exports = { renderViewer };

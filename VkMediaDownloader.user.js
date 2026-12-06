// ==UserScript==
// @name         VK Media Downloader
// @namespace    https://github.com/medneem/VkMediaDownloader
// @version      0.1.4
// @description  Добавляет скачивание MP3 и битрейт к трекам в разделе «Моя музыка» VK.
// @updateURL    https://raw.githubusercontent.com/medneem/VkMediaDownloader/main/VkMediaDownloader.user.js
// @downloadURL  https://raw.githubusercontent.com/medneem/VkMediaDownloader/main/VkMediaDownloader.user.js
// @match        https://vk.ru/*audios*
// @match        https://vk.com/*audios*
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    const rowSelector = '[data-audio-id]';
    const buttonSelector = '.vkmd-download';
    const bitrateSelector = '.vkmd-bitrate';
    // VK can render the same components with or without test IDs.
    const actionsSelector = '[data-testid="audiorow-actions"] > div, .vkit-F4cjYq > div';
    const durationSelector = '.vkit-s6OAGS';
    const standardBitrates = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 192, 224, 256, 320];
    const mpeg1Layer3Rates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const mpeg2Layer3Rates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const cdn = 'https://cdn.jsdelivr.net/npm';
    const ffmpegPackage = `${cdn}/@ffmpeg/ffmpeg@0.12.15/dist/esm`;
    const ffmpegCore = `${cdn}/@ffmpeg/core@0.12.10/dist/esm`;
    let downloading = false;
    let status;
    let statusTimer;

    const style = document.createElement('style');
    style.textContent = `
        ${buttonSelector} {
            display: grid;
            place-items: center;
            align-self: center;
            flex: 0 0 24px;
            width: 24px;
            height: 24px;
            padding: 0;
            border: 0;
            border-radius: 4px;
            background: transparent;
            color: var(--vkui--color_icon_secondary, #818c99);
            cursor: pointer;
            pointer-events: auto;
        }
        ${buttonSelector}:hover, ${buttonSelector}:focus-visible {
            background: var(--vkui--color_background_secondary, #e8ebee);
            color: var(--vkui--color_icon_accent, #2688eb);
        }
        ${buttonSelector}[aria-busy="true"] { opacity: .5; cursor: progress; }
        .vkmd-duration {
            display: inline-flex;
            align-items: baseline;
        }
        ${bitrateSelector} {
            align-self: center;
            color: var(--vkui--color_text_secondary, #818c99);
            font-size: 12px;
            white-space: nowrap;
        }
        ${bitrateSelector}:empty { display: none; }
        .vkmd-duration > ${bitrateSelector} { margin-inline-end: 8px; }
        .vkmd-status {
            position: fixed;
            inset-inline-end: 20px;
            bottom: 20px;
            z-index: 10000;
            max-width: min(360px, calc(100vw - 56px));
            padding: 12px 16px;
            border-radius: 10px;
            background: #222;
            color: white;
            font: 14px/1.4 system-ui, sans-serif;
            pointer-events: none;
        }
    `;
    document.head.append(style);

    function showStatus(message, duration = 0) {
        if (!status?.isConnected) {
            status = document.createElement('div');
            status.className = 'vkmd-status';
            status.setAttribute('role', 'status');
            document.body.append(status);
        }
        clearTimeout(statusTimer);
        status.hidden = false;
        status.textContent = message;
        if (duration) {
            statusTimer = setTimeout(() => { status.hidden = true; }, duration);
        }
    }

    function readTrack(row) {
        // The VK component owning the row has the track and its playback sources.
        const pageRow = unsafeWindow.Element.prototype.closest.call(row, rowSelector);
        const fiberKey = Object.keys(pageRow).find(key => key.startsWith('__reactFiber$'));
        for (let fiber = pageRow[fiberKey]; fiber; fiber = fiber.return) {
            const data = fiber.memoizedProps?.track?.data;
            const audio = data?.apiAudio;
            if (audio && `${audio.owner_id}_${audio.id}` === row.dataset.audioId) {
                return data.isBlocked ? null : audio;
            }
        }
        return null;
    }

    function mediaUrl(value, base) {
        if (typeof value !== 'string' || !value || value.includes('audio_api_unavailable')) return null;

        let url;
        try {
            url = new URL(value, base);
        } catch {
            return null;
        }
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !/(^|\.)(vkuseraudio\.ru|okcdn\.ru)$/i.test(url.hostname)) return null;

        return url.href;
    }

    async function fetchMedia(url) {
        const response = await fetch(url, {
            credentials: 'omit',
            signal: AbortSignal.timeout(25000),
        });
        if (!response.ok || !mediaUrl(response.url)) {
            throw new Error('Сервер VK не отдал аудио.');
        }
        return response;
    }

    function sources(audio) {
        const streams = Array.isArray(audio.audio_streams) ? audio.audio_streams : [];
        return [
            { type: 'mp3', url: audio.url },
            ...['mp3', 'aac', 'aac_low', 'hls_ts'].flatMap(type =>
                streams.filter(stream => stream?.type === type).flatMap(stream => [
                    { type, url: stream.url },
                    { type, url: stream.fallback_url },
                ])
            ),
        ];
    }

    async function readHls(url) {
        const response = await fetchMedia(url);
        const lines = (await response.text()).split(/\r?\n/).map(line => line.trim());
        if (lines[0] !== '#EXTM3U' || !lines.includes('#EXT-X-ENDLIST') ||
            lines.some(line => /^#EXT-X-(?:KEY|SESSION-KEY|MAP|BYTERANGE|STREAM-INF):/.test(line))) {
            throw new Error('Этот HLS-поток не поддерживается.');
        }

        const segments = [];
        const playlist = lines.map(line => {
            if (!line || line.startsWith('#')) return line;
            const segment = mediaUrl(line, response.url);
            if (!segment) throw new Error('Некорректный адрес сегмента.');
            const name = `segment-${segments.length}.ts`;
            segments.push({ name, url: segment });
            return name;
        });
        if (!segments.length || segments.length > 256) {
            throw new Error('Неподдерживаемое количество сегментов.');
        }
        const files = [{ name: 'input.m3u8', bytes: new TextEncoder().encode(playlist.join('\n')) }];
        for (let offset = 0; offset < segments.length; offset += 4) {
            const batch = segments.slice(offset, offset + 4);
            files.push(...await Promise.all(batch.map(async segment => ({
                name: segment.name,
                bytes: new Uint8Array(await (await fetchMedia(segment.url)).arrayBuffer()),
            }))));
        }
        return files;
    }

    async function convertToMp3(files) {
        showStatus('Конвертация в MP3…');
        const { FFmpeg } = await import(`${ffmpegPackage}/index.js`);
        const ffmpeg = new FFmpeg();
        const workerUrl = URL.createObjectURL(new Blob(
            [`import ${JSON.stringify(`${ffmpegPackage}/worker.js`)};`],
            { type: 'text/javascript' }
        ));
        let loadTimer;
        try {
            const workerTimeout = new Promise((_, reject) => {
                loadTimer = setTimeout(() => reject(new Error('Не удалось запустить FFmpeg.')), 45000);
            });
            await Promise.race([
                ffmpeg.load({
                    classWorkerURL: workerUrl,
                    coreURL: `${ffmpegCore}/ffmpeg-core.js`,
                    wasmURL: `${ffmpegCore}/ffmpeg-core.wasm`,
                }),
                workerTimeout,
            ]);
            clearTimeout(loadTimer);
            for (const { name, bytes } of files) {
                await ffmpeg.writeFile(name, bytes);
            }
            const exitCode = await ffmpeg.exec([
                '-i', files[0].name, '-map', '0:a:0', '-c:a', 'libmp3lame', '-q:a', '2', 'output.mp3',
            ], 120000);
            if (exitCode !== 0) throw new Error('FFmpeg не смог конвертировать трек.');
            return new Blob([await ffmpeg.readFile('output.mp3')], { type: 'audio/mpeg' });
        } finally {
            clearTimeout(loadTimer);
            ffmpeg.terminate();
            URL.revokeObjectURL(workerUrl);
        }
    }

    async function downloadAudio(audio) {
        const tried = new Set();
        let lastError;
        for (const source of sources(audio)) {
            const url = mediaUrl(source.url);
            if (!url || tried.has(url)) continue;
            tried.add(url);
            try {
                if (source.type === 'hls_ts') return await convertToMp3(await readHls(url));

                const response = await fetchMedia(url);
                const type = response.headers.get('content-type')?.split(';')[0];
                if (type === 'audio/mpeg') return await response.blob();
                if (type === 'audio/mp4' || type === 'audio/aac') {
                    const name = type === 'audio/aac' ? 'input.aac' : 'input.m4a';
                    const bytes = new Uint8Array(await response.arrayBuffer());
                    return await convertToMp3([{ name, bytes }]);
                }
                await response.body?.cancel();
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError ?? new Error('Доступный источник аудио не найден.');
    }

    function saveMp3(blob, audio) {
        const name = [audio.artist, audio.title].filter(Boolean).join(' — ')
            .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
            .slice(0, 160).replace(/[. ]+$/, '') || 'Трек';
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${name}.mp3`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    async function onDownload(event, container) {
        event.preventDefault();
        event.stopPropagation();
        if (downloading) return;

        const button = event.currentTarget;
        const audio = readTrack(container);
        if (!audio) {
            showStatus('Этот трек недоступен для скачивания.', 5000);
            return;
        }
        downloading = true;
        button.setAttribute('aria-busy', 'true');
        showStatus('Загрузка трека…');
        try {
            saveMp3(await downloadAudio(audio), audio);
            showStatus('MP3 передан браузеру для сохранения.', 3000);
        } catch {
            showStatus('Не удалось скачать трек. Попробуйте ещё раз.', 5000);
        } finally {
            downloading = false;
            button.removeAttribute('aria-busy');
        }
    }

    function addButton(group, container) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = buttonSelector.slice(1);
        button.title = 'Скачать MP3';
        button.setAttribute('aria-label', button.title);

        const svgNs = 'http://www.w3.org/2000/svg';
        const icon = document.createElementNS(svgNs, 'svg');
        icon.setAttribute('viewBox', '0 0 24 24');
        icon.setAttribute('width', '22');
        icon.setAttribute('height', '22');
        icon.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS(svgNs, 'path');
        path.setAttribute('d', 'M12 3.5v11m-4-4 4 4 4-4M5 15v4a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-4');
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.8');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        icon.append(path);
        button.append(icon);
        button.addEventListener('click', event => onDownload(event, container));
        const menu = group.querySelector('[data-testid="MusicAudio_MenuButton"], .vkuiIcon--more_20');
        const menuItem = Array.from(group.children).find(child => child.contains(menu));
        group.insertBefore(button, menuItem ?? null);
    }

    function formatBitrate(bytes, duration) {
        const average = bytes * 8 / duration / 1000;
        const nearest = standardBitrates.reduce((best, rate) =>
            Math.abs(rate - average) < Math.abs(best - average) ? rate : best
        );
        const bitrate = Math.abs(nearest - average) <= 10 ? nearest : Math.round(average);
        return `${bitrate} кбит/с`;
    }

    function mp3Frame(bytes, offset) {
        const flags = bytes[offset + 1];
        const version = (flags >> 3) & 3;
        if (offset + 4 > bytes.length || bytes[offset] !== 0xff ||
            (flags & 0xe6) !== 0xe2 || version === 1) return null;

        const settings = bytes[offset + 2];
        const mpeg1 = version === 3;
        const bitrate = (mpeg1 ? mpeg1Layer3Rates : mpeg2Layer3Rates)[settings >> 4];
        const sampleRate = [44100, 48000, 32000][(settings >> 2) & 3] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
        if (!bitrate || !sampleRate) return null;

        const mono = (bytes[offset + 3] >> 6) === 3;
        const crcSize = flags & 1 ? 0 : 2;
        const sideInfoSize = mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
        return {
            bitrate,
            length: Math.floor((mpeg1 ? 144000 : 72000) * bitrate / sampleRate) + ((settings >> 1) & 1),
            xingOffset: offset + 4 + crcSize + sideInfoSize,
        };
    }

    function mp3Mode(bytes, offset) {
        const firstFrame = mp3Frame(bytes, offset);
        if (!firstFrame) return '';

        const marker = String.fromCharCode(...bytes.subarray(firstFrame.xingOffset, firstFrame.xingOffset + 4));
        if (marker === 'Info') return 'cb';
        const vbri = String.fromCharCode(...bytes.subarray(offset + 36, offset + 40));
        if (marker === 'Xing' || vbri === 'VBRI') return 'vb';

        for (let nextOffset = offset + firstFrame.length; nextOffset < bytes.length;) {
            const frame = mp3Frame(bytes, nextOffset);
            if (!frame) break;
            if (frame.bitrate !== firstFrame.bitrate) return 'vb';
            nextOffset += frame.length;
        }
        return '';
    }

    async function readMp3Range(url, offset) {
        const response = await fetch(url, {
            headers: { Range: `bytes=${offset}-${offset + 16383}` },
            credentials: 'omit',
            signal: AbortSignal.timeout(8000),
        });
        if (response.status !== 206 || !mediaUrl(response.url)) {
            await response.body?.cancel();
            return new Uint8Array();
        }
        return new Uint8Array(await response.arrayBuffer());
    }

    async function readMp3Mode(url, size) {
        try {
            let bytes = await readMp3Range(url, 0);
            let offset = 0;
            if (bytes.length >= 10 && String.fromCharCode(...bytes.subarray(0, 3)) === 'ID3') {
                // ID3v2 stores its size in four seven-bit bytes, excluding the header and optional footer.
                const tagSize = bytes.subarray(6, 10).reduce((total, byte) => total * 128 + (byte & 127), 0);
                const footerSize = bytes[3] === 4 && (bytes[5] & 16) ? 10 : 0;
                offset = 10 + tagSize + footerSize;
                if (offset >= size) return '';
                if (offset + 4096 > bytes.length && size > bytes.length) {
                    bytes = await readMp3Range(url, offset);
                    offset = 0;
                }
            }
            return mp3Mode(bytes, offset);
        } catch {
            return '';
        }
    }

    async function readBitrate(audio) {
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return '';

        const url = sources(audio)
            .filter(source => source.type === 'mp3')
            .map(source => mediaUrl(source.url))
            .find(Boolean);
        if (!url) return '';

        try {
            const response = await fetch(url, {
                method: 'HEAD',
                credentials: 'omit',
                signal: AbortSignal.timeout(8000),
            });
            const bytes = Number(response.headers.get('content-length'));
            const type = response.headers.get('content-type')?.split(';')[0];
            if (response.ok && mediaUrl(response.url) && type?.startsWith('audio/') && bytes > 0) {
                const mode = type === 'audio/mpeg' ? await readMp3Mode(url, bytes) : '';
                return [formatBitrate(bytes, audio.duration), mode].filter(Boolean).join(' ');
            }
        } catch {
            // Some CDNs don't return the file size on HEAD.
        }
        return '';
    }

    const trackBitrates = new WeakMap();
    const pendingBitrates = new Set();
    let activeBitrates = 0;

    function updateBitrate(row, bitrate) {
        row.querySelectorAll(bitrateSelector).forEach(label => {
            if (label.textContent !== bitrate) label.textContent = bitrate;
        });
    }

    function loadVisibleBitrates() {
        for (const row of pendingBitrates) {
            if (activeBitrates >= 4) break;
            pendingBitrates.delete(row);
            if (!row.isConnected) continue;

            const state = trackBitrates.get(row);
            const audio = readTrack(row);
            if (!audio || !state) continue;

            activeBitrates++;
            bitrateObserver.unobserve(row);
            readBitrate(audio).then(bitrate => {
                state.bitrate = bitrate;
                if (trackBitrates.get(row) === state) updateBitrate(row, bitrate);
            }).finally(() => {
                activeBitrates--;
                loadVisibleBitrates();
            });
        }
    }

    const bitrateObserver = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
            if (isIntersecting) pendingBitrates.add(target);
            else pendingBitrates.delete(target);
        }
        loadVisibleBitrates();
    });

    function addBitrateLabel(parent) {
        if (parent.querySelector(`:scope > ${bitrateSelector}`)) return;

        const label = document.createElement('span');
        label.className = bitrateSelector.slice(1);
        label.title = 'Средний битрейт исходного файла. vb — переменный, cb — постоянный';
        parent.prepend(label);
    }

    function refreshRow(row) {
        const duration = row.querySelector('[data-testid="MusicTrackRow_Duration"]')?.parentElement
            ?? row.querySelector(durationSelector);
        if (duration) {
            duration.classList.add('vkmd-duration');
            addBitrateLabel(duration);
        }
        const group = row.querySelector(actionsSelector);
        if (group) {
            addBitrateLabel(group);
            if (!group.querySelector(buttonSelector)) addButton(group, row);
        }

        const state = trackBitrates.get(row);
        if (state?.id === row.dataset.audioId) {
            updateBitrate(row, state.bitrate);
        } else {
            trackBitrates.set(row, { id: row.dataset.audioId, bitrate: '' });
            updateBitrate(row, '');
            bitrateObserver.unobserve(row);
            bitrateObserver.observe(row);
        }
    }

    function scan(root) {
        if (root.matches?.(rowSelector)) refreshRow(root);
        root.querySelectorAll(rowSelector).forEach(refreshRow);
    }

    scan(document);
    new MutationObserver(records => {
        for (const record of records) {
            const row = record.target.closest(rowSelector);
            if (row) {
                refreshRow(row);
                continue;
            }
            if (record.type === 'attributes') scan(record.target);
            for (const node of record.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE) scan(node);
            }
        }
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-audio-id'] });
})();

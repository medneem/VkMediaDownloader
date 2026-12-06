// ==UserScript==
// @name         VK Media Downloader
// @namespace    https://github.com/medneem/VkMediaDownloader
// @version      0.1.7
// @description  Добавляет скачивание MP3 и битрейт к трекам в разделе «Моя музыка» VK.
// @updateURL    https://raw.githubusercontent.com/medneem/VkMediaDownloader/main/VkMediaDownloader.user.js
// @downloadURL  https://raw.githubusercontent.com/medneem/VkMediaDownloader/main/VkMediaDownloader.user.js
// @match        https://vk.ru/*audios*
// @match        https://vk.com/*audios*
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

// Изолирует состояние скрипта от кода страницы и запускает наблюдение за списком треков.
(() => {
    'use strict';

    const rowSelector = '[data-audio-id]';
    const buttonSelector = '.vkmd-download';
    const bitrateSelector = '.vkmd-bitrate';
    const actionsSelector = '[data-testid="audiorow-actions"] > div';
    const menuSelector = '[data-testid="MusicAudio_MenuButton"]';
    const moreIconSelector = 'svg[class*="vkuiIcon--more_"]';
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

    /**
     * Показывает сообщение о ходе загрузки или её результате в общем уведомлении.
     * duration задаёт время показа в миллисекундах; при нуле оно остаётся до следующего сообщения.
     */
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

    /**
     * Читает данные трека из React-компонента VK, которому принадлежит строка.
     * Сверяет идентификаторы владельца и записи с data-audio-id. Возвращает null,
     * если подходящий трек не найден или VK пометил его как заблокированный.
     */
    function readTrack(row) {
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

    /**
     * Приводит абсолютную или относительную ссылку на аудио к полному URL.
     * Относительная ссылка разрешается относительно base. Допускаются только HTTPS-адреса
     * известных медиасерверов VK без учётных данных и нестандартного порта.
     */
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

    /**
     * Запрашивает медиафайл без отправки cookies и с ограничением времени ожидания.
     * Проверяет HTTP-статус и конечный адрес после перенаправлений перед чтением ответа.
     */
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

    /**
     * Собирает ссылки на источники трека в порядке попыток скачивания:
     * прямой URL, затем MP3, AAC, AAC пониженного качества и HLS с TS-сегментами.
     * Для каждого потока основной адрес идёт перед резервным.
     */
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

    /**
     * Загружает конечный незашифрованный HLS-плейлист с отдельными TS-сегментами.
     * Проверяет ссылки, скачивает сегменты по четыре и заменяет URL в плейлисте
     * локальными именами. Возвращает плейлист первым в списке файлов для FFmpeg.
     */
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

    /**
     * Запускает FFmpeg.wasm в отдельном воркере только на время конвертации.
     * Помещает входные файлы в его виртуальную файловую систему, читает полученный MP3
     * и освобождает воркер и временный URL даже при ошибке.
     */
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

    /**
     * Перебирает доступные адреса трека, пропуская недопустимые и уже проверенные.
     * Возвращает готовый MP3 без перекодирования, а AAC и поддерживаемый HLS конвертирует.
     * Если попытка не удалась, пробует следующий источник и в конце сообщает об ошибке.
     */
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

    /**
     * Передаёт MP3 браузеру через временную ссылку с атрибутом download.
     * Составляет имя из исполнителя и названия, убирает недопустимые символы
     * и отзывает временный URL с задержкой, чтобы браузер успел начать загрузку.
     */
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

    /**
     * Обрабатывает клик по кнопке скачивания и останавливает его всплытие к плееру VK.
     * Читает данные трека в момент клика, допускает только одну загрузку за раз
     * и сбрасывает состояние кнопки как после успеха, так и после ошибки.
     */
    async function onDownload(event, row) {
        event.preventDefault();
        event.stopPropagation();
        if (downloading) return;

        const button = event.currentTarget;
        const audio = readTrack(row);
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

    /**
     * Создаёт кнопку со значком и доступным названием «Скачать MP3».
     * Связывает её со строкой трека и вставляет в штатную группу перед меню «…»;
     * если меню не найдено, добавляет кнопку в конец группы.
     */
    function addButton(group, row, menu) {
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
        button.addEventListener('click', event => onDownload(event, row));
        const menuItem = menu && Array.from(group.children).find(child => child.contains(menu));
        group.insertBefore(button, menuItem ?? null);
    }

    /**
     * Вычисляет средний битрейт в кбит/с по размеру в байтах и длительности в секундах.
     * Если до ближайшего стандартного значения не больше 10 кбит/с, выводит его.
     * Иначе округляет вычисленное значение до целого.
     */
    function formatBitrate(bytes, duration) {
        const average = bytes * 8 / duration / 1000;
        const nearest = standardBitrates.reduce((best, rate) =>
            Math.abs(rate - average) < Math.abs(best - average) ? rate : best
        );
        const bitrate = Math.abs(nearest - average) <= 10 ? nearest : Math.round(average);
        return `${bitrate} kb\\s`;
    }

    /**
     * Разбирает заголовок кадра MPEG Layer III по указанному смещению.
     * Возвращает битрейт, длину кадра для перехода к следующему и позицию маркера Xing/Info.
     * Для неполного или неподдерживаемого заголовка возвращает null.
     */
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

    /**
     * Определяет режим MP3 по маркерам первого кадра: Info даёт «cb», Xing и VBRI — «vb».
     * Если маркера нет, ищет различия битрейта между доступными кадрами.
     * Одинаковые кадры в коротком фрагменте не доказывают постоянный битрейт всего файла.
     */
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

    /**
     * Запрашивает до 16 КиБ MP3 начиная с заданного смещения.
     * Если сервер игнорирует Range или перенаправляет на недопустимый адрес,
     * отменяет чтение ответа и возвращает пустой массив.
     */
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

    /**
     * Находит начало первого кадра MP3 за тегом ID3v2, если тег есть.
     * При большом теге запрашивает второй фрагмент с начала аудиоданных.
     * Возвращает пустую строку, если режим невозможно определить или запрос не удался.
     */
    async function readMp3Mode(url, size) {
        try {
            let bytes = await readMp3Range(url, 0);
            let offset = 0;
            if (bytes.length >= 10 && String.fromCharCode(...bytes.subarray(0, 3)) === 'ID3') {
                // В ID3v2 размер записан в четырёх семибитных байтах без учёта заголовка и необязательного футера.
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

    /**
     * Узнаёт размер исходного аудио через HEAD и рассчитывает средний битрейт.
     * Для MP3 ставит «vb» или «cb» перед числом, если фрагмента файла достаточно
     * для распознавания режима. При отсутствии размера или длительности метка остаётся пустой.
     */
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
                return [mode, formatBitrate(bytes, audio.duration)].filter(Boolean).join(' ');
            }
        } catch {
            // Если медиасервер не отвечает на HEAD, показать битрейт без размера нельзя.
        }
        return '';
    }

    const trackBitrates = new WeakMap();
    const pendingBitrates = new Set();
    let activeBitrates = 0;

    /**
     * Обновляет обе метки битрейта в строке: рядом со временем и в группе действий.
     * Записывает текст только если он изменился, чтобы не создавать лишние изменения DOM.
     */
    function updateBitrate(row, bitrate) {
        row.querySelectorAll(bitrateSelector).forEach(label => {
            if (label.textContent !== bitrate) label.textContent = bitrate;
        });
    }

    /**
     * Запускает определение битрейта для видимых строк, максимум для четырёх одновременно.
     * Сохраняет результат в состоянии строки и проверяет, не подставил ли VK другой трек
     * в тот же элемент, пока запросы выполнялись.
     */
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

    // Ставит в очередь только видимые строки и убирает их из очереди, если их прокрутили.
    const bitrateObserver = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
            if (isIntersecting) pendingBitrates.add(target);
            else pendingBitrates.delete(target);
        }
        loadVisibleBitrates();
    });

    /**
     * Создаёт пустую метку битрейта с пояснением «vb» и «cb».
     * При повторной обработке контейнера оставляет существующую метку.
     */
    function addBitrateLabel(parent) {
        if (parent.querySelector(`:scope > ${bitrateSelector}`)) return;

        const label = document.createElement('span');
        label.className = bitrateSelector.slice(1);
        label.title = 'Средний битрейт исходного файла. vb — переменный, cb — постоянный';
        parent.prepend(label);
    }

    /**
     * Находит контейнер длительности по тестовому атрибуту или по тексту времени в строке.
     * Без атрибута учитывает только некликабельные конечные элементы формата М:СС или Ч:ММ:СС,
     * чтобы не спутать время с названием трека или кнопкой. При неоднозначности возвращает null.
     */
    function findDurationContainer(row) {
        const duration = row.querySelector('[data-testid="MusicTrackRow_Duration"]');
        if (duration) return duration.parentElement;

        const candidates = Array.from(row.querySelectorAll('time, span')).filter(element =>
            element.childElementCount === 0 &&
            /^[0-9]+(?::[0-5][0-9]){1,2}$/.test(element.textContent.trim()) &&
            !element.closest('a, button, [role="button"], [role="group"]')
        );
        return candidates.length === 1 ? candidates[0].parentElement : null;
    }

    /**
     * Добавляет в строку кнопку и метки, когда VK отрисовал нужные элементы.
     * Ищет группу действий по роли вокруг меню «…», а при необходимости — по data-testid.
     * Восстанавливает сохранённый битрейт после перерисовки и сбрасывает его при смене трека.
     */
    function refreshRow(row) {
        const duration = findDurationContainer(row);
        if (duration) {
            duration.classList.add('vkmd-duration');
            addBitrateLabel(duration);
        }
        // Роль группы вокруг меню сохраняется и в разметке без тестовых атрибутов.
        const menu = row.querySelector(menuSelector) ?? row.querySelector(moreIconSelector)?.closest('button');
        const menuGroup = menu?.closest('[role="group"]');
        const group = menuGroup && row.contains(menuGroup) ? menuGroup : row.querySelector(actionsSelector);
        if (group) {
            addBitrateLabel(group);
            if (!group.querySelector(buttonSelector)) addButton(group, row, menu);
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

    /**
     * Обрабатывает строки внутри переданного документа или элемента.
     * Если сам элемент — строка трека, обрабатывает и её, поскольку querySelectorAll ищет потомков.
     */
    function scan(root) {
        if (root.matches?.(rowSelector)) refreshRow(root);
        root.querySelectorAll(rowSelector).forEach(refreshRow);
    }

    scan(document);
    // Подхватывает новые треки, появление группы при наведении и повторное использование строк VK.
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

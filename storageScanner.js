/**
 * @file storageScanner.js
 * @description Honor Phone Music Player grade local file system scanner for KINETIX.
 * Fully optimized for mobile Android/Chrome and Desktop browsers.
 *
 * Supported Formats Whitelist:
 * ['.mp3', '.m4a', '.wav', '.amr', '.awb', '.ogg', '.aac', '.mka', '.flac', '.ape', '.3gp', '.3g2', '.mid', '.smf', '.xmf']
 *
 * Robust mobile audio file detection, ID3/Vorbis comment metadata extraction,
 * and zero-interrupt IndexedDB binary Blob offline caching.
 */

(function (root, factory) {
  const lib = factory();
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = lib;
  } else {
    root.storageScanner = lib;
    root.KinetixStorageScanner = lib;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  // Honor Phone Music Player Grade Whitelist
  // Covers every format a mobile browser or WebView may encounter.
  // Case-insensitive matching is enforced via getExtension().
  const HONOR_AUDIO_EXTENSIONS = [
    '.mp3', '.m4a', '.wav', '.amr', '.awb', '.ogg', '.aac',
    '.mka', '.flac', '.ape', '.3gp', '.3g2', '.mid', '.smf', '.xmf',
    '.opus', '.webm', '.wma'
  ];

  const SUPPORTED_EXTS = new Set(
    HONOR_AUDIO_EXTENSIONS.map(function (ext) { return ext.replace(/^\./, '').toLowerCase(); })
  );

  // Broad mobile & desktop audio file filter for HTML file inputs.
  // Leading 'audio/*' makes Android Chrome open its native Audio Picker.
  // All 18 whitelisted extensions are listed explicitly for WebViews that ignore MIME.
  const FILE_INPUT_ACCEPT = [
    'audio/*',
    '.mp3', '.flac', '.wav', '.m4a', '.aac', '.ogg', '.opus',
    '.webm', '.wma', '.amr', '.awb', '.mka', '.ape',
    '.3gp', '.3g2', '.mid', '.smf', '.xmf'
  ].join(', ');

  let lastScanStats = null;

  function createScanStats(overrides) {
    return Object.assign({
      selected: 0,
      matched: 0,
      indexed: 0,
      skippedUnsupported: 0,
      skippedEmpty: 0,
      skippedDRM: 0,
      cancelled: false,
      pickerBlocked: false,
      emptyFolder: false
    }, overrides || {});
  }

  function attachScanStats(tracks, stats) {
    lastScanStats = stats;
    try {
      Object.defineProperty(tracks, 'scanStats', {
        value: stats,
        enumerable: false,
        configurable: true,
        writable: true
      });
    } catch {
      tracks.scanStats = stats;
    }
    return tracks;
  }

  // Mobile environment detection
  // Three signals, any one is sufficient:
  //  1. Classic mobile UA string
  //  2. Touch-primary device without File System Access API (Android Chrome / WebView)
  //  3. Narrow viewport (phone / small tablet) — catches iPad/Android in desktop-UA mode
  const isMobile = (function () {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const mobileRegex = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i;
    if (mobileRegex.test(ua)) return true;
    // Touch primary + no FSA (Android Chrome / WebView)
    if (navigator.maxTouchPoints > 1 && !('showDirectoryPicker' in window)) return true;
    // Narrow screen — treat as mobile regardless of UA
    if (typeof window !== 'undefined' && window.screen && window.screen.width < 768) return true;
    return false;
  })();

  function getExtension(name) {
    if (!name) return '';
    // Strip optional query/hash fragments from content URI display names
    const clean = String(name).split('?')[0].split('#')[0].trim();
    const parts = clean.split('.');
    return parts.length > 1 ? parts[parts.length - 1].toLowerCase().trim() : '';
  }

  function inferMimeFromExt(ext) {
    const map = {
      mp3: 'audio/mpeg',
      flac: 'audio/flac',
      wav: 'audio/wav',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      ogg: 'audio/ogg',
      opus: 'audio/opus',
      webm: 'audio/webm',
      wma: 'audio/x-ms-wma',
      amr: 'audio/amr',
      awb: 'audio/amr-wb',
      mka: 'audio/x-matroska',
      ape: 'audio/x-ape',
      '3gp': 'audio/3gpp',
      '3g2': 'audio/3gpp2',
      mid: 'audio/midi',
      smf: 'audio/midi',
      xmf: 'audio/mobile-xmf'
    };
    return map[ext] || 'audio/mpeg';
  }

  function isAudioFile(file) {
    if (!file) return false;
    // Some Android WebViews deliver 0-byte placeholders for inaccessible items — skip those.
    if (typeof file.size === 'number' && file.size <= 0) return false;

    const ext = getExtension(file.name);
    // Extension match is primary on mobile/WebView where MIME is often blank or generic.
    if (ext && SUPPORTED_EXTS.has(ext)) return true;

    const type = (file.type || '').toLowerCase();
    if (type.startsWith('audio/')) return true;
    // Android sometimes tags .m4a/.ogg/.3gp/.webm/.wma with video/ or application/ MIME
    if (
      type.includes('ogg') ||
      type.includes('mp4') ||
      type.includes('3gp') ||
      type.includes('aac') ||
      type.includes('flac') ||
      type.includes('webm') ||
      type.includes('wma') ||
      type.includes('x-ms')
    ) {
      return true;
    }
    if (type === 'application/octet-stream' && ext && SUPPORTED_EXTS.has(ext)) return true;

    return false;
  }

  function isEncryptedTrack(buffer, ext) {
    if (['m4p', 'drm'].includes(ext)) return true;
    if (!buffer || buffer.byteLength < 4) return false;
    const bytes = new Uint8Array(buffer);

    // Common proprietary encrypted audio headers
    // NCM (CTENFDAM)
    if (bytes[0] === 0x43 && bytes[1] === 0x54 && bytes[2] === 0x45 && bytes[3] === 0x4e) return true;
    // KGM / KGMOR (0x7c, 0xd5, 0x32, 0xeb)
    if (bytes[0] === 0x7c && bytes[1] === 0xd5 && bytes[2] === 0x32 && bytes[3] === 0xeb) return true;

    // Fast check for DRM signatures like 'drms', 'sinf', 'enca', 'encv'
    let str = '';
    const maxLen = Math.min(bytes.length, 64);
    for (let i = 0; i < maxLen; i++) {
      str += String.fromCharCode(bytes[i]);
    }
    if (str.includes('drms') || str.includes('sinf') || str.includes('enca') || str.includes('encv')) {
      return true;
    }

    return false;
  }

  function generateTrackId(file) {
    const raw = `${file.name}-${file.size}-${file.lastModified || 0}`;
    let hash = 0;
    for (let i = 0; i < raw.length; i++) {
      hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
    }
    return `track_${(hash >>> 0).toString(36)}_${file.size.toString(36)}`;
  }

  /**
   * Persist track into IndexedDB. If the browser/WebView rejects cloning a live
   * content:// File handle directly, copy the bytes into an in-memory Blob once
   * so offline playback continues working cleanly after reloads.
   */
  async function saveTrackToDB(db, track, file) {
    if (!db || typeof db.addTrack !== 'function') return;
    try {
      await db.addTrack(track);
    } catch (dbErr) {
      if (file && typeof file.arrayBuffer === 'function') {
        try {
          const buf = await file.arrayBuffer();
          const mime = (file.type && file.type.startsWith('audio/'))
            ? file.type
            : inferMimeFromExt(track.format);
          const clonedBlob = new Blob([buf], { type: mime });
          track.audioBlob = clonedBlob;
          track.file = clonedBlob;
          await db.addTrack(track);
          return;
        } catch (retryErr) {
          console.warn('[HonorScanner] DB blob fallback warning for', track.title, retryErr);
          return;
        }
      }
      console.warn('[HonorScanner] DB cache warning for', track.title, dbErr);
    }
  }

  async function processFiles(files, onProgress) {
    const parser = (typeof window !== 'undefined' && window.id3Parser) ? window.id3Parser : null;
    const db = (typeof window !== 'undefined' && window.kinetixDB) ? window.kinetixDB : null;

    const tracks = [];
    const total = files.length;
    let skippedFormat = 0;
    let skippedEmpty = 0;
    let skippedDRM = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];

      // 1. Safely ignore zero-byte or null files
      if (!file || (typeof file.size === 'number' && file.size <= 0)) {
        skippedEmpty++;
        console.warn('[HonorScanner] Safely ignoring zero-byte file:', file ? file.name : 'unknown');
        continue;
      }

      // 2. Validate format against Honor whitelist + MIME
      const ext = getExtension(file.name);
      if (!isAudioFile(file)) {
        skippedFormat++;
        console.warn('[HonorScanner] Safely ignoring unsupported format:', file.name, '| type:', file.type || 'empty');
        continue;
      }

      if (onProgress) {
        onProgress(i + 1, total, file.name);
      }

      try {
        // 3. Quick probe slice to detect encryption / unreadable files
        try {
          const probeSlice = file.slice(0, Math.min(file.size || 128, 128));
          const probeBuffer = await probeSlice.arrayBuffer();
          if (probeBuffer && isEncryptedTrack(probeBuffer, ext)) {
            skippedDRM++;
            console.warn('[HonorScanner] Safely ignoring encrypted/DRM track:', file.name);
            continue;
          }
        } catch (probeErr) {
          // If probe fails, continue attempting to parse or load
        }

        // 4. Extract audio metadata via id3Parser
        let meta = {
          title: file.name.replace(/\.[^/.]+$/, ''),
          artist: 'Unknown Artist',
          album: 'Unknown Album',
          duration: 0,
          coverArtBlob: null,
          format: ext || 'mp3'
        };

        if (parser && typeof parser.parseAudioFile === 'function') {
          try {
            meta = await parser.parseAudioFile(file);
          } catch (pErr) {
            console.warn('[HonorScanner] ID3 metadata fallback for:', file.name, pErr);
          }
        }

        let coverArtUrl = null;
        if (meta && meta.coverArtBlob instanceof Blob) {
          try {
            coverArtUrl = URL.createObjectURL(meta.coverArtBlob);
          } catch {
            coverArtUrl = null;
          }
        }

        // 5. Build track object with raw binary audio Blob attached for offline persistence
        const track = {
          id: generateTrackId(file),
          title: (meta && meta.title) ? meta.title : file.name.replace(/\.[^/.]+$/, ''),
          artist: (meta && meta.artist) ? meta.artist : 'Unknown Artist',
          album: (meta && meta.album) ? meta.album : 'Unknown Album',
          duration: (meta && meta.duration) ? meta.duration : 0,
          format: ext || (meta && meta.format) || 'mp3',
          fileName: file.name,
          filePath: file._relativePath || file.webkitRelativePath || file.name,
          fileSize: file.size || 0,
          coverArtBlob: (meta && meta.coverArtBlob) ? meta.coverArtBlob : null,
          coverArtUrl: coverArtUrl,
          file: file, // in-memory live reference
          audioBlob: file, // raw binary audio Blob for IndexedDB persistence
          fileHandle: file._fileHandle || null,
          addedAt: Date.now()
        };

        // 6. Automatically save raw binary audio Blob into IndexedDB
        await saveTrackToDB(db, track, file);

        tracks.push(track);
      } catch (err) {
        // Fallback: still load valid audio file into tracks & DB if metadata parsing threw
        console.warn('[HonorScanner] Metadata fallback for:', file.name, err);
        try {
          const fallbackTrack = {
            id: generateTrackId(file),
            title: file.name.replace(/\.[^/.]+$/, ''),
            artist: 'Unknown Artist',
            album: 'Local Audio',
            duration: 0,
            format: ext || 'mp3',
            fileName: file.name,
            filePath: file.name,
            fileSize: file.size || 0,
            coverArtBlob: null,
            coverArtUrl: null,
            file: file,
            audioBlob: file,
            fileHandle: null,
            addedAt: Date.now()
          };
          await saveTrackToDB(db, fallbackTrack, file);
          tracks.push(fallbackTrack);
        } catch {}
      }
    }

    const stats = createScanStats({
      selected: total,
      matched: tracks.length,
      indexed: tracks.length,
      skippedUnsupported: skippedFormat,
      skippedEmpty: skippedEmpty,
      skippedDRM: skippedDRM,
      cancelled: false
    });

    return attachScanStats(tracks, stats);
  }

  // ─── Auto-Targeted Recursive Directory Scanner ─────────────────────────────────

  async function collectFilesFromDirHandle(dirHandle, accumulator = [], depth = 0, onProgress = null, currentPath = '') {
    if (depth > 50) return accumulator;

    for await (const [name, handle] of dirHandle.entries()) {
      if (handle.kind === 'file') {
        const ext = getExtension(name);
        if (SUPPORTED_EXTS.has(ext)) {
          try {
            const file = await handle.getFile();
            if (file && file.size > 0) {
              file._fileHandle = handle;
              file._relativePath = currentPath ? `${currentPath}/${name}` : name;
              accumulator.push(file);
              if (onProgress && accumulator.length % 5 === 0) {
                onProgress(accumulator.length, 0, `Discovered ${accumulator.length} tracks (${name})…`);
              }
            }
          } catch (e) {
            console.warn('[HonorScanner] File read error:', name, e);
          }
        }
      } else if (handle.kind === 'directory') {
        const isSystemOrHidden = name.startsWith('.') || name.startsWith('$') ||
          name === 'node_modules' || name === 'System Volume Information' || name === '.thumbnails';
        if (!isSystemOrHidden) {
          const nextPath = currentPath ? `${currentPath}/${name}` : name;
          await collectFilesFromDirHandle(handle, accumulator, depth + 1, onProgress, nextPath);
        }
      }
    }
    return accumulator;
  }

  /**
   * Unified HTML <input type="file"> picker shared by mobile Add Files & fallback Scan Folder.
   * Handles mobile WebViews that omit the `cancel` event via a focus-return safeguard so
   * scanning state never hangs permanently.
   */
  function triggerFileInputPicker(options) {
    const inputId = options.inputId;
    const directory = !!options.directory;
    const onProgress = options.onProgress;

    return new Promise(function (resolve) {
      let input = document.getElementById(inputId);
      let created = false;

      if (!input) {
        input = document.createElement('input');
        input.type = 'file';
        input.id = inputId;
        created = true;
      }

      input.multiple = true;
      input.accept = FILE_INPUT_ACCEPT;

      // Only enable webkitdirectory on non-mobile browsers that genuinely support it.
      const supportsWebkitDir = ('webkitdirectory' in input);
      if (directory && !isMobile && supportsWebkitDir) {
        input.webkitdirectory = true;
        input.setAttribute('webkitdirectory', '');
        input.setAttribute('directory', '');
      } else {
        input.removeAttribute('webkitdirectory');
        input.removeAttribute('directory');
        input.webkitdirectory = false;
      }

      input.style.position = 'fixed';
      input.style.top = '-9999px';
      input.style.left = '-9999px';
      input.style.opacity = '0';
      input.style.pointerEvents = 'none';
      input.style.width = '1px';
      input.style.height = '1px';

      let settled = false;
      let pickerOpened = false;
      let cancelTimer = null;
      let focusTimer = null;
      let blockedTimer = null;

      function cleanup() {
        if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null; }
        if (focusTimer) { clearTimeout(focusTimer); focusTimer = null; }
        if (blockedTimer) { clearTimeout(blockedTimer); blockedTimer = null; }
        if (typeof window !== 'undefined') {
          window.removeEventListener('blur', onWindowBlur);
          window.removeEventListener('focus', onWindowReturn);
        }
        input.removeEventListener('change', onFilesChange);
        input.removeEventListener('cancel', onFilesCancel);
        if (created && input.parentNode) {
          try { input.parentNode.removeChild(input); } catch {}
        }
      }

      async function onFilesChange() {
        if (settled) return;
        settled = true;
        pickerOpened = true;
        const fileList = input.files ? Array.from(input.files) : [];
        cleanup();

        if (!fileList.length) {
          resolve(attachScanStats([], createScanStats({ cancelled: true })));
          return;
        }
        try {
          const tracks = await processFiles(fileList, onProgress);
          resolve(tracks);
        } catch (err) {
          console.warn('[HonorScanner] processFiles error:', err);
          resolve(attachScanStats([], createScanStats({ selected: fileList.length })));
        }
      }

      function settleCancelled(wasBlocked) {
        if (settled) return;
        // Double-check input.files in case Android Chrome populated files slightly late
        const fileList = input.files ? Array.from(input.files) : [];
        if (fileList.length > 0) {
          onFilesChange();
          return;
        }
        settled = true;
        cleanup();
        resolve(attachScanStats([], createScanStats({
          cancelled: !wasBlocked,
          pickerBlocked: !!wasBlocked
        })));
      }

      function onFilesCancel() {
        pickerOpened = true;
        cancelTimer = setTimeout(function () { settleCancelled(false); }, 500);
      }

      function onWindowBlur() {
        pickerOpened = true;
        if (blockedTimer) { clearTimeout(blockedTimer); blockedTimer = null; }
      }

      function onWindowReturn() {
        pickerOpened = true;
        // Android WebView & older Chrome don't fire `cancel` when picker is dismissed;
        // allow 1000ms for `change` to arrive first before concluding it was cancelled.
        if (focusTimer) clearTimeout(focusTimer);
        focusTimer = setTimeout(function () { settleCancelled(false); }, 1000);
      }

      // Reset input value so re-selecting the same file always triggers `change`
      input.value = '';

      input.addEventListener('change', onFilesChange, { once: true });
      input.addEventListener('cancel', onFilesCancel, { once: true });
      if (typeof window !== 'undefined') {
        window.addEventListener('blur', onWindowBlur, { once: true });
        window.addEventListener('focus', onWindowReturn, { once: true });
      }

      if (!input.parentNode) {
        document.body.appendChild(input);
      }

      // Synchronously trigger native file picker within user tap gesture
      input.click();

      // Guard for stock Android WebViews (e.g. MIT App Inventor default WebViewer)
      // that silently drop <input type="file"> without firing blur/cancel/change.
      blockedTimer = setTimeout(function () {
        if (settled || pickerOpened) return;
        const stillFocused = (typeof document === 'undefined' || !document.hidden) &&
          (typeof document === 'undefined' || typeof document.hasFocus !== 'function' || document.hasFocus());
        if (stillFocused) {
          settleCancelled(true);
        }
      }, 2500);
    });
  }

  function pickDirectoryInput(onProgress) {
    return triggerFileInputPicker({
      inputId: 'f-input-dir',
      directory: true,
      onProgress: onProgress
    });
  }

  async function scanDirectory(onProgress) {
    if (!isMobile && 'showDirectoryPicker' in window) {
      let dirHandle;
      try {
        dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      } catch (err) {
        if (err.name === 'AbortError') {
          return attachScanStats([], createScanStats({ cancelled: true }));
        }
        console.warn('[HonorScanner] showDirectoryPicker error, using input fallback:', err);
        return pickDirectoryInput(onProgress);
      }

      if (onProgress) onProgress(0, 0, 'Recursively crawling directory tree…');

      const files = await collectFilesFromDirHandle(dirHandle, [], 0, onProgress);
      if (!files.length) {
        return attachScanStats([], createScanStats({ emptyFolder: true }));
      }

      return processFiles(files, onProgress);
    }

    // Mobile/WebView path: trigger multi-file selector cleanly without broken webkitdirectory
    const tracks = await pickDirectoryInput(onProgress);
    return tracks;
  }

  // ─── File Picker (showOpenFilePicker + input fallback) ───────────────────────

  async function pickFiles(onProgress) {
    if (!isMobile && 'showOpenFilePicker' in window) {
      let handles = [];
      try {
        handles = await window.showOpenFilePicker({
          multiple: true,
          types: [{
            description: 'Honor-Grade Audio Files',
            accept: {
              'audio/*': HONOR_AUDIO_EXTENSIONS
            }
          }]
        });
      } catch (err) {
        if (err.name === 'AbortError') {
          return attachScanStats([], createScanStats({ cancelled: true }));
        }
        return pickFilesLegacy(onProgress);
      }

      const files = [];
      for (const h of handles) {
        try {
          const file = await h.getFile();
          file._fileHandle = h;
          files.push(file);
        } catch (e) {
          console.warn('[HonorScanner] File read error:', e);
        }
      }
      return processFiles(files, onProgress);
    }

    return pickFilesLegacy(onProgress);
  }

  function pickFilesLegacy(onProgress) {
    return triggerFileInputPicker({
      inputId: 'f-input-files',
      directory: false,
      onProgress: onProgress
    });
  }

  function isFSAAvailable() {
    return !isMobile && ('showDirectoryPicker' in window || 'showOpenFilePicker' in window);
  }

  function getLastScanStats() {
    return lastScanStats;
  }

  return {
    scanDirectory: scanDirectory,
    pickFiles: pickFiles,
    pickFilesLegacy: pickFilesLegacy,
    getLastScanStats: getLastScanStats,
    isFSAAvailable: isFSAAvailable,
    isAudioFile: isAudioFile,
    generateTrackId: generateTrackId,
    HONOR_AUDIO_EXTENSIONS: HONOR_AUDIO_EXTENSIONS,
    SUPPORTED_EXTS: SUPPORTED_EXTS,
    isMobile: isMobile
  };
});

import { BrowserWindow, dialog, ipcMain, protocol } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import log from 'electron-log';
import { parseFile } from 'music-metadata';
import { useStore } from '../util/store.js';

/**
 * 本地音乐读取服务（主进程原生 fs 实现）
 *
 * 历史上本地音乐走渲染进程的 File System Access API（showDirectoryPicker + 目录句柄），
 * 而 Electron 没有实现该 API 的持久授权，重启/重载后 requestPermission() 还要求用户手势，
 * 导致自动加载、队列续播等路径频繁报「没有权限」。这里改为：
 *   - 目录由主进程 dialog 选择，选过的目录记入 electron-store 作为授权根目录；
 *   - 扫描、读取元数据/封面/歌词全部在主进程用 fs 完成，经 IPC 暴露给渲染层；
 *   - 音频播放通过自定义协议 localmusic:// 流式读取（支持 Range），不再把整首歌读进内存。
 */

export const LOCAL_MUSIC_SCHEME = 'localmusic';
export const LOCAL_MUSIC_HOST = 'media';

const STORE_KEY = 'localMusicFolders';

const AUDIO_MIME_TYPES = new Map([
    ['.mp3', 'audio/mpeg'],
    ['.flac', 'audio/flac'],
    ['.wav', 'audio/wav'],
    ['.aac', 'audio/aac'],
    ['.ogg', 'audio/ogg'],
    ['.m4a', 'audio/mp4'],
    ['.wma', 'audio/x-ms-wma'],
]);

const LYRIC_EXTENSIONS = new Map([
    ['.krc', 'KRC'],
    ['.lrc', 'LRC'],
]);

// 必须在 app ready 之前注册，且 main.js 顶层 import 时就会执行
protocol.registerSchemesAsPrivileged([
    {
        scheme: LOCAL_MUSIC_SCHEME,
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            stream: true,
            bypassCSP: true,
            corsEnabled: false,
        },
    },
]);

const getFileStem = (filename) => filename.replace(/\.[^.]+$/, '').toLowerCase();

const getMimeType = (filePath) => AUDIO_MIME_TYPES.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream';

const normalizePathKey = (targetPath) => {
    const resolved = path.resolve(targetPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const getAuthorizedFolders = () => {
    try {
        const folders = useStore().get(STORE_KEY, []);
        return Array.isArray(folders) ? folders.filter(item => typeof item === 'string' && item.trim()) : [];
    } catch (error) {
        log.warn('[local-music] 读取已授权文件夹失败:', error);
        return [];
    }
};

const setAuthorizedFolders = (folders) => {
    const unique = [];
    const seen = new Set();
    for (const folder of folders) {
        if (typeof folder !== 'string' || !folder.trim()) continue;
        const key = normalizePathKey(folder);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(path.resolve(folder));
    }
    useStore().set(STORE_KEY, unique);
    return unique;
};

const addAuthorizedFolder = (folderPath) => {
    const resolved = path.resolve(folderPath);
    const folders = getAuthorizedFolders();
    const next = setAuthorizedFolders([...folders, resolved]);
    return next;
};

const removeAuthorizedFolder = (folderPath) => {
    const key = normalizePathKey(folderPath);
    const folders = getAuthorizedFolders().filter(folder => normalizePathKey(folder) !== key);
    return setAuthorizedFolders(folders);
};

/** 判断目标路径是否位于某个已授权目录之内（含目录自身） */
const isAllowedPath = (targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
    let resolved;
    try {
        resolved = path.resolve(targetPath);
    } catch {
        return false;
    }
    const targetKey = normalizePathKey(resolved);
    return getAuthorizedFolders().some(folder => {
        const rootKey = normalizePathKey(folder);
        if (targetKey === rootKey) return true;
        const relative = path.relative(rootKey, targetKey);
        return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    });
};

const describeFsError = (error) => {
    switch (error?.code) {
        case 'ENOENT':
            return '文件夹不存在或已被移动';
        case 'ENOTDIR':
            return '该路径不是文件夹';
        case 'EACCES':
        case 'EPERM':
            return '没有权限访问该文件夹';
        case 'EBUSY':
            return '文件夹正被其它程序占用';
        default:
            return error?.message || '读取文件夹失败';
    }
};

/** 递归扫描文件夹，返回音频文件（附带同名歌词路径）列表 */
const scanFolderEntries = async (rootPath) => {
    const entries = [];

    const walk = async (dirPath, parentRelative) => {
        let dirents;
        try {
            dirents = await fsp.readdir(dirPath, { withFileTypes: true });
        } catch (error) {
            if (dirPath === rootPath) throw error;
            log.warn('[local-music] 跳过无法读取的子文件夹:', dirPath, error);
            return;
        }

        // 当前目录的同名歌词：krc 优先于 lrc
        const lyricFiles = new Map();
        for (const dirent of dirents) {
            if (!dirent.isFile()) continue;
            const extension = path.extname(dirent.name).toLowerCase();
            const format = LYRIC_EXTENSIONS.get(extension);
            if (!format) continue;
            const stem = getFileStem(dirent.name);
            if (!stem) continue;
            const existing = lyricFiles.get(stem);
            if (!existing || format === 'KRC') {
                lyricFiles.set(stem, { path: path.join(dirPath, dirent.name), format });
            }
        }

        for (const dirent of dirents) {
            const fullPath = path.join(dirPath, dirent.name);
            if (dirent.isDirectory()) {
                const relativePath = parentRelative ? `${parentRelative}/${dirent.name}` : dirent.name;
                await walk(fullPath, relativePath);
                continue;
            }
            if (!dirent.isFile()) continue;
            const extension = path.extname(dirent.name).toLowerCase();
            const mimeType = AUDIO_MIME_TYPES.get(extension);
            if (!mimeType) continue;

            let stat;
            try {
                stat = await fsp.stat(fullPath);
            } catch (error) {
                log.warn('[local-music] 跳过无法访问的文件:', fullPath, error);
                continue;
            }
            const lyric = lyricFiles.get(getFileStem(dirent.name)) || null;
            entries.push({
                relativePath: parentRelative ? `${parentRelative}/${dirent.name}` : dirent.name,
                name: dirent.name,
                filePath: fullPath,
                size: stat.size,
                lastModified: Math.floor(stat.mtimeMs),
                type: mimeType,
                lyricPath: lyric?.path || null,
                lyricFormat: lyric?.format || null,
            });
        }
    };

    await walk(rootPath, '');
    return entries;
};

const toSerializablePicture = (picture) => {
    if (!picture?.data) return null;
    const data = picture.data instanceof Uint8Array
        ? picture.data
        : new Uint8Array(picture.data);
    return {
        data: new Uint8Array(data),
        format: picture.format || 'image/jpeg',
    };
};

/** 读取音频元数据（主进程解析，返回结构化数据与封面字节） */
const readAudioMetadata = async (filePath) => {
    const metadata = await parseFile(filePath, { duration: true });
    const picture = metadata.common.picture?.[0];
    return {
        artist: metadata.common.artist || '',
        album: metadata.common.album || '',
        year: metadata.common.year ?? null,
        genre: metadata.common.genre ? metadata.common.genre.join(', ') : null,
        track: metadata.common.track?.no ?? null,
        duration: metadata.format.duration || 0,
        bitrate: metadata.format.bitrate ?? null,
        sampleRate: metadata.format.sampleRate ?? null,
        cover: toSerializablePicture(picture),
    };
};

/** 读取歌词/文本文件，返回 Uint8Array 供渲染层按编码解码 */
const readTextBuffer = async (filePath) => {
    const data = await fsp.readFile(filePath);
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
};

/** localmusic:// 协议：流式读取已授权目录内的音频，支持 Range 请求以便拖动进度 */
const handleLocalMusicRequest = async (request) => {
    try {
        const url = new URL(request.url);
        if (url.host !== LOCAL_MUSIC_HOST) {
            return new Response('Not Found', { status: 404 });
        }
        const filePath = url.searchParams.get('path');
        if (!filePath || !isAllowedPath(filePath)) {
            return new Response('Forbidden', { status: 403 });
        }

        let stat;
        try {
            stat = await fsp.stat(filePath);
        } catch (error) {
            if (error?.code === 'ENOENT') return new Response('Not Found', { status: 404 });
            throw error;
        }
        if (!stat.isFile()) return new Response('Not Found', { status: 404 });

        const totalSize = stat.size;
        const baseHeaders = {
            'Content-Type': getMimeType(filePath),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
        };
        const rangeHeader = request.headers.get('range');

        if (!rangeHeader) {
            return new Response(Readable.toWeb(fs.createReadStream(filePath)), {
                status: 200,
                headers: { ...baseHeaders, 'Content-Length': String(totalSize) },
            });
        }

        const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
        if (!match) {
            return new Response('Range Not Satisfiable', {
                status: 416,
                headers: { 'Content-Range': `bytes */${totalSize}` },
            });
        }
        const [, startStr, endStr] = match;
        if (startStr === '' && endStr === '') {
            return new Response('Range Not Satisfiable', {
                status: 416,
                headers: { 'Content-Range': `bytes */${totalSize}` },
            });
        }

        let start;
        let end;
        if (startStr === '') {
            // bytes=-N：最后 N 字节
            const suffixLength = Number(endStr);
            start = Math.max(totalSize - suffixLength, 0);
            end = totalSize - 1;
        } else {
            start = Number(startStr);
            end = endStr === '' ? totalSize - 1 : Math.min(Number(endStr), totalSize - 1);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalSize) {
            return new Response('Range Not Satisfiable', {
                status: 416,
                headers: { 'Content-Range': `bytes */${totalSize}` },
            });
        }

        return new Response(Readable.toWeb(fs.createReadStream(filePath, { start, end })), {
            status: 206,
            headers: {
                ...baseHeaders,
                'Content-Length': String(end - start + 1),
                'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            },
        });
    } catch (error) {
        log.error('[local-music] 读取本地音乐文件失败:', error);
        return new Response('Internal Server Error', { status: 500 });
    }
};

export function registerLocalMusicService() {
    ipcMain.handle('local-music:select-folder', async (event) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        const options = {
            title: '选择本地音乐文件夹',
            properties: ['openDirectory'],
        };
        const result = window
            ? await dialog.showOpenDialog(window, options)
            : await dialog.showOpenDialog(options);
        if (result.canceled || !result.filePaths?.length) {
            return { canceled: true };
        }
        const folderPath = path.resolve(result.filePaths[0]);
        addAuthorizedFolder(folderPath);
        return {
            canceled: false,
            path: folderPath,
            name: path.basename(folderPath) || folderPath,
        };
    });

    ipcMain.handle('local-music:scan-folder', async (_event, folderPath) => {
        try {
            const resolved = path.resolve(String(folderPath || ''));
            if (!isAllowedPath(resolved)) {
                return { ok: false, error: '该文件夹未授权访问，请重新选择文件夹' };
            }
            const entries = await scanFolderEntries(resolved);
            return { ok: true, entries };
        } catch (error) {
            log.warn('[local-music] 扫描文件夹失败:', folderPath, error);
            return { ok: false, error: describeFsError(error) };
        }
    });

    ipcMain.handle('local-music:read-metadata', async (_event, filePath) => {
        if (!isAllowedPath(filePath)) return null;
        try {
            return await readAudioMetadata(filePath);
        } catch (error) {
            log.warn('[local-music] 解析音频元数据失败:', filePath, error?.message || error);
            return null;
        }
    });

    ipcMain.handle('local-music:read-file', async (_event, filePath) => {
        if (!isAllowedPath(filePath)) {
            return { ok: false, error: '该文件不在已授权的本地音乐目录中' };
        }
        try {
            return {
                ok: true,
                data: await readTextBuffer(filePath),
                name: path.basename(filePath),
            };
        } catch (error) {
            log.warn('[local-music] 读取文件失败:', filePath, error);
            return { ok: false, error: error?.message || '读取文件失败' };
        }
    });

    ipcMain.handle('local-music:stat-file', async (_event, filePath) => {
        if (!isAllowedPath(filePath)) return { exists: false };
        try {
            const stat = await fsp.stat(filePath);
            return {
                exists: stat.isFile(),
                size: stat.size,
                lastModified: Math.floor(stat.mtimeMs),
            };
        } catch {
            return { exists: false };
        }
    });

    ipcMain.handle('local-music:forget-folder', async (_event, folderPath) => {
        removeAuthorizedFolder(String(folderPath || ''));
        return { ok: true };
    });

    protocol.handle(LOCAL_MUSIC_SCHEME, handleLocalMusicRequest);
}

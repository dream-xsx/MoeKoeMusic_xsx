import { toRaw } from 'vue';
import { getLocalMusicApi, toLocalMusicUrl } from '@/utils/localMusic';

const getLocalSongHash = (item) => {
    if (item.hash) return item.hash;
    if (!item.filePath) return '';
    return `local_${item.name}_${item.size ?? ''}_${item.lastModified ?? ''}`;
};

const isLocalBlob = (value) => typeof Blob !== 'undefined' && toRaw(value) instanceof Blob;

const getLocalSongCover = (item) => {
    const coverBlob = toRaw(item.coverBlob);
    if (isLocalBlob(coverBlob) && coverBlob.size > 0) {
        return URL.createObjectURL(coverBlob);
    }
    return item.cover || item.img || './assets/images/ico.png';
};

const LOCAL_MUSIC_DB_NAME = 'LocalMusicDB';
const LOCAL_MUSIC_STORE_NAME = 'folderHandles';
const LOCAL_SONG_KEY_PREFIX = 'localSong:';
const LOCAL_TRACK_STORE_NAME = 'musicTracks';
const LOCAL_SONG_HASH_PREFIX = 'local_';

const openLocalMusicDB = () => {
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            reject(new Error('IndexedDB is not available'));
            return;
        }

        const request = indexedDB.open(LOCAL_MUSIC_DB_NAME);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => db.close();
            resolve(db);
        };
        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(LOCAL_MUSIC_STORE_NAME)) {
                db.createObjectStore(LOCAL_MUSIC_STORE_NAME, { keyPath: 'id' });
            }
        };
    });
};

const getLocalStoreItem = async (key) => {
    const db = await openLocalMusicDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([LOCAL_MUSIC_STORE_NAME], 'readonly');
        const store = transaction.objectStore(LOCAL_MUSIC_STORE_NAME);
        const request = store.get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
};

const putLocalStoreItem = async (item) => {
    const db = await openLocalMusicDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([LOCAL_MUSIC_STORE_NAME], 'readwrite');
        const store = transaction.objectStore(LOCAL_MUSIC_STORE_NAME);
        const request = store.put(item);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
};

// 记录 hash -> 本地文件绝对路径，队列中缺少 filePath 时回查（例如旧版队列数据）
const saveLocalSongRecord = async (hash, item) => {
    const filePath = item?.filePath;
    if (!hash || !filePath) return;

    try {
        await putLocalStoreItem({
            id: `${LOCAL_SONG_KEY_PREFIX}${hash}`,
            hash,
            filePath,
            name: item.name,
            lyricPath: item.lyricPath || null,
            lyricFormat: item.lyricFormat || null,
            timestamp: Date.now()
        });
    } catch (error) {
        console.error('[SongQueue] 保存本地歌曲路径失败:', error);
    }
};

const getStoredLocalSong = async (hash) => {
    if (!hash) return null;
    try {
        return await getLocalStoreItem(`${LOCAL_SONG_KEY_PREFIX}${hash}`);
    } catch (error) {
        console.error('[SongQueue] 读取本地歌曲路径失败:', error);
        return null;
    }
};

const resolveLocalTrackPath = async (item, hash) => {
    if (item?.filePath) return item.filePath;
    const storedSong = await getStoredLocalSong(hash);
    return storedSong?.filePath || null;
};

const isLocalTrackAvailable = async (filePath) => {
    const api = getLocalMusicApi();
    if (!api || !filePath) return false;
    try {
        const result = await api.statFile(filePath);
        return !!result?.exists;
    } catch (error) {
        console.error('[SongQueue] 检查本地歌曲文件失败:', error);
        return false;
    }
};

const readLocalSongCover = async (filePath) => {
    const api = getLocalMusicApi();
    if (!api || !filePath) return './assets/images/ico.png';
    try {
        const metadata = await api.readMetadata(filePath);
        const picture = metadata?.cover;
        if (!picture?.data) return './assets/images/ico.png';

        const blob = new Blob([picture.data], { type: picture.format || 'image/jpeg' });
        return URL.createObjectURL(blob);
    } catch (error) {
        console.error('[SongQueue] 读取本地歌曲封面失败:', error);
        return './assets/images/ico.png';
    }
};

// 读取本地歌曲缓存记录（音乐文件夹扫描时写入）
const getLocalTrackRecord = async (cacheKey) => {
    if (!cacheKey) return null;
    try {
        const db = await openLocalMusicDB();
        if (!db.objectStoreNames.contains(LOCAL_TRACK_STORE_NAME)) return null;
        return await new Promise((resolve) => {
            const transaction = db.transaction([LOCAL_TRACK_STORE_NAME], 'readonly');
            const request = transaction.objectStore(LOCAL_TRACK_STORE_NAME).get(cacheKey);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => resolve(null);
        });
    } catch (error) {
        console.error('[SongQueue] 读取本地歌曲缓存失败:', error);
        return null;
    }
};

const getTrackCacheKey = (hash) => {
    return hash.startsWith(LOCAL_SONG_HASH_PREFIX) ? hash.slice(LOCAL_SONG_HASH_PREFIX.length) : hash;
};

// 解码歌词文件内容：优先 UTF-8，失败时回退 GBK（常见于中文 LRC）
const decodeLyricBuffer = (buffer) => {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
        return new TextDecoder('utf-8').decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
        return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
        try {
            return new TextDecoder('gbk').decode(bytes);
        } catch (fallbackError) {
            return new TextDecoder('utf-8').decode(bytes);
        }
    }
};

// 读取本地歌曲的同名歌词文件（krc / lrc）
const getLocalSongLyrics = async (localItem) => {
    try {
        if (!localItem) return null;
        const hash = getLocalSongHash(localItem);
        if (!hash) return null;
        const cacheKey = getTrackCacheKey(hash);

        let lyricPath = localItem.lyricPath || null;
        let lyricFormat = localItem.lyricFormat || '';

        if (!lyricPath) {
            const track = await getLocalTrackRecord(cacheKey);
            lyricPath = track?.lyricPath || null;
            lyricFormat = track?.lyricFormat || lyricFormat;
        }
        if (!lyricPath) return null;

        const api = getLocalMusicApi();
        if (!api) return null;
        const result = await api.readFile(lyricPath);
        if (!result?.ok || !result.data) return null;

        const text = decodeLyricBuffer(result.data);
        if (!text.trim()) return null;

        const format = String(lyricFormat || lyricPath || '').toLowerCase().includes('krc') ? 'KRC' : 'LRC';
        return { format, text, fileName: result.name || lyricPath };
    } catch (error) {
        console.error('[SongQueue] 读取本地歌词失败:', error);
        return null;
    }
};

export default function useLocalMusicQueue(t, musicQueueStore, currentSong, timeoutId) {
    // 恢复本地歌曲封面：优先使用扫描缓存里的封面，其次通过主进程重新解析音频文件
    const restoreLocalSongCover = async (localItem) => {
        const localHash = getLocalSongHash(localItem);
        if (!localHash) return '';

        try {
            const track = await getLocalTrackRecord(getTrackCacheKey(localHash));
            const cachedCover = toRaw(track?.coverBlob);
            if (isLocalBlob(cachedCover) && cachedCover.size > 0) {
                return URL.createObjectURL(cachedCover);
            }
        } catch (error) {
            console.warn('[SongQueue] 读取本地封面缓存失败:', error);
        }

        const filePath = await resolveLocalTrackPath(localItem, localHash);
        if (!filePath) return '';
        return readLocalSongCover(filePath);
    };

    // 添加本地音乐到队列并播放
    const addLocalMusicToQueue = async (localItem, isReset = true) => {

        const currentSongHash = currentSong.value.hash;
        const localHash = getLocalSongHash(localItem);
        if (!localHash) return { error: true };

        if (typeof window !== 'undefined' && typeof window.electron !== 'undefined') {
            window.electron.ipcRenderer.send('set-tray-title', (localItem.displayName || localItem.name) + ' - ' + (localItem.author || '未知艺术家'));
        }

        try {
            clearTimeout(timeoutId.value);
            const filePath = await resolveLocalTrackPath(localItem, localHash);
            if (!filePath || !(await isLocalTrackAvailable(filePath))) {
                console.warn('[SongQueue] 本地音乐文件不存在或无法访问:', filePath || localItem.name);
                return { error: true, shouldPlayNext: true };
            }
            await saveLocalSongRecord(localHash, { ...localItem, filePath });

            const hasInlineCover = isLocalBlob(localItem.coverBlob) || localItem.coverState === 'none';
            const localCover = hasInlineCover
                ? getLocalSongCover(localItem)
                : (await restoreLocalSongCover({ ...localItem, filePath })) || './assets/images/ico.png';

            // 设置当前歌曲信息
            currentSong.value.author = localItem.author || '未知艺术家';
            currentSong.value.name = localItem.displayName || localItem.name;
            currentSong.value.img = localCover;
            currentSong.value.hash = localHash;
            currentSong.value.qualityLabel = '';
            currentSong.value.qualityOptions = [];
            currentSong.value.filePath = filePath;

            // 生成 localmusic:// 播放地址（主进程流式读取，支持 Range 拖动）
            const url = toLocalMusicUrl(filePath);
            currentSong.value.url = url;
            console.log('[SongQueue] 创建本地音乐URL:', url);

            // 创建歌曲对象
            const song = {
                id: localItem.id || musicQueueStore.queue.length + 1,
                hash: currentSong.value.hash,
                name: currentSong.value.name,
                img: currentSong.value.img,
                author: currentSong.value.author,
                timeLength: localItem.timelen || (localItem.duration * 1000) || localItem.timeLength || 0,
                url: url,
                isLocal: true,
                filePath,
                lyricPath: localItem.lyricPath || null,
                lyricFormat: localItem.lyricFormat || null
            };

            // 根据是否需要重置播放位置
            if (isReset) {
                localStorage.setItem('player_progress', 0);
            }

            // 更新队列
            const existingSongIndex = musicQueueStore.queue.findIndex(song => song.hash === currentSong.value.hash);
            if (existingSongIndex === -1) {
                const currentIndex = musicQueueStore.queue.findIndex(song => song.hash == currentSongHash);
                if (currentIndex !== -1) {
                    musicQueueStore.queue.splice(currentIndex + 1, 0, song);
                } else {
                    musicQueueStore.addSong(song);
                }
            } else {
                musicQueueStore.queue[existingSongIndex] = {
                    ...musicQueueStore.queue[existingSongIndex],
                    ...song,
                    id: musicQueueStore.queue[existingSongIndex].id
                };
                currentSong.value = musicQueueStore.queue[existingSongIndex];
            }

            // 返回歌曲对象
            return { song };
        } catch (error) {
            console.error('[SongQueue] 获取本地音乐地址出错:', error);
            currentSong.value.author = currentSong.value.name = '获取本地音乐失败';
            // if (musicQueueStore.queue.length === 0) return { error: true };
            currentSong.value.author = t('3-miao-hou-zi-dong-qie-huan-xia-yi-shou');

            // 返回需要切换到下一首的标志，而不是直接调用playSongFromQueue
            return { error: true, shouldPlayNext: true };
        }
    };

    // 批量添加本地音乐到播放列表
    const addLocalPlaylistToQueue = async (localSongs, append = false) => {
        console.log('[SongQueue] 添加本地播放列表:', localSongs.length, '首歌曲');

        try {
            let queueSongs = [];
            if (!append) {
                musicQueueStore.clearQueue();
            } else {
                queueSongs = [...musicQueueStore.queue];
            }

            const addedHashes = new Set(queueSongs.map(song => song.hash));
            const newSongs = [];
            for (const item of localSongs) {
                const localHash = getLocalSongHash(item);
                if (!localHash || addedHashes.has(localHash)) continue;
                addedHashes.add(localHash);

                const filePath = await resolveLocalTrackPath(item, localHash);
                if (!filePath || !(await isLocalTrackAvailable(filePath))) continue;
                await saveLocalSongRecord(localHash, { ...item, filePath });

                const localSong = {
                    id: queueSongs.length + newSongs.length + 1,
                    hash: localHash,
                    name: item.displayName || item.name,
                    author: item.author || '未知艺术家',
                    img: getLocalSongCover(item),
                    timeLength: item.timelen || (item.duration * 1000) || item.timeLength || 0,
                    url: item.url || '',
                    isLocal: true,
                    filePath,
                    lyricPath: item.lyricPath || null,
                    lyricFormat: item.lyricFormat || null
                };
                newSongs.push(localSong);
            }

            // 添加到队列
            if (append) {
                musicQueueStore.queue = [...queueSongs, ...newSongs].map((song, index) => ({
                    ...song,
                    id: index + 1
                }));
            } else {
                musicQueueStore.queue = newSongs;
            }

            return newSongs;
        } catch (error) {
            console.error('[SongQueue] 添加本地播放列表失败:', error);
            return [];
        }
    };

    return {
        addLocalMusicToQueue,
        addLocalPlaylistToQueue,
        restoreLocalSongCover,
        getLocalSongLyrics
    };
}

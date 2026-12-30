// 本地音乐相关的前端辅助：统一封装主进程暴露的 IPC 与 localmusic:// 协议地址
export const LOCAL_MUSIC_SCHEME = 'localmusic';
export const LOCAL_MUSIC_HOST = 'media';

/** 获取主进程暴露的本地音乐 API；非 Electron 环境（纯浏览器调试）返回 null */
export const getLocalMusicApi = () => {
    if (typeof window === 'undefined') return null;
    return window.electronAPI?.localMusic || null;
};

/** 获取本地音乐 API，不可用时抛出带提示信息的错误 */
export const requireLocalMusicApi = () => {
    const api = getLocalMusicApi();
    if (!api) {
        throw new Error('本地音乐功能需要在 MoeKoe Music 桌面客户端中使用');
    }
    return api;
};

/** 由绝对路径生成 localmusic:// 播放地址（主进程流式读取，支持 Range 拖动） */
export const toLocalMusicUrl = (filePath) => {
    if (!filePath) return '';
    return `${LOCAL_MUSIC_SCHEME}://${LOCAL_MUSIC_HOST}/?path=${encodeURIComponent(filePath)}`;
};

/** 从路径中取文件名（同时兼容 Windows 反斜杠与 POSIX 斜杠） */
export const getBaseName = (filePath) => {
    if (!filePath) return '';
    const trimmed = String(filePath).replace(/[\\/]+$/, '');
    const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    return index === -1 ? trimmed : trimmed.slice(index + 1);
};

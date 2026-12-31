import { BrowserWindow, ipcMain, globalShortcut, screen, app } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import log from 'electron-log';
import { useStore } from './util/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const store = useStore();

const WIDTH = 380;
const HEIGHT = 108;
const SHORTCUT = 'Alt+CommandOrControl+F';

let remoteWindow = null;
let getMainWindow = () => null;
let lastState = null;

function sendToMain(channel, ...args) {
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, ...args);
        return true;
    }
    return false;
}

function rememberPosition() {
    if (!remoteWindow || remoteWindow.isDestroyed()) return;
    const [x, y] = remoteWindow.getPosition();
    store.set('remoteWindowPosition', { x, y });
}

function resolvePosition() {
    const saved = store.get('remoteWindowPosition');
    const { width: screenWidth, height: screenHeight } = screen.getPrimaryDisplay().workAreaSize;
    const valid = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
        && saved.x >= -WIDTH && saved.x <= screenWidth - 40
        && saved.y >= 0 && saved.y <= screenHeight - 40;
    if (valid) return { x: Math.round(saved.x), y: Math.round(saved.y) };
    // 默认贴右上角，不挡内容
    return {
        x: Math.max(0, screenWidth - WIDTH - 24),
        y: Math.max(0, Math.round(screenHeight * 0.08))
    };
}

export function getRemoteWindow() {
    return remoteWindow && !remoteWindow.isDestroyed() ? remoteWindow : null;
}

export function createRemoteWindow() {
    const existing = getRemoteWindow();
    if (existing) {
        existing.show();
        existing.focus();
        return existing;
    }

    const position = resolvePosition();

    remoteWindow = new BrowserWindow({
        width: WIDTH,
        height: HEIGHT,
        x: position.x,
        y: position.y,
        frame: false,
        transparent: false,
        backgroundColor: '#1b1b1f',
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        hasShadow: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            backgroundThrottling: false
        }
    });

    // screen-saver 层级：主窗口最大化或其它应用全屏时也不会被盖住
    remoteWindow.setAlwaysOnTop(true, 'screen-saver');
    remoteWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    remoteWindow.setMenuBarVisibility(false);
    remoteWindow.loadFile(path.join(__dirname, 'view', 'desktop-remote.html'));

    remoteWindow.once('ready-to-show', () => {
        if (remoteWindow && !remoteWindow.isDestroyed()) {
            remoteWindow.show();
            remoteWindow.focus();
        }
    });

    remoteWindow.webContents.on('did-finish-load', () => {
        if (lastState) {
            remoteWindow.webContents.send('remote-state', lastState);
        }
    });

    remoteWindow.on('moved', rememberPosition);
    remoteWindow.on('close', rememberPosition);

    remoteWindow.on('closed', () => {
        remoteWindow = null;
    });

    return remoteWindow;
}

export function closeRemoteWindow() {
    const win = getRemoteWindow();
    if (win) {
        rememberPosition();
        win.destroy();
    }
    remoteWindow = null;
}

export function toggleRemoteWindow() {
    if (getRemoteWindow()) {
        closeRemoteWindow();
        return false;
    }
    createRemoteWindow();
    return true;
}

// 把主窗口推来的播放状态转给控制器
export function forwardStateToRemote(payload) {
    if (!payload || typeof payload !== 'object') return;
    lastState = {
        currentTime: typeof payload.currentTime === 'number' ? payload.currentTime : null,
        playing: typeof payload.playing === 'boolean' ? payload.playing : null
    };
    const win = getRemoteWindow();
    if (win) win.webContents.send('remote-state', lastState);
}

// 主窗口只上报 playing，用于立即刷新播放/暂停图标
export function forwardPlayingToRemote(playing, currentTime) {
    if (typeof playing !== 'boolean') return;
    lastState = {
        currentTime: typeof currentTime === 'number' ? currentTime : (lastState ? lastState.currentTime : null),
        playing
    };
    const win = getRemoteWindow();
    if (win) win.webContents.send('remote-state', lastState);
}

export function registerRemoteShortcut() {
    try {
        globalShortcut.register(SHORTCUT, () => toggleRemoteWindow());
    } catch (error) {
        console.warn('注册控制器快捷键失败:', error?.message || error);
    }
}

export function initRemoteController({ getMain } = {}) {
    if (typeof getMain === 'function') getMainWindow = getMain;

    ipcMain.on('remote-control', (_event, command) => {
        log.info('[remote-controller] 收到指令:', command);
        switch (command) {
            case 'prev':
                sendToMain('play-previous-track');
                break;
            case 'next':
                sendToMain('play-next-track');
                break;
            case 'toggle':
                sendToMain('toggle-play-pause');
                break;
            case 'volume-up':
                sendToMain('volume-up');
                break;
            case 'volume-down':
                sendToMain('volume-down');
                break;
            case 'mute':
                sendToMain('toggle-mute');
                break;
            default:
                log.warn('[remote-controller] 未知指令:', command);
                break;
        }
    });

    ipcMain.on('remote-close', () => {
        closeRemoteWindow();
    });

    ipcMain.on('remote-ready', () => {
        log.info('[remote-controller] 页面已就绪（preload 通道可用）');
        const win = getRemoteWindow();
        if (win && lastState) win.webContents.send('remote-state', lastState);
    });

    ipcMain.handle('remote-toggle', () => toggleRemoteWindow());

    app.on('before-quit', () => {
        try {
            globalShortcut.unregister(SHORTCUT);
        } catch (error) {
            // ignore
        }
    });
}

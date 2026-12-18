const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const logger = require('../logger');

const EXTERNAL_LINK_CONFIG = {
    FLATPAK_BINARY: 'flatpak',
    FLATPAK_APP_ID: 'org.chromium.Chromium',
    FLATPAK_DESKTOP_ID: 'org.chromium.Chromium.desktop',
    CHROMIUM_EXECUTABLE: '/app/chromium/chrome',
    CHROMIUM_CONFIG_RELATIVE_PATH: '.var/app/org.chromium.Chromium/config/chromium',
    SINGLETON_LOCK_FILENAME: 'SingletonLock',
    PROCESS_TYPE_FLAG: '--type=',
    PROC_ROOT: '/proc',
    PROCESS_ID_PATTERN: /^\d+$/,
    LOCK_PID_SEPARATOR: '-',
    DEFAULT_BROWSER_QUERY_TIMEOUT_MS: 5000,
    LOG_CONTEXT: 'ExternalLink'
};

/**
 * Resolves the configured default web browser desktop entry identifier.
 * @returns {string} Desktop identifier such as "org.chromium.Chromium.desktop".
 * @example const desktopId = getDefaultBrowserDesktopId();
 */
function getDefaultBrowserDesktopId() {
    try {
        return execFileSync('xdg-settings', ['get', 'default-web-browser'], {
            encoding: 'utf8',
            timeout: EXTERNAL_LINK_CONFIG.DEFAULT_BROWSER_QUERY_TIMEOUT_MS,
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
    } catch (error) {
        logger.warn(EXTERNAL_LINK_CONFIG.LOG_CONTEXT, `Unable to query default browser: ${error.message}`);
        return '';
    }
}

/**
 * Reads a process argument vector from procfs, returning an empty array when unavailable.
 * @param {number} pid - Host process identifier.
 * @returns {string[]} Process arguments.
 * @example const args = readProcessArguments(1234);
 */
function readProcessArguments(pid) {
    try {
        const rawCmdline = fs.readFileSync(path.join(EXTERNAL_LINK_CONFIG.PROC_ROOT, String(pid), 'cmdline'), 'utf8');
        return rawCmdline.split('\0').filter(Boolean);
    } catch {
        return [];
    }
}

/**
 * Reads the innermost visible PID from a process NSpid status field.
 * @param {number} pid - Host process identifier.
 * @returns {number|null} Namespace process identifier or null when unavailable.
 * @example const namespacePid = readNamespacePid(1234);
 */
function readNamespacePid(pid) {
    try {
        const statusText = fs.readFileSync(path.join(EXTERNAL_LINK_CONFIG.PROC_ROOT, String(pid), 'status'), 'utf8');
        const nsPidMatch = statusText.match(/^NSpid:\s+(.+)$/m);
        if (!nsPidMatch) return null;
        const pidParts = nsPidMatch[1].trim().split(/\s+/);
        return Number(pidParts[pidParts.length - 1]);
    } catch {
        return null;
    }
}

/**
 * Checks whether a host process is the main Flatpak Chromium browser process.
 * @param {number} pid - Host process identifier.
 * @returns {boolean} True when the process is a Flatpak Chromium browser main process.
 * @example const isBrowser = isFlatpakChromiumBrowser(1234);
 */
function isFlatpakChromiumBrowser(pid) {
    const args = readProcessArguments(pid);
    if (args[0] !== EXTERNAL_LINK_CONFIG.CHROMIUM_EXECUTABLE) return false;
    return !args.some((arg) => arg.startsWith(EXTERNAL_LINK_CONFIG.PROCESS_TYPE_FLAG));
}

/**
 * Reads the namespace PID stored in the Chromium profile singleton lock symlink.
 * @returns {number|null} Locked namespace PID, or null when no valid lock exists.
 * @example const lockPid = readSingletonLockPid();
 */
function readSingletonLockPid() {
    try {
        const lockPath = path.join(
            os.homedir(),
            EXTERNAL_LINK_CONFIG.CHROMIUM_CONFIG_RELATIVE_PATH,
            EXTERNAL_LINK_CONFIG.SINGLETON_LOCK_FILENAME
        );
        const lockTarget = fs.readlinkSync(lockPath);
        const separatorIndex = lockTarget.lastIndexOf(EXTERNAL_LINK_CONFIG.LOCK_PID_SEPARATOR);
        return separatorIndex > 0 ? Number(lockTarget.slice(separatorIndex + 1)) : null;
    } catch {
        return null;
    }
}

/**
 * Finds the running main Flatpak Chromium process owning the current profile lock.
 * @returns {number|null} Host PID of the active browser process, or null when none is running.
 * @example const browserPid = findActiveFlatpakChromiumPid();
 */
function findActiveFlatpakChromiumPid() {
    try {
        const browserPids = fs.readdirSync(EXTERNAL_LINK_CONFIG.PROC_ROOT)
            .filter((entry) => EXTERNAL_LINK_CONFIG.PROCESS_ID_PATTERN.test(entry))
            .map(Number)
            .sort((left, right) => right - left)
            .filter((pid) => isFlatpakChromiumBrowser(pid));
        const lockPid = readSingletonLockPid();
        const lockOwner = browserPids.find((pid) => readNamespacePid(pid) === lockPid);
        return lockOwner ?? browserPids[0] ?? null;
    } catch {
        return null;
    }
}

/**
 * Spawns a detached process without attaching its standard streams to the Electron app.
 * @param {string} command - Executable name or path.
 * @param {string[]} args - Command arguments.
 * @returns {Promise<void>} Resolves after the process has spawned.
 * @example await launchDetached('flatpak', ['run', 'org.chromium.Chromium', 'https://example.com']);
 */
function launchDetached(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            detached: true,
            stdio: 'ignore'
        });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
}

/**
 * Builds Flatpak arguments, sharing an active browser PID namespace to avoid profile conflicts.
 * Flatpak 1.14 lacks portal expose-pids support; --parent-share-pids restores Chromium's
 * process singleton view of PID 2 across launches from chrome/browser/process_singleton_posix.cc.
 * @param {string} url - Validated external URL.
 * @param {number|null} browserPid - Active browser host PID when available.
 * @returns {string[]} Flatpak run arguments.
 * @example const args = buildFlatpakArguments('https://example.com', 1234);
 */
function buildFlatpakArguments(url, browserPid) {
    const runArgs = ['run'];
    if (browserPid) {
        runArgs.push(`--parent-pid=${browserPid}`, '--parent-share-pids');
    }
    runArgs.push(EXTERNAL_LINK_CONFIG.FLATPAK_APP_ID, url);
    return runArgs;
}

/**
 * Opens a URL directly in Flatpak Chromium when it is the configured default browser.
 * @param {string} url - Validated external URL.
 * @returns {Promise<boolean>} True when Flatpak Chromium launch was started, false to use system fallback.
 * @example const handled = await ExternalLinkService.openInFlatpakChromium('https://example.com');
 */
async function openInFlatpakChromium(url) {
    if (getDefaultBrowserDesktopId() !== EXTERNAL_LINK_CONFIG.FLATPAK_DESKTOP_ID) {
        return false;
    }
    const browserPid = findActiveFlatpakChromiumPid();
    try {
        await launchDetached(
            EXTERNAL_LINK_CONFIG.FLATPAK_BINARY,
            buildFlatpakArguments(url, browserPid)
        );
        return true;
    } catch (error) {
        logger.warn(
            EXTERNAL_LINK_CONFIG.LOG_CONTEXT,
            `Unable to launch Flatpak Chromium directly: ${error.message}`
        );
        return false;
    }
}

module.exports = {
    openInFlatpakChromium
};

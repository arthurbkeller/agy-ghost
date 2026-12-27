// SPDX-License-Identifier: Apache-2.0
/**
 * Silent macOS LaunchAgent + native Dock launcher app manager for agy-ghost.
 *
 * Security & operational invariants:
 * - User-scoped only (~/Library/LaunchAgents + ~/Applications); never requires sudo.
 * - NEVER modifies /Applications/Antigravity.app (only copies its .icns icon).
 * - NEVER passes --remote-allow-origins=* (strictly --remote-debugging-port=0).
 * - Verifies explicit agy-ghost ownership markers before removing any plist or .app.
 * - Keeps logs metadata-only inside 0700 state dir with 0600 file permissions.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MODEL, DEFAULT_STATE_DIR, SAFETY_PROFILES } from '../../packages/engine/index.mjs';

export const LAUNCH_AGENT_LABEL = 'com.agy-ghost.daemon';
export const DOCK_APP_BUNDLE_ID = 'com.agy-ghost.launcher';
export const DOCK_APP_NAME = 'Antigravity Ghost.app';
export const DOCK_APP_EXEC_NAME = 'AntigravityGhost';
export const DEFAULT_ANTIGRAVITY_APP = '/Applications/Antigravity.app';

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function shSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

export function getDefaultLaunchAgentPath(homeDir = os.homedir()) {
  return path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

export function getDefaultDockAppDir(homeDir = os.homedir()) {
  return path.join(homeDir, 'Applications');
}

export function getDefaultDockAppPath(homeDir = os.homedir()) {
  return path.join(getDefaultDockAppDir(homeDir), DOCK_APP_NAME);
}

export function resolveAntigravityAppPath(explicitPath = '', homeDir = os.homedir()) {
  const candidate = String(explicitPath || process.env.AGY_GHOST_ANTIGRAVITY_APP || '').trim();
  if (candidate) return path.resolve(candidate);
  const candidates = [
    DEFAULT_ANTIGRAVITY_APP,
    path.join(homeDir, 'Applications', 'Antigravity.app'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return DEFAULT_ANTIGRAVITY_APP;
}

export function buildLaunchAgentPlist({
  nodeBin = process.execPath,
  cliPath,
  stateDir = DEFAULT_STATE_DIR,
  effort = 'low',
  safetyProfile = SAFETY_PROFILES.CONSTRAINED_OPEN,
  model = '',
  homeDir = os.homedir(),
  pathEnv = '',
} = {}) {
  if (!cliPath) throw new Error('buildLaunchAgentPlist requires cliPath');
  const resolvedState = path.resolve(String(stateDir || DEFAULT_STATE_DIR));
  const logPath = path.join(resolvedState, 'daemon.log');
  const programArgs = [path.resolve(nodeBin), path.resolve(cliPath), 'start', '--cdp'];
  if (safetyProfile === SAFETY_PROFILES.STRICT_CATALOG) {
    programArgs.push('--safety', SAFETY_PROFILES.STRICT_CATALOG);
  }
  if (model && model !== DEFAULT_MODEL) {
    programArgs.push('--model', String(model));
  } else if (effort === 'medium') {
    programArgs.push('--effort', 'medium');
  }
  if (resolvedState !== path.resolve(DEFAULT_STATE_DIR)) {
    programArgs.push('--state-dir', resolvedState);
  }

  const defaultPathParts = [
    path.dirname(path.resolve(nodeBin)),
    path.join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const mergedPath =
    pathEnv || Array.from(new Set(defaultPathParts.filter(Boolean))).join(':');

  const argsXml = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>',
    `    <string>${escapeXml(homeDir)}</string>`,
    '    <key>PATH</key>',
    `    <string>${escapeXml(mergedPath)}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function buildLauncherInfoPlist({
  bundleId = DOCK_APP_BUNDLE_ID,
  displayName = 'Antigravity Ghost',
  version = '1.0.0',
  hasIcon = true,
} = {}) {
  const iconEntries = hasIcon
    ? ['  <key>CFBundleIconFile</key>', '  <string>icon.icns</string>']
    : [];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>en</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${escapeXml(displayName)}</string>`,
    '  <key>CFBundleExecutable</key>',
    `  <string>${escapeXml(DOCK_APP_EXEC_NAME)}</string>`,
    ...iconEntries,
    '  <key>CFBundleIdentifier</key>',
    `  <string>${escapeXml(bundleId)}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${escapeXml(displayName)}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${escapeXml(version)}</string>`,
    '  <key>CFBundleVersion</key>',
    `  <string>${escapeXml(version)}</string>`,
    '  <key>LSMinimumSystemVersion</key>',
    '  <string>13.0</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function buildLauncherScript({
  label = LAUNCH_AGENT_LABEL,
  plistPath = getDefaultLaunchAgentPath(),
  antigravityAppPath = DEFAULT_ANTIGRAVITY_APP,
} = {}) {
  const execPath = path.join(antigravityAppPath, 'Contents', 'MacOS', 'Antigravity');
  return [
    '#!/bin/sh',
    '# SPDX-License-Identifier: Apache-2.0',
    '# Antigravity Ghost launcher: opens Antigravity Desktop with loopback-only',
    '# --remote-debugging-port=0 and ensures the background agy-ghost LaunchAgent is up.',
    '# Security invariant: loopback only; never exposes remote origins or modifies /Applications/Antigravity.app.',
    '',
    `APP_PATH=${shSingleQuote(antigravityAppPath)}`,
    `APP_EXEC=${shSingleQuote(execPath)}`,
    `LABEL=${shSingleQuote(label)}`,
    `PLIST=${shSingleQuote(plistPath)}`,
    'UID_NUM="$(/usr/bin/id -u)"',
    '',
    'if [ ! -d "$APP_PATH" ]; then',
    '  /usr/bin/osascript -e \'display notification "Antigravity.app was not found in /Applications." with title "Antigravity Ghost"\' >/dev/null 2>&1 || true',
    '  exit 1',
    'fi',
    '',
    'if [ -f "$PLIST" ]; then',
    '  /bin/launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || /bin/launchctl bootstrap "gui/${UID_NUM}" "$PLIST" >/dev/null 2>&1 || true',
    '  /bin/launchctl kickstart "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true',
    'fi',
    '',
    'if /bin/ps -axo args= | /usr/bin/awk -v target="$APP_EXEC" \'$1 == target { found = 1 } END { exit !found }\'; then',
    '  if /bin/ps -axo args= | /usr/bin/awk -v target="$APP_EXEC" \'$1 == target && index($0, "--remote-debugging-port=") > 0 { found = 1 } END { exit !found }\'; then',
    '    exec /usr/bin/open -a "$APP_PATH"',
    '  else',
    '    /usr/bin/osascript -e \'display notification "Antigravity is already open without ghost mode. Press Cmd+Q to quit it, then click Antigravity Ghost again." with title "Antigravity Ghost"\' >/dev/null 2>&1 || true',
    '    exec /usr/bin/open -a "$APP_PATH"',
    '  fi',
    'fi',
    '',
    'exec /usr/bin/open -a "$APP_PATH" --args --remote-debugging-port=0',
    '',
  ].join('\n');
}

function getDockPlistPath(homeDir = os.homedir()) {
  return path.join(homeDir, 'Library', 'Preferences', 'com.apple.dock.plist');
}

function normalizeFileUrlForDock(appPath) {
  const abs = path.resolve(appPath);
  const encoded = abs
    .split(path.sep)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded.endsWith('/') ? encoded : `${encoded}/`}`;
}

export function findDockAppIndices(dockXml, appPath) {
  const targetUrl = normalizeFileUrlForDock(appPath);
  const targetEscaped = escapeXml(targetUrl);
  const targetName = escapeXml(path.basename(appPath));
  const sectionMatch = String(dockXml || '').match(
    /<key>persistent-apps<\/key>\s*<array>([\s\S]*?)<\/array>/,
  );
  if (!sectionMatch) return [];
  const arrayBody = sectionMatch[1];
  const indices = [];
  let depth = 0;
  let itemStart = -1;
  let idx = 0;
  const tagRe = /<(\/?)dict>/g;
  let m;
  while ((m = tagRe.exec(arrayBody)) !== null) {
    if (!m[1]) {
      if (depth === 0) itemStart = m.index;
      depth++;
    } else {
      depth--;
      if (depth === 0 && itemStart !== -1) {
        const block = arrayBody.slice(itemStart, tagRe.lastIndex);
        if (
          block.includes(`<string>${targetEscaped}</string>`) ||
          block.includes(`<string>${escapeXml(path.resolve(appPath))}</string>`) ||
          block.includes(`/${encodeURIComponent(path.basename(appPath))}/</string>`) ||
          block.includes(`<string>${targetName.replace(/\.app$/, '')}</string>`)
        ) {
          indices.push(idx);
        }
        idx++;
        itemStart = -1;
      }
    }
  }
  return indices;
}

function readDockXml(dockPlistPath) {
  const res = spawnSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', dockPlistPath], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (res.status !== 0) return '';
  return res.stdout || '';
}

function pinAppToDock(appPath, homeDir = os.homedir()) {
  const dockPlistPath = getDockPlistPath(homeDir);
  if (!fs.existsSync(dockPlistPath)) return { changed: false, reason: 'dock_plist_missing' };
  const xml = readDockXml(dockPlistPath);
  if (findDockAppIndices(xml, appPath).length > 0) {
    return { changed: false, reason: 'already_pinned' };
  }
  const tileXml = `<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>${escapeXml(path.resolve(appPath))}</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>`;
  const writeRes = spawnSync(
    '/usr/bin/defaults',
    ['write', 'com.apple.dock', 'persistent-apps', '-array-add', tileXml],
    { encoding: 'utf8', timeout: 5000 },
  );
  if (writeRes.status !== 0) {
    return { changed: false, reason: writeRes.stderr?.trim() || 'defaults_write_failed' };
  }
  spawnSync('/usr/bin/killall', ['Dock'], { encoding: 'utf8', timeout: 5000 });
  return { changed: true, reason: 'pinned' };
}

function unpinAppFromDock(appPath, homeDir = os.homedir()) {
  const dockPlistPath = getDockPlistPath(homeDir);
  if (!fs.existsSync(dockPlistPath)) return { changed: false, removedCount: 0 };
  const xml = readDockXml(dockPlistPath);
  const indices = findDockAppIndices(xml, appPath);
  if (indices.length === 0) return { changed: false, removedCount: 0 };

  let removedCount = 0;
  for (const idx of indices.sort((a, b) => b - a)) {
    const delRes = spawnSync(
      '/usr/libexec/PlistBuddy',
      ['-c', `Delete :persistent-apps:${idx}`, dockPlistPath],
      { encoding: 'utf8', timeout: 5000 },
    );
    if (delRes.status === 0) removedCount++;
  }
  if (removedCount > 0) {
    // Flush cfprefsd cache and reload Dock cleanly.
    spawnSync('/usr/bin/defaults', ['read', 'com.apple.dock', 'persistent-apps'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    spawnSync('/usr/bin/killall', ['Dock'], { encoding: 'utf8', timeout: 5000 });
  }
  return { changed: removedCount > 0, removedCount };
}

export function getMacServiceStatus({
  plistPath = getDefaultLaunchAgentPath(),
  appPath = getDefaultDockAppPath(),
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  const plistExists = fs.existsSync(plistPath);
  const appExists = fs.existsSync(appPath);
  let loaded = false;
  let running = false;
  let pid = null;
  if (process.platform === 'darwin' && uid !== null) {
    const res = spawnSync('/bin/launchctl', ['print', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], {
      encoding: 'utf8',
      timeout: 4000,
    });
    if (res.status === 0) {
      loaded = true;
      const out = res.stdout || '';
      const pidMatch = out.match(/\bpid\s*=\s*(\d+)/);
      if (pidMatch) {
        pid = Number(pidMatch[1]);
        running = true;
      } else if (/\bstate\s*=\s*running\b/.test(out)) {
        running = true;
      }
    }
  }
  return { label: LAUNCH_AGENT_LABEL, plistPath, plistExists, loaded, running, pid, appPath, appExists };
}

function verifyOwnedPlist(plistPath) {
  const st = fs.lstatSync(plistPath, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to modify non-regular plist path: ${plistPath}`);
  }
  const content = fs.readFileSync(plistPath, 'utf8');
  if (!content.includes(`<string>${LAUNCH_AGENT_LABEL}</string>`)) {
    throw new Error(`Refusing to remove ${plistPath}: not owned by ${LAUNCH_AGENT_LABEL}`);
  }
  return true;
}

function verifyOwnedDockApp(appPath) {
  const st = fs.lstatSync(appPath, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to modify non-directory app bundle path: ${appPath}`);
  }
  const infoPath = path.join(appPath, 'Contents', 'Info.plist');
  let content = '';
  try {
    content = fs.readFileSync(infoPath, 'utf8');
  } catch {
    throw new Error(`Refusing to remove ${appPath}: missing Contents/Info.plist`);
  }
  if (!content.includes(`<string>${DOCK_APP_BUNDLE_ID}</string>`)) {
    throw new Error(`Refusing to remove ${appPath}: not owned by ${DOCK_APP_BUNDLE_ID}`);
  }
  return true;
}

export function installMacService({
  nodeBin = process.execPath,
  cliPath,
  stateDir = DEFAULT_STATE_DIR,
  plistPath = getDefaultLaunchAgentPath(),
  appDir = getDefaultDockAppDir(),
  antigravityAppPath = '',
  effort = 'low',
  safetyProfile = SAFETY_PROFILES.CONSTRAINED_OPEN,
  model = '',
  homeDir = os.homedir(),
  pinDock = true,
  loadLaunchd = process.platform === 'darwin',
  dryRun = false,
} = {}) {
  const resolvedAntigravityApp = resolveAntigravityAppPath(antigravityAppPath, homeDir);
  const resolvedPlist = path.resolve(plistPath);
  const resolvedAppPath = path.join(path.resolve(appDir), DOCK_APP_NAME);
  const resolvedState = path.resolve(String(stateDir || DEFAULT_STATE_DIR));
  const logPath = path.join(resolvedState, 'daemon.log');
  const iconSource = path.join(resolvedAntigravityApp, 'Contents', 'Resources', 'icon.icns');
  const hasIcon = fs.existsSync(iconSource);

  const plistContent = buildLaunchAgentPlist({
    nodeBin,
    cliPath,
    stateDir: resolvedState,
    effort,
    safetyProfile,
    model,
    homeDir,
  });
  const infoPlistContent = buildLauncherInfoPlist({ hasIcon });
  const launcherScript = buildLauncherScript({
    label: LAUNCH_AGENT_LABEL,
    plistPath: resolvedPlist,
    antigravityAppPath: resolvedAntigravityApp,
  });

  if (dryRun) {
    return {
      dryRun: true,
      label: LAUNCH_AGENT_LABEL,
      plistPath: resolvedPlist,
      appPath: resolvedAppPath,
      logPath,
      pinDock,
      plistContent,
      launcherScript,
    };
  }

  // Prepare 0700 state directory and 0600 log file before launchd opens it.
  fs.mkdirSync(resolvedState, { recursive: true, mode: 0o700 });
  fs.chmodSync(resolvedState, 0o700);
  if (!fs.existsSync(logPath)) {
    fs.writeFileSync(logPath, '', { mode: 0o600 });
  }
  fs.chmodSync(logPath, 0o600);

  // Write LaunchAgent plist atomically.
  fs.mkdirSync(path.dirname(resolvedPlist), { recursive: true });
  if (fs.existsSync(resolvedPlist)) {
    verifyOwnedPlist(resolvedPlist);
  }
  const tmpPlist = `${resolvedPlist}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPlist, plistContent, { mode: 0o644 });
  fs.chmodSync(tmpPlist, 0o644);
  fs.renameSync(tmpPlist, resolvedPlist);

  // Build ~/Applications/Antigravity Ghost.app cleanly without touching /Applications/Antigravity.app.
  fs.mkdirSync(path.resolve(appDir), { recursive: true });
  if (fs.existsSync(resolvedAppPath)) {
    verifyOwnedDockApp(resolvedAppPath);
    fs.rmSync(resolvedAppPath, { recursive: true, force: true });
  }
  const contentsDir = path.join(resolvedAppPath, 'Contents');
  const macosDir = path.join(contentsDir, 'MacOS');
  const resDir = path.join(contentsDir, 'Resources');
  fs.mkdirSync(macosDir, { recursive: true, mode: 0o755 });
  fs.mkdirSync(resDir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlistContent, { mode: 0o644 });
  const execFile = path.join(macosDir, DOCK_APP_EXEC_NAME);
  fs.writeFileSync(execFile, launcherScript, { mode: 0o755 });
  fs.chmodSync(execFile, 0o755);
  if (hasIcon) {
    fs.copyFileSync(iconSource, path.join(resDir, 'icon.icns'));
  }

  let launchdLoaded = false;
  let launchdError = '';
  if (loadLaunchd && process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null) {
      const domain = `gui/${uid}`;
      const serviceTarget = `${domain}/${LAUNCH_AGENT_LABEL}`;
      spawnSync('/bin/launchctl', ['bootout', serviceTarget], { encoding: 'utf8', timeout: 5000 });
      const boot = spawnSync('/bin/launchctl', ['bootstrap', domain, resolvedPlist], {
        encoding: 'utf8',
        timeout: 8000,
      });
      if (boot.status !== 0) {
        launchdError = (boot.stderr || boot.stdout || 'launchctl bootstrap failed').trim();
      } else {
        spawnSync('/bin/launchctl', ['kickstart', '-k', serviceTarget], {
          encoding: 'utf8',
          timeout: 8000,
        });
        launchdLoaded = true;
      }
    }
  }

  let dockResult = { changed: false, reason: 'skipped' };
  if (pinDock && process.platform === 'darwin') {
    dockResult = pinAppToDock(resolvedAppPath, homeDir);
  }

  return {
    dryRun: false,
    label: LAUNCH_AGENT_LABEL,
    plistPath: resolvedPlist,
    appPath: resolvedAppPath,
    logPath,
    launchdLoaded,
    launchdError,
    dockResult,
  };
}

export function uninstallMacService({
  plistPath = getDefaultLaunchAgentPath(),
  appDir = getDefaultDockAppDir(),
  stateDir = DEFAULT_STATE_DIR,
  homeDir = os.homedir(),
  unpinDock = true,
  purgeState = false,
  unloadLaunchd = process.platform === 'darwin',
  dryRun = false,
} = {}) {
  const resolvedPlist = path.resolve(plistPath);
  const resolvedAppPath = path.join(path.resolve(appDir), DOCK_APP_NAME);
  const resolvedState = path.resolve(String(stateDir || DEFAULT_STATE_DIR));

  if (dryRun) {
    return {
      dryRun: true,
      label: LAUNCH_AGENT_LABEL,
      plistPath: resolvedPlist,
      appPath: resolvedAppPath,
      unpinDock,
      purgeState,
    };
  }

  let unloaded = false;
  if (unloadLaunchd && process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null) {
      const res = spawnSync('/bin/launchctl', ['bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], {
        encoding: 'utf8',
        timeout: 8000,
      });
      unloaded = res.status === 0;
      if (!unloaded && fs.existsSync(resolvedPlist)) {
        const res2 = spawnSync('/bin/launchctl', ['bootout', `gui/${uid}`, resolvedPlist], {
          encoding: 'utf8',
          timeout: 8000,
        });
        unloaded = res2.status === 0;
      }
    }
  }

  let plistRemoved = false;
  if (verifyOwnedPlist(resolvedPlist)) {
    fs.unlinkSync(resolvedPlist);
    plistRemoved = true;
  }

  let appRemoved = false;
  if (verifyOwnedDockApp(resolvedAppPath)) {
    fs.rmSync(resolvedAppPath, { recursive: true, force: true });
    appRemoved = true;
  }

  let dockResult = { changed: false, removedCount: 0 };
  if (unpinDock && process.platform === 'darwin') {
    dockResult = unpinAppFromDock(resolvedAppPath, homeDir);
  }

  let stateCleaned = [];
  if (purgeState) {
    if (fs.existsSync(resolvedState)) {
      const baseName = path.basename(resolvedState);
      if (baseName !== 'agy-ghost' && !baseName.startsWith('agy-ghost-')) {
        throw new Error(`Refusing to purge non-agy-ghost state directory: ${resolvedState}`);
      }
      fs.rmSync(resolvedState, { recursive: true, force: true });
      stateCleaned.push(resolvedState);
    }
  } else {
    for (const fileName of ['daemon.log', 'daemon.json']) {
      const p = path.join(resolvedState, fileName);
      try {
        if (fs.existsSync(p) && !fs.lstatSync(p).isSymbolicLink()) {
          fs.unlinkSync(p);
          stateCleaned.push(p);
        }
      } catch {}
    }
  }

  return {
    dryRun: false,
    label: LAUNCH_AGENT_LABEL,
    unloaded,
    plistRemoved,
    appRemoved,
    dockResult,
    stateCleaned,
  };
}

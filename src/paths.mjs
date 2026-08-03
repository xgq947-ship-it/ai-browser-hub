import os from 'node:os'
import path from 'node:path'

export const HUB_PROTOCOL_VERSION = '1.0.0'
export const HUB_VERSION = '0.1.5'

export function resolveHubHome({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const override = String(env.AI_BROWSER_HUB_HOME || '').trim()
  if (override) return path.resolve(override)
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'SankaiAI', 'AI Browser Hub')
  }
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return path.join(base, 'SankaiAI', 'AI Browser Hub')
  }
  const base = env.XDG_DATA_HOME || path.join(home, '.local', 'share')
  return path.join(base, 'sankaiai', 'ai-browser-hub')
}

export function resolveHubPaths(options = {}) {
  const home = resolveHubHome(options)
  return {
    home,
    dataDir: path.join(home, 'data'),
    profileDir: path.join(home, 'data', 'profile-v1'),
    runtimeDir: path.join(home, 'runtime'),
    statePath: path.join(home, 'runtime', 'hub-state.json'),
    logPath: path.join(home, 'runtime', 'hub.log'),
    managedPagesPath: path.join(home, 'runtime', 'managed-pages.json'),
    lifecycleLockDir: path.join(home, 'runtime', 'lifecycle.lock'),
    lifecycleLockPath: path.join(home, 'runtime', 'lifecycle.lock', 'owner.json'),
    lockDir: path.join(home, 'runtime', 'daemon.lock'),
    lockPath: path.join(home, 'runtime', 'daemon.lock', 'owner.json'),
    leasesDir: path.join(home, 'runtime', 'leases'),
    installDir: path.join(home, 'install'),
    installLockDir: path.join(home, 'install', '.install.lock'),
    installLockPath: path.join(home, 'install', '.install.lock', 'owner.json'),
    versionsDir: path.join(home, 'install', 'versions'),
    currentPath: path.join(home, 'install', 'current.json')
  }
}

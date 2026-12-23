import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

function getElectronApp(): typeof app | null {
  try {
    return app ?? null
  } catch {
    // vitest 等无 Electron 运行时
    return null
  }
}

function getAppPathSafely(): string | null {
  try {
    const electronApp = getElectronApp()
    if (electronApp && typeof electronApp.getAppPath === 'function') {
      return electronApp.getAppPath()
    }
  } catch {
    // vitest 等无 Electron 运行时
  }
  return null
}

function isPackagedSafely(): boolean {
  try {
    return Boolean(getElectronApp()?.isPackaged)
  } catch {
    return false
  }
}

function getUserDataPathSafely(): string | null {
  try {
    const electronApp = getElectronApp()
    if (electronApp && typeof electronApp.getPath === 'function') {
      const userData = electronApp.getPath('userData')
      if (typeof userData === 'string' && userData.trim()) return userData
    }
  } catch {
    // Electron 不可用或 userData 尚未就绪
  }
  return null
}

function fallbackUserDataPath(): string | null {
  const appData = process.env.APPDATA?.trim()
  return appData ? path.join(appData, 'DesktopPet') : null
}

/**
 * 解析实际用户数据目录。
 * 优先级：Electron userData → 打包态 APPDATA/DesktopPet。
 * 开发态且无 Electron 时返回 null，由调用方回退项目 data/。
 */
function resolveUserDataRoot(): string | null {
  const electronUserData = getUserDataPathSafely()
  if (electronUserData) return electronUserData
  if (isPackagedSafely()) return fallbackUserDataPath()
  return null
}

/** 解析仓库根目录（含 package.json） */
export function resolveProjectRoot(): string {
  const candidates = [process.cwd(), path.join(__dirname, '..')]
  const appPath = getAppPathSafely()
  if (appPath) candidates.push(appPath)
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir
    }
  }
  return process.cwd()
}

/** Live2D 导入包存放目录 */
export function resolveLayerPacksRoot(): string {
  const override = process.env.DESKTOP_PET_LAYER_PACKS?.trim()
  if (override) return override

  if (isPackagedSafely()) {
    const userDataRoot = resolveUserDataRoot()
    if (userDataRoot) return path.join(userDataRoot, 'layer-packs')
  }

  return path.join(resolveProjectRoot(), 'layer-packs')
}

/**
 * 技能目录根：开发态为项目根 skills/，打包态为 resources/skills/（extraResources）。
 * 技能随版本控制并打进安装包，与 live2d 资源一致。
 */
export function resolveSkillsRoot(): string {
  if (process.env.DESKTOP_PET_SKILLS) return process.env.DESKTOP_PET_SKILLS
  try {
    if (isPackagedSafely() && process.resourcesPath) {
      return path.join(process.resourcesPath, 'skills')
    }
  } catch {
    // vitest 等无 Electron 运行时
  }
  return path.join(resolveProjectRoot(), 'skills')
}

export type DataSubpath =
  | 'chat'
  | 'memory'
  | 'knowledge'
  | 'traces'
  | 'logs'
  | 'models'
  | 'reminders'
  | 'config'
  | 'novels'
  | 'relationships'

/** 运行时持久化数据根目录（默认 <projectRoot>/data/） */
export function resolveDataRoot(): string {
  // 测试、便携模式和显式部署最优先。
  const explicitDataRoot = process.env.DESKTOP_PET_DATA?.trim()
  if (explicitDataRoot) return explicitDataRoot

  const packaged = isPackagedSafely()
  const forceUserData = process.env.DESKTOP_PET_USE_USER_DATA === '1'
  if (forceUserData || packaged) {
    const userDataRoot = resolveUserDataRoot()
    if (userDataRoot) return userDataRoot
  }

  return path.join(resolveProjectRoot(), 'data')
}

/** 数据根目录下的子路径 */
export function resolveDataSubpath(subpath: DataSubpath): string {
  return path.join(resolveDataRoot(), subpath)
}

/** 链路追踪数据目录：sessions（会话事件流）/ blobs（外置原文）/ legacy（旧日报只读保留） */
export type TraceDirPaths = {
  root: string
  sessions: string
  blobs: string
  legacy: string
}

export function resolveTracePaths(): TraceDirPaths {
  const root = resolveDataSubpath('traces')
  return {
    root,
    sessions: path.join(root, 'sessions'),
    blobs: path.join(root, 'blobs'),
    legacy: path.join(root, 'legacy'),
  }
}

/**
 * 把任意字符串编码为单个安全路径段：安全码元保持字面，其余（含 `~`、分隔符、`.`/`..`）
 * 转义为 `~XXXX`。会话 id 来自渲染进程输入，落盘前 MUST 经过本函数，避免路径穿越。
 */
export function encodeTraceSegment(raw: string): string {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

const ALL_SUBPATHS: DataSubpath[] = [
  'chat',
  'memory',
  'knowledge',
  'traces',
  'logs',
  'models',
  'reminders',
  'config',
  'novels',
  'relationships',
]

/** 确保数据子目录存在（含链路追踪的 sessions/blobs/legacy） */
export async function ensureDataDirs(): Promise<void> {
  const { mkdir } = await import('node:fs/promises')
  const trace = resolveTracePaths()
  await Promise.all([
    ...ALL_SUBPATHS.map((subpath) =>
      mkdir(resolveDataSubpath(subpath), { recursive: true }),
    ),
    mkdir(trace.sessions, { recursive: true }),
    mkdir(trace.blobs, { recursive: true }),
    mkdir(trace.legacy, { recursive: true }),
  ])
}

import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => ({
  isPackaged: false,
  appPath: '',
  userData: '',
  getPathError: false,
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electronMock.isPackaged
    },
    getAppPath: () => electronMock.appPath,
    getPath: (name: string) => {
      if (electronMock.getPathError) throw new Error('userData unavailable')
      if (name !== 'userData') throw new Error(`unexpected path: ${name}`)
      return electronMock.userData
    },
  },
}))

const ENV_KEYS = [
  'DESKTOP_PET_DATA',
  'DESKTOP_PET_USE_USER_DATA',
  'DESKTOP_PET_LAYER_PACKS',
  'APPDATA',
] as const

describe('projectPaths', () => {
  const previousEnv = new Map<string, string | undefined>()
  let tempRoot = ''

  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key])

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      const value = previousEnv.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    electronMock.isPackaged = false
    electronMock.appPath = ''
    electronMock.userData = ''
    electronMock.getPathError = false
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
    tempRoot = ''
  })

  it('ensureDataDirs creates novels/ and relationships/', async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'pet-data-'))
    process.env.DESKTOP_PET_DATA = tempRoot
    const { ensureDataDirs, resolveDataSubpath } = await import('./projectPaths')
    await ensureDataDirs()
    const novelsDir = resolveDataSubpath('novels')
    expect(novelsDir).toBe(path.join(tempRoot, 'novels'))
    await mkdir(novelsDir, { recursive: true })
    await expect(access(novelsDir)).resolves.toBeUndefined()

    const relationshipsDir = resolveDataSubpath('relationships')
    expect(relationshipsDir).toBe(path.join(tempRoot, 'relationships'))
    await expect(access(relationshipsDir)).resolves.toBeUndefined()
  })

  it('DESKTOP_PET_DATA 优先于打包态 userData', async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'pet-data-'))
    electronMock.isPackaged = true
    electronMock.userData = path.join(tempRoot, 'user-data')
    process.env.DESKTOP_PET_DATA = path.join(tempRoot, 'explicit')
    const { resolveDataRoot } = await import('./projectPaths')
    expect(resolveDataRoot()).toBe(path.join(tempRoot, 'explicit'))
  })

  it('打包态使用 userData，不把数据写进 app.asar', async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'pet-data-'))
    electronMock.isPackaged = true
    electronMock.appPath = path.join(tempRoot, 'resources', 'app.asar')
    electronMock.userData = path.join(tempRoot, 'user-data')
    delete process.env.DESKTOP_PET_DATA
    const { resolveDataRoot } = await import('./projectPaths')
    const root = resolveDataRoot()
    expect(root).toBe(electronMock.userData)
    expect(root).not.toContain('app.asar')
  })

  it('打包态 userData 不可用时回退 APPDATA/DesktopPet', async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'pet-data-'))
    electronMock.isPackaged = true
    electronMock.getPathError = true
    process.env.APPDATA = path.join(tempRoot, 'roaming')
    delete process.env.DESKTOP_PET_DATA
    const { resolveDataRoot } = await import('./projectPaths')
    expect(resolveDataRoot()).toBe(path.join(tempRoot, 'roaming', 'DesktopPet'))
  })

  it('打包态 layer-packs 位于 userData 下', async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'pet-data-'))
    electronMock.isPackaged = true
    electronMock.userData = path.join(tempRoot, 'user-data')
    delete process.env.DESKTOP_PET_LAYER_PACKS
    const { resolveLayerPacksRoot } = await import('./projectPaths')
    expect(resolveLayerPacksRoot()).toBe(path.join(electronMock.userData, 'layer-packs'))
  })

  it('DESKTOP_PET_LAYER_PACKS 优先', async () => {
    electronMock.isPackaged = true
    electronMock.userData = 'C:/ignored'
    process.env.DESKTOP_PET_LAYER_PACKS = 'D:/custom-packs'
    const { resolveLayerPacksRoot } = await import('./projectPaths')
    expect(resolveLayerPacksRoot()).toBe('D:/custom-packs')
  })
})

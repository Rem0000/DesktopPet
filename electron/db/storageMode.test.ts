import { describe, expect, it } from 'vitest'
import { isSqliteStorageEnabled, resolveStorageMode } from './storageMode'

describe('storage mode', () => {
  it('defaults to JSON and enables SQLite only by explicit switch', () => {
    expect(resolveStorageMode(undefined)).toBe('json')
    expect(resolveStorageMode('')).toBe('json')
    expect(resolveStorageMode('json')).toBe('json')
    expect(resolveStorageMode('other')).toBe('json')
    expect(resolveStorageMode('sqlite')).toBe('sqlite')
    expect(resolveStorageMode(' SQLITE ')).toBe('sqlite')
    expect(isSqliteStorageEnabled('sqlite')).toBe(true)
  })
})

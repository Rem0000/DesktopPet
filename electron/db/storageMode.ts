/**
 * 存储模式开关。
 *
 * 默认保持 JSON 模式；只有显式设置 `DESKTOP_PET_STORAGE=sqlite` 才启用 SQLite。
 */

export type StorageMode = 'json' | 'sqlite';

export const STORAGE_MODE_ENV = 'DESKTOP_PET_STORAGE';

export function resolveStorageMode(value: string | undefined = process.env[STORAGE_MODE_ENV]): StorageMode {
  return value?.trim().toLowerCase() === 'sqlite' ? 'sqlite' : 'json';
}

export function isSqliteStorageEnabled(value?: string): boolean {
  return resolveStorageMode(value) === 'sqlite';
}

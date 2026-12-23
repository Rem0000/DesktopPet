import { beforeEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTest } from './database'
import { SqliteFtsIndex } from './SqliteFtsIndex'
import { SqliteVectorStore } from './SqliteVectorStore'

function basis(index: number, dim = 512): number[] {
  const vector = new Array<number>(dim).fill(0)
  vector[index] = 1
  return vector
}

describe('SqliteVectorStore', () => {
  beforeEach(() => {
    resetDatabaseForTest()
  })

  it('supports CRUD, batch writes and cosine search on 512-dim vectors', async () => {
    const store = new SqliteVectorStore(resetDatabaseForTest())
    await store.initialize()
    await store.upsert('a', basis(0))
    await store.upsertMany([
      { id: 'b', vector: basis(1) },
      { id: 'c', vector: basis(2) },
    ])

    expect(store.has('a')).toBe(true)
    expect(store.listIds()).toEqual(['a', 'b', 'c'])
    expect(store.get('a')?.[0]).toBeCloseTo(1)
    expect(store.search(basis(1), 2).map((hit) => hit.id)).toEqual(['b', 'c'])
    expect(store.search(basis(1), 2)[0]?.score).toBeCloseTo(1)

    await store.upsert('b', basis(3))
    expect(store.get('b')?.[3]).toBeCloseTo(1)
    expect(store.search(basis(1), 2)[0]?.id).not.toBe('b')

    await store.delete('a')
    expect(store.has('a')).toBe(false)
    await store.deleteMany(['b'])
    expect(store.listIds()).toEqual(['c'])
    await store.clear()
    expect(store.listIds()).toEqual([])
  })

  it('rejects vectors with a dimension other than 512', async () => {
    const store = new SqliteVectorStore(resetDatabaseForTest())
    await expect(store.upsert('bad', [1, 2, 3])).rejects.toThrow(/维度不匹配/)
  })
})

describe('SqliteFtsIndex', () => {
  it('supports Chinese token search and keeps the index consistent on updates/deletes', () => {
    const db = resetDatabaseForTest()
    const index = new SqliteFtsIndex(db)
    index.upsert('m1', '小明喜欢喝咖啡，也喜欢养猫')
    index.upsert('m2', '用户正在准备考研')
    index.upsertMany([
      { id: 'm3', text: '咖啡冲泡方法和口味偏好' },
    ])

    expect(index.search('咖啡', 10).map((hit) => hit.id)).toEqual(['m1', 'm3'])
    expect(index.search('考研', 10).map((hit) => hit.id)).toEqual(['m2'])

    index.upsert('m2', '用户已经完成考试')
    expect(index.search('考研', 10)).toHaveLength(0)
    expect(index.search('完成考试', 10)[0]?.id).toBe('m2')

    expect(index.delete('m1')).toBe(true)
    expect(index.search('咖啡', 10).map((hit) => hit.id)).toEqual(['m3'])
    index.clear()
    expect(index.search('咖啡', 10)).toHaveLength(0)
  })
})

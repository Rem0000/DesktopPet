import { describe, expect, it } from 'vitest'
import { Bm25Index } from './bm25Index'
import { hybridSearch } from './hybridSearch'
import { installMockEmbeddingPipeline } from './testHelpers'

describe('hybridSearch', () => {
  it('融合稀疏与向量召回并返回来源标记', async () => {
    installMockEmbeddingPipeline()
    const corpus = [
      { id: 'a', text: '秋招智能体路线 本地知识库 RAG' },
      { id: 'b', text: 'Live2D 导入与动作播放' },
      { id: 'c', text: '番茄钟不在本期范围' },
    ]
    const vectors = new Map<string, number[]>([
      ['a', [0.9, 0.1, 0, 0, 0, 0, 0, 0]],
      ['b', [0.1, 0.9, 0, 0, 0, 0, 0, 0]],
      ['c', [0, 0, 0.9, 0.1, 0, 0, 0, 0]],
    ])

    const hits = await hybridSearch('秋招路线 RAG', corpus, {
      topK: 2,
      embedQuery: async () => [0.85, 0.15, 0, 0, 0, 0, 0, 0],
      getVector: (id) => vectors.get(id),
    })

    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.id).toBe('a')
    expect(['sparse', 'vector', 'both']).toContain(hits[0]?.recallSource)
  })

  it('启用 fake reranker 时最终顺序跟随 rerank 分', async () => {
    installMockEmbeddingPipeline()
    const corpus = [
      { id: 'a', text: '秋招智能体路线 本地知识库 RAG' },
      { id: 'b', text: 'Live2D 导入与动作播放' },
      { id: 'c', text: '番茄钟番茄钟 番茄钟番茄钟' },
    ]
    const vectors = new Map<string, number[]>([
      ['a', [0.9, 0.1, 0, 0, 0, 0, 0, 0]],
      ['b', [0.1, 0.9, 0, 0, 0, 0, 0, 0]],
      ['c', [0, 0, 0.9, 0.1, 0, 0, 0, 0]],
    ])

    // 与线性分无关的确定性打分：c > b > a
    const rerankOrder: Record<string, number> = { a: 1, b: 2, c: 3 }
    const hits = await hybridSearch('秋招路线 RAG', corpus, {
      topK: 3,
      embedQuery: async () => [0.85, 0.15, 0, 0, 0, 0, 0, 0],
      getVector: (id) => vectors.get(id),
      reranker: async (_query, candidates) =>
        candidates.map((candidate) => ({
          id: candidate.id,
          score: rerankOrder[candidate.id] ?? 0,
        })),
    })

    expect(hits.map((hit) => hit.id)).toEqual(['c', 'b', 'a'])
    expect(hits[0]?.rerankScore).toBe(3)
    expect(hits[2]?.rerankScore).toBe(1)
  })

  it('可注入外部稀疏索引，替代内存 Bm25Index', async () => {
    const calls: Array<{ query: string; topK: number }> = []
    const hits = await hybridSearch(
      '注入查询',
      [
        { id: 'a', text: '普通文本' },
        { id: 'b', text: '另一段文本' },
      ],
      {
        topK: 2,
        embedQuery: async () => [1, 0],
        getVector: () => undefined,
        searchVector: () => [{ id: 'b', score: 1 }],
        searchSparse: (query, topK) => {
          calls.push({ query, topK })
          return [{ id: 'b', score: 10 }]
        },
      },
    )
    expect(calls).toEqual([{ query: '注入查询', topK: 20 }])
    expect(hits[0]?.id).toBe('b')
    expect(hits[0]?.recallSource).toBe('both')
  })

  it('过滤外部索引中不在当前语料的陈旧命中，避免挤占候选', async () => {
    const hits = await hybridSearch(
      '查询',
      [{ id: 'active', text: '当前有效内容' }],
      {
        topK: 1,
        rerankTopK: 1,
        sparseTopK: 1,
        vectorTopK: 1,
        embedQuery: async () => [1, 0],
        getVector: () => undefined,
        searchSparse: () => [{ id: 'stale', score: 100 }],
        searchVector: () => [{ id: 'active', score: 1 }],
      },
    )

    expect(hits.map((hit) => hit.id)).toEqual(['active'])
    expect(hits[0]?.recallSource).toBe('vector')
  })

  it('reranker 打分抛错时回退线性 Rerank，检索不中断', async () => {
    installMockEmbeddingPipeline()
    const corpus = [
      { id: 'a', text: '秋招智能体路线 本地知识库 RAG' },
      { id: 'b', text: 'Live2D 导入与动作播放' },
      { id: 'c', text: '番茄钟不在本期范围' },
    ]
    const vectors = new Map<string, number[]>([
      ['a', [0.9, 0.1, 0, 0, 0, 0, 0, 0]],
      ['b', [0.1, 0.9, 0, 0, 0, 0, 0, 0]],
      ['c', [0, 0, 0.9, 0.1, 0, 0, 0, 0]],
    ])

    const hits = await hybridSearch('秋招路线 RAG', corpus, {
      topK: 2,
      embedQuery: async () => [0.85, 0.15, 0, 0, 0, 0, 0, 0],
      getVector: (id) => vectors.get(id),
      reranker: async () => {
        throw new Error('reranker 模型不可用')
      },
    })

    expect(hits[0]?.id).toBe('a')
    expect(hits[0]?.rerankScore).toBeUndefined()
  })
})

describe('Bm25Index', () => {
  it('中文 n-gram 增强可命中部分重合', () => {
    const index = new Bm25Index()
    index.build([
      { id: '1', text: '秋招智能体路线包含本地知识库 RAG' },
      { id: '2', text: '无关内容' },
    ])
    const hits = index.search('秋招路线', 2)
    expect(hits[0]?.id).toBe('1')
  })
})

import type {
  AgentTool,
  AgentToolContext,
  ToolCategory,
  ToolConfigOverride,
  ToolRiskLevel,
} from '../../src/chat/contracts'

export type ToolConfigOverrides = Record<string, ToolConfigOverride>

export type RegisteredToolMeta = {
  name: string
  description: string
  enabled: boolean
  riskLevel: ToolRiskLevel
  category: ToolCategory
  concurrencySafe: boolean
  maxOutputChars: number
  hasParameters: boolean
}

export type ToolExecutionPolicy = {
  category: ToolCategory
  concurrencySafe: boolean
  maxOutputChars: number
  riskLevel: ToolRiskLevel
}

export const DEFAULT_TOOL_MAX_OUTPUT_CHARS = 20_000

function resolveEnabled(
  tool: AgentTool,
  overrides: ToolConfigOverrides,
): boolean {
  const override = overrides[tool.name]?.enabled
  if (typeof override === 'boolean') return override
  return tool.enabled !== false
}

function resolveRiskLevel(tool: AgentTool): ToolRiskLevel {
  return tool.riskLevel === 'confirm' ? 'confirm' : 'safe'
}

function resolveCategory(tool: AgentTool): ToolCategory {
  if (tool.category) return tool.category
  return resolveRiskLevel(tool) === 'confirm' ? 'write' : 'other'
}

function resolveConcurrencySafe(tool: AgentTool, category: ToolCategory): boolean {
  // 只有只读/检索工具可以并行；即使工具误声明为并发安全，
  // 写、执行、记忆和其他副作用工具也必须串行执行。
  if (category !== 'read' && category !== 'search') return false
  if (typeof tool.concurrencySafe === 'boolean') return tool.concurrencySafe
  return true
}

function resolveMaxOutputChars(tool: AgentTool): number {
  const value = tool.maxOutputChars
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_TOOL_MAX_OUTPUT_CHARS
  }
  return Math.min(200_000, Math.max(1_000, Math.round(value)))
}

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>()
  private overrides: ToolConfigOverrides = {}

  register(tool: AgentTool): void {
    if (!tool.name.trim()) throw new Error('工具名称不能为空')
    if (this.tools.has(tool.name)) throw new Error(`工具已注册：${tool.name}`)
    if (typeof tool.renderForModel !== 'function') {
      throw new Error(`工具 ${tool.name} 缺少 renderForModel，禁止注册（fail-fast）`)
    }
    this.tools.set(tool.name, tool)
  }

  /** 用本地配置覆盖 enabled；缺失项保持代码默认 */
  applyOverrides(overrides: ToolConfigOverrides): void {
    this.overrides = { ...overrides }
  }

  getOverrides(): ToolConfigOverrides {
    return { ...this.overrides }
  }

  list(): readonly AgentTool[] {
    return [...this.tools.values()]
  }

  listMeta(): RegisteredToolMeta[] {
    return this.list().map((tool) => {
      const category = resolveCategory(tool)
      return {
        name: tool.name,
        description: tool.description,
        enabled: resolveEnabled(tool, this.overrides),
        riskLevel: resolveRiskLevel(tool),
        category,
        concurrencySafe: resolveConcurrencySafe(tool, category),
        maxOutputChars: resolveMaxOutputChars(tool),
        hasParameters: Boolean(tool.parameters),
      }
    })
  }

  /** 规划阶段仅暴露已启用且带 parameters 的工具 */
  listForPlanning(): AgentTool[] {
    return this.list().filter(
      (tool) => resolveEnabled(tool, this.overrides) && tool.parameters,
    )
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name)
  }

  isEnabled(name: string): boolean {
    const tool = this.tools.get(name)
    if (!tool) return false
    return resolveEnabled(tool, this.overrides)
  }

  getRiskLevel(name: string): ToolRiskLevel | undefined {
    const tool = this.tools.get(name)
    if (!tool) return undefined
    return resolveRiskLevel(tool)
  }

  getExecutionPolicy(
    name: string,
    _input?: unknown,
    _ctx?: AgentToolContext,
  ): ToolExecutionPolicy | undefined {
    const tool = this.tools.get(name)
    if (!tool) return undefined
    const category = resolveCategory(tool)
    return {
      category,
      concurrencySafe: resolveConcurrencySafe(tool, category),
      maxOutputChars: resolveMaxOutputChars(tool),
      riskLevel: resolveRiskLevel(tool),
    }
  }

  /** 注销工具(技能卸载用)。幂等:未注册时静默。 */
  unregister(name: string): void {
    this.tools.delete(name)
  }
}

export const defaultToolRegistry = new ToolRegistry()

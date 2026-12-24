import {
  AIMessageChunk,
  SystemMessage,
  getBufferString,
  type BaseMessage,
} from '@langchain/core/messages'
import { ChatOpenAI } from '@langchain/openai'
import type { AgentTool, ProviderRuntimeConfig } from '../../src/chat/contracts'
import type { TokenUsage } from '../../src/trace/contracts'
import { estimateUsage, toTokenUsage } from '../chat/deepSeekProvider'

export type AgentModelToolCall = {
  id: string
  name: string
  input: unknown
}

export type AgentModelRequest = {
  messages: BaseMessage[]
  tools: AgentTool[]
  systemPrompt: string
  config: ProviderRuntimeConfig
  signal: AbortSignal
  onTextDelta?: (delta: string) => void
  onReasoningDelta?: (delta: string) => void
}

export type AgentModelResult = {
  text: string
  toolCalls: AgentModelToolCall[]
  usage: TokenUsage
  finishReason?: string
}

export interface AgentModel {
  stream(request: AgentModelRequest): Promise<AgentModelResult>
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && 'text' in part) {
        return typeof part.text === 'string' ? part.text : ''
      }
      return ''
    })
    .join('')
}

function toOpenAiTools(tools: AgentTool[]) {
  return tools
    .filter((tool) => Boolean(tool.parameters))
    .map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters!,
      },
    }))
}

function normalizeToolCalls(
  raw: Array<{ id?: string; name: string; args?: unknown }> | undefined,
  messageId: string,
): AgentModelToolCall[] {
  if (!raw) return []
  return raw.map((call, index) => ({
    id: call.id || `${messageId}:call:${index}`,
    name: call.name,
    input:
      call.args && typeof call.args === 'object' && !Array.isArray(call.args)
        ? call.args
        : {},
  }))
}

export class DeepSeekAgentModel implements AgentModel {
  async stream(request: AgentModelRequest): Promise<AgentModelResult> {
    const model = new ChatOpenAI({
      apiKey: request.config.apiKey,
      model: request.config.model,
      streaming: true,
      timeout: 60_000,
      maxRetries: 1,
      configuration: { baseURL: request.config.baseUrl },
    })
    const bound = model.bindTools(toOpenAiTools(request.tools), { tool_choice: 'auto' })
    const input = [new SystemMessage(request.systemPrompt), ...request.messages]
    const stream = await bound.stream(input, { signal: request.signal })

    let aggregate: AIMessageChunk | undefined
    let text = ''
    for await (const chunk of stream) {
      aggregate = aggregate ? aggregate.concat(chunk) : chunk
      const token = textFromContent(chunk.content)
      if (token) {
        text += token
        request.onTextDelta?.(token)
      }
      const reasoning = chunk.additional_kwargs?.reasoning_content
      if (typeof reasoning === 'string' && reasoning) {
        request.onReasoningDelta?.(reasoning)
      }
    }

    const finishReason =
      typeof aggregate?.response_metadata?.finish_reason === 'string'
        ? aggregate.response_metadata.finish_reason
        : undefined
    const reportedUsage = toTokenUsage(
      aggregate?.usage_metadata as Parameters<typeof toTokenUsage>[0],
      aggregate?.response_metadata?.usage as Parameters<typeof toTokenUsage>[1],
    )
    const messageId = aggregate?.id || 'agent-model-message'
    const toolCalls = normalizeToolCalls(aggregate?.tool_calls, messageId)

    return {
      text,
      toolCalls,
      usage:
        reportedUsage ??
        estimateUsage(getBufferString(input), `${text}\n${JSON.stringify(toolCalls)}`),
      finishReason,
    }
  }
}

export type MockAgentResponse = Omit<AgentModelResult, 'usage'> & {
  usage?: TokenUsage
}

export class MockAgentModel implements AgentModel {
  private callIndex = 0

  constructor(
    private readonly responses:
      | MockAgentResponse[]
      | ((
          request: AgentModelRequest,
          callIndex: number,
        ) => MockAgentResponse | Promise<MockAgentResponse>),
  ) {}

  async stream(request: AgentModelRequest): Promise<AgentModelResult> {
    const index = this.callIndex++
    const response =
      typeof this.responses === 'function'
        ? await this.responses(request, index)
        : this.responses[Math.min(index, this.responses.length - 1)]
    if (!response) throw new Error('MockAgentModel 没有可用响应')

    if (response.text) request.onTextDelta?.(response.text)
    return {
      ...response,
      usage:
        response.usage ?? {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
    }
  }
}
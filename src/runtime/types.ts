import type { ZodRawShape } from 'zod';

import type { ArgusRuntimeConfig, ArgusRuntimeType } from '../config/env.js';

export interface RuntimeUsage {
  inputTokens: number;
  /** Input tokens served from the provider prompt cache, when reported. */
  cachedInputTokens?: number;
  outputTokens: number;
}

export interface RuntimeTextContentBlock {
  type: 'text';
  text: string;
}

export interface RuntimeToolResult {
  content: RuntimeTextContentBlock[];
}

export interface RuntimeToolDefinition<TArgs = any> {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  execute: (args: TArgs) => Promise<RuntimeToolResult>;
}

export interface RuntimeExecuteOptions {
  prompt: string | AsyncIterable<unknown>;
  cwd: string;
  maxTurns: number;
  model?: string;
  settingSources?: string[];
  abortController?: AbortController;
  tools?: RuntimeToolDefinition<any>[];
  toolNamespace?: string;
  /**
   * 本次执行的推理强度覆盖值（例如验证阶段缺省降到 medium）。
   * 未设置时沿用 runtime config 的全局值。
   */
  reasoningEffort?: string;
  /** Reviewer-only closing phase; validators and other runtime users opt out. */
  completionBudget?: { reserveTurns: number; toolNames: string[] };
}

export interface RuntimeGenerateTextOptions {
  prompt: string;
  model?: string;
  maxOutputTokens?: number;
  abortController?: AbortController;
}

export interface RuntimeGenerateTextResult {
  /** Best-effort provider text unless completion explicitly confirms final-answer provenance. */
  text: string;
  usage?: RuntimeUsage;
  /** 'complete' means the provider confirmed that text is the normally finished final answer. */
  completion?: 'complete' | 'incomplete';
}

export interface RuntimeAssistantTextEvent {
  type: 'assistant.text';
  text: string;
}

export interface RuntimeActivityEvent {
  type: 'activity';
  event: string;
}

export interface RuntimeResultEvent {
  type: 'result';
  status: string;
  text?: string;
  /** All reported requests for this prompt, including tool turns; excludes earlier prompts. */
  usage?: RuntimeUsage;
  error?: string;
  /**
   * pi-ai 透传的上游终止原因（如 `incomplete.max_output_tokens`），
   * 供调用方区分「预算截断」和其它 incomplete。
   */
  rawStopReason?: string;
}

export type RuntimeEvent = RuntimeAssistantTextEvent | RuntimeActivityEvent | RuntimeResultEvent;

export interface RuntimeExecution extends AsyncIterable<RuntimeEvent> {
  close(): Promise<void>;
}

export interface AgentRuntime {
  kind: ArgusRuntimeType;
  config: ArgusRuntimeConfig;
  generateText(options: RuntimeGenerateTextOptions): Promise<RuntimeGenerateTextResult>;
  execute(options: RuntimeExecuteOptions): RuntimeExecution;
}

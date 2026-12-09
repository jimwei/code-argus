import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const { createRuntimeFromEnvMock, closeMock, executeMock } = vi.hoisted(() => ({
  createRuntimeFromEnvMock: vi.fn(),
  closeMock: vi.fn(async () => undefined),
  executeMock: vi.fn(),
}));

vi.mock('../../src/runtime/factory.js', () => ({
  createRuntimeFromEnv: createRuntimeFromEnvMock,
}));

import {
  customIssuesToRawIssues,
  executeCustomAgent,
} from '../../src/review/custom-agents/executor.js';
import type { LoadedCustomAgent } from '../../src/review/custom-agents/types.js';

function createAgent(): LoadedCustomAgent {
  return {
    id: 'custom:test-agent',
    source_file: '.argus/agents/test-agent.yaml',
    name: 'test-agent',
    description: 'Review API changes',
    prompt: 'Inspect the diff and report issues.',
    enabled: true,
  };
}

describe('custom agent executor runtime bridge', () => {
  beforeEach(() => {
    closeMock.mockClear();
    executeMock.mockReset();
    createRuntimeFromEnvMock.mockReset();
  });

  it('executes custom agents through the runtime tool bridge', async () => {
    createRuntimeFromEnvMock.mockReturnValue({
      kind: 'claude-agent',
      config: {
        runtime: 'claude-agent',
        models: {
          main: 'claude-main',
          light: 'claude-light',
          validator: 'claude-validator',
        },
        claude: {
          apiKey: 'claude-key',
          source: 'argus',
        },
      },
      execute: executeMock.mockImplementation((options) => ({
        async *[Symbol.asyncIterator]() {
          await options.tools?.[0]?.execute({
            file: 'src/api/service.ts',
            line_start: 18,
            line_end: 21,
            title: 'Missing error handling',
            description: 'The new API path swallows failures.',
            suggestion: 'Handle and surface network failures.',
            related_files: ['src/api/client.ts'],
            confidence: 0.9,
          });

          yield {
            type: 'result',
            status: 'success',
            usage: {
              inputTokens: 11,
              outputTokens: 7,
            },
            text: 'Done',
          };
        },
        close: closeMock,
      })),
    });

    const result = await executeCustomAgent(createAgent(), {
      repoPath: 'C:\\repo',
      diffContent: '+fetch("/api/service")',
      language: 'en',
    });

    expect(createRuntimeFromEnvMock).toHaveBeenCalledTimes(1);
    expect(executeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: 'C:\\repo',
        maxTurns: 20,
        toolNamespace: 'custom-agent-tools',
        tools: expect.any(Array),
      })
    );

    const runtimeOptions = executeMock.mock.calls[0]?.[0];
    expect(runtimeOptions.prompt).toContain('Inspect the diff and report issues.');
    expect(runtimeOptions.prompt).toContain('fetch("/api/service")');

    expect(result.agent_id).toBe('custom:test-agent');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      file: 'src/api/service.ts',
      line_start: 18,
      line_end: 21,
      title: 'Missing error handling',
      description: 'The new API path swallows failures.',
      suggestion: 'Handle and surface network failures.',
      related_files: ['src/api/client.ts'],
      source_agent: 'custom:test-agent',
    });
    expect(customIssuesToRawIssues([result])[0]?.related_files).toEqual(['src/api/client.ts']);
    expect(result.input_tokens_used).toBe(11);
    expect(result.output_tokens_used).toBe(7);
    expect(result.tokens_used).toBe(18);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('reports runtime error results as failures without losing their known usage', async () => {
    createRuntimeFromEnvMock.mockReturnValue({
      kind: 'openai-responses',
      execute: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            status: 'error',
            error: 'upstream disconnected',
            usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10 },
          };
        },
        close: closeMock,
      }),
    });
    const callbacks = { onAgentComplete: vi.fn(), onAgentError: vi.fn() };
    const result = await executeCustomAgent(
      createAgent(),
      {
        repoPath: 'C:\\repo',
        diffContent: '+fetch("/api/service")',
        language: 'en',
      },
      callbacks
    );

    expect(result.error).toBe('upstream disconnected');
    expect(result.tokens_used).toBe(110);
    expect(result.cached_input_tokens_used).toBe(20);
    expect(callbacks.onAgentError).toHaveBeenCalledTimes(1);
    expect(callbacks.onAgentComplete).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('rejects custom-agent issues with unknown categories and normalizes aliases', async () => {
    let toolResultText = '';

    createRuntimeFromEnvMock.mockReturnValue({
      kind: 'openai-responses',
      config: {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
      },
      execute: executeMock.mockImplementation((options) => ({
        async *[Symbol.asyncIterator]() {
          const reportIssue = options.tools?.find(
            (tool: { name: string }) => tool.name === 'report_issue'
          );
          const rejected = await reportIssue?.execute({
            file: 'src/api/service.ts',
            line_start: 18,
            line_end: 21,
            title: 'Unknown category',
            description: 'The model used a category outside the enum.',
            confidence: 0.9,
            category: 'correct-ness',
          });
          toolResultText = rejected?.content?.[0]?.text ?? '';

          await reportIssue?.execute({
            file: 'src/api/service.ts',
            line_start: 18,
            line_end: 21,
            title: 'Alias category',
            description: 'The model used a known alias.',
            confidence: 0.9,
            category: 'Correctness',
          });

          yield {
            type: 'result',
            status: 'success',
            usage: { inputTokens: 3, outputTokens: 2 },
            text: 'Done',
          };
        },
        close: closeMock,
      })),
    });

    const result = await executeCustomAgent(createAgent(), {
      repoPath: 'C:\\repo',
      diffContent: '+fetch("/api/service")',
      language: 'en',
    });

    expect(toolResultText).toMatch(/unknown category/i);
    expect(toolResultText).toContain('maintainability');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.title).toBe('Alias category');
    expect(result.issues[0]?.category).toBe('logic');
  });

  it('rejects custom-agent issues without a file path and reports the rejection', async () => {
    let toolResultText = '';
    let schemaAcceptsMissingFile = false;
    const onIssueRejected = vi.fn();

    createRuntimeFromEnvMock.mockReturnValue({
      kind: 'openai-responses',
      config: {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
      },
      execute: executeMock.mockImplementation((options) => ({
        async *[Symbol.asyncIterator]() {
          const reportIssue = options.tools?.find(
            (tool: { name: string }) => tool.name === 'report_issue'
          );
          const issueWithoutFile = {
            line_start: 310,
            line_end: 310,
            title: 'Missing file path',
            description: 'The finding cannot be grounded without a source file.',
            confidence: 0.9,
          };
          schemaAcceptsMissingFile = z
            .object(reportIssue.inputSchema)
            .safeParse(issueWithoutFile).success;
          const rejected = await reportIssue?.execute(issueWithoutFile);
          toolResultText = rejected?.content?.[0]?.text ?? '';

          yield {
            type: 'result',
            status: 'success',
            usage: { inputTokens: 3, outputTokens: 2 },
            text: 'Done',
          };
        },
        close: closeMock,
      })),
    });

    const result = await executeCustomAgent(
      createAgent(),
      {
        repoPath: 'C:\\repo',
        diffContent: '+fetch("/api/service")',
        language: 'en',
      },
      { onIssueRejected }
    );

    expect(toolResultText).toMatch(/file path is required/i);
    expect(toolResultText).toMatch(/re-call report_issue/i);
    expect(schemaAcceptsMissingFile).toBe(true);
    expect(result.issues).toHaveLength(0);
    expect(onIssueRejected).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'custom:test-agent' }),
      'Missing file path',
      expect.stringMatching(/file path is required/i)
    );
  });
});

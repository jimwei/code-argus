import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const {
  anthropicMessagesCreateMock,
  queryMock,
  createSdkMcpServerMock,
  toolMock,
  loadArgusRuntimeConfigMock,
} = vi.hoisted(() => ({
  anthropicMessagesCreateMock: vi.fn(),
  queryMock: vi.fn(),
  createSdkMcpServerMock: vi.fn((server: unknown) => server),
  toolMock: vi.fn((name, description, inputSchema, handler) => ({
    name,
    description,
    inputSchema,
    handler,
  })),
  loadArgusRuntimeConfigMock: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: queryMock,
  createSdkMcpServer: createSdkMcpServerMock,
  tool: toolMock,
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = {
      create: anthropicMessagesCreateMock,
    };
  },
}));

vi.mock('openai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('openai')>();
  return {
    ...actual,
    default: class MockOpenAI {
      static APIUserAbortError = actual.default.APIUserAbortError;

      constructor(_options: unknown) {}
    },
  };
});

vi.mock('../../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/env.js')>();
  return {
    ...actual,
    loadArgusRuntimeConfig: loadArgusRuntimeConfigMock,
  };
});

import {
  ClaudeAgentRuntime,
  OpenAIResponsesSdkRuntime,
  createRuntimeFromEnv,
} from '../../src/runtime/index.js';
import type { ArgusRuntimeConfig } from '../../src/config/env.js';

beforeEach(() => {
  anthropicMessagesCreateMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function finishRetries<T>(pending: Promise<T>): Promise<T> {
  const observed = pending.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  await vi.runAllTimersAsync();
  const outcome = await observed;
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

function createAsyncStream(messages: unknown[], onReturn?: () => void) {
  const returnMock = vi.fn(async () => {
    onReturn?.();
    return { done: true, value: undefined };
  });

  return {
    async *[Symbol.asyncIterator]() {
      for (const message of messages) {
        yield message;
      }
    },
    return: returnMock,
  };
}

type MockOpenAIResponse = {
  id: string;
  status?: string | null;
  output?: Array<Record<string, any>>;
  output_text?: string;
  incomplete_details?: { reason?: string } | null;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    input_tokens_details?: { cached_tokens: number };
  };
  error?: {
    message?: string;
  } | null;
};

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS =
  'Follow the user instructions and tool definitions exactly.';

/** 把 string / message-list 两种 input 形态都归一成纯文本，便于断言前缀与末尾提示。 */
function requestInputText(input: unknown): string {
  if (typeof input === 'string') {
    return input;
  }

  if (Array.isArray(input)) {
    return input
      .map((item: any) => {
        if (typeof item?.content === 'string') {
          return item.content;
        }
        if (Array.isArray(item?.content)) {
          return item.content.map((part: any) => part?.text ?? '').join('');
        }
        return '';
      })
      .filter((text) => text.length > 0)
      .join('\n');
  }

  return '';
}

function createOpenAIResponseStream(
  response: MockOpenAIResponse,
  options: { textChunks?: string[] } = {}
) {
  let sequenceNumber = 1;
  const events: Array<Record<string, any>> = [
    {
      type: 'response.created',
      sequence_number: sequenceNumber++,
      response: {
        id: response.id,
        status: 'in_progress',
        output: [],
      },
    },
  ];

  const output = Array.isArray(response.output) ? response.output : [];
  for (const [outputIndex, item] of output.entries()) {
    if (item.type === 'message') {
      events.push({
        type: 'response.output_item.added',
        sequence_number: sequenceNumber++,
        output_index: outputIndex,
        item: {
          ...cloneValue(item),
          content: [],
        },
      });

      const content = Array.isArray(item.content) ? item.content : [];
      for (const [contentIndex, part] of content.entries()) {
        if (part.type !== 'output_text') {
          continue;
        }

        events.push({
          type: 'response.content_part.added',
          sequence_number: sequenceNumber++,
          output_index: outputIndex,
          content_index: contentIndex,
          part: {
            ...cloneValue(part),
            text: '',
          },
        });

        const textChunks = options.textChunks ?? [part.text];
        for (const chunk of textChunks) {
          events.push({
            type: 'response.output_text.delta',
            sequence_number: sequenceNumber++,
            output_index: outputIndex,
            content_index: contentIndex,
            delta: chunk,
          });
        }
      }

      continue;
    }

    if (item.type === 'function_call') {
      events.push({
        type: 'response.output_item.added',
        sequence_number: sequenceNumber++,
        output_index: outputIndex,
        item: {
          ...cloneValue(item),
          arguments: '',
        },
      });

      events.push({
        type: 'response.function_call_arguments.delta',
        sequence_number: sequenceNumber++,
        output_index: outputIndex,
        item_id: item.id,
        delta: item.arguments,
      });
    }
  }

  events.push({
    type:
      response.status === 'failed'
        ? 'response.failed'
        : response.status === 'incomplete'
          ? 'response.incomplete'
          : 'response.completed',
    sequence_number: sequenceNumber++,
    response: cloneValue({
      id: response.id,
      status: response.status ?? 'completed',
      output_text: response.output_text,
      output: response.output ?? [],
      incomplete_details: response.incomplete_details,
      usage: response.usage,
      error: response.error,
    }),
  });

  return {
    ...createAsyncStream(events),
    controller: new AbortController(),
  };
}

describe('runtime execution', () => {
  it('normalizes Claude Agent SDK messages and wraps runtime tools', async () => {
    const stream = createAsyncStream([
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'First assistant message' },
            { type: 'tool_use', id: 'tool-1', name: 'report_issue', input: {} },
          ],
        },
      },
      { type: 'stream_event', subtype: 'turn_progress' },
      {
        type: 'result',
        subtype: 'success',
        usage: {
          input_tokens: 7,
          output_tokens: 5,
        },
        result: 'Final output',
      },
    ]);
    queryMock.mockReturnValue(stream);

    const config: ArgusRuntimeConfig = {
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
    };

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new ClaudeAgentRuntime(config);
    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 12,
      settingSources: ['project'],
      toolNamespace: 'custom-agent-tools',
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    for await (const event of execution) {
      events.push(event);
    }

    expect(queryMock).toHaveBeenCalledWith({
      prompt: 'Review this diff',
      options: expect.objectContaining({
        cwd: 'C:\\repo',
        maxTurns: 12,
        model: 'claude-main',
        settingSources: ['project'],
        mcpServers: {
          'custom-agent-tools': expect.any(Object),
        },
      }),
    });

    expect(createSdkMcpServerMock).toHaveBeenCalledWith({
      name: 'custom-agent-tools',
      version: '1.0.0',
      tools: expect.any(Array),
    });

    expect(toolMock).toHaveBeenCalledWith(
      'report_issue',
      'Capture an issue',
      expect.objectContaining({
        file: expect.any(Object),
        line_start: expect.any(Object),
      }),
      expect.any(Function)
    );

    const wrappedToolHandler = toolMock.mock.calls[0]?.[3];
    const toolResult = await wrappedToolHandler?.({
      file: 'src/example.ts',
      line_start: 4,
    });

    expect(executeTool).toHaveBeenCalledWith({
      file: 'src/example.ts',
      line_start: 4,
    });
    expect(toolResult).toEqual({
      content: [{ type: 'text', text: 'Issue recorded' }],
    });

    expect(events).toEqual([
      {
        type: 'assistant.text',
        text: 'First assistant message',
      },
      {
        type: 'activity',
        event: 'turn_progress',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Final output',
        usage: {
          inputTokens: 7,
          outputTokens: 5,
        },
      },
    ]);

    await execution.close();
    expect(stream.return).toHaveBeenCalledTimes(1);
  });

  it('creates a runtime from the active env configuration', () => {
    loadArgusRuntimeConfigMock.mockReturnValue({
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
    } satisfies ArgusRuntimeConfig);

    const runtime = createRuntimeFromEnv();

    expect(loadArgusRuntimeConfigMock).toHaveBeenCalledTimes(1);
    expect(runtime.kind).toBe('claude-agent');
    expect(runtime.config.models.main).toBe('claude-main');
  });

  it('generates plain text through the Claude runtime abstraction', async () => {
    anthropicMessagesCreateMock.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [
        {
          type: 'text',
          text: '{"agents":["logic-reviewer"]}',
        },
      ],
      usage: {
        input_tokens: 6,
        output_tokens: 4,
      },
    });

    const runtime = new ClaudeAgentRuntime(
      {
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
      {
        messages: {
          create: anthropicMessagesCreateMock,
        },
      } as any
    );

    const result = await runtime.generateText({
      model: 'claude-light',
      maxOutputTokens: 256,
      prompt: 'Choose agents',
    });

    expect(anthropicMessagesCreateMock).toHaveBeenCalledWith({
      model: 'claude-light',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'Choose agents' }],
    });
    expect(result).toEqual({
      text: '{"agents":["logic-reviewer"]}',
      completion: 'complete',
      usage: {
        inputTokens: 6,
        outputTokens: 4,
      },
    });
  });

  it('executes OpenAI Responses tool calls and normalizes the final result', async () => {
    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
            total_tokens: 11,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
            total_tokens: 18,
            input_tokens_details: { cached_tokens: 5 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        })
      );

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    for await (const event of execution) {
      events.push(event);
    }

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Review this diff' }],
          },
        ],
        stream: true,
        parallel_tool_calls: false,
        tools: [
          expect.objectContaining({
            type: 'function',
            name: 'report_issue',
            strict: true,
            description: 'Capture an issue',
            parameters: expect.objectContaining({
              type: 'object',
              properties: expect.objectContaining({
                file: expect.any(Object),
                line_start: expect.any(Object),
                line_end: expect.any(Object),
                title: expect.any(Object),
              }),
            }),
          }),
        ],
      }),
      expect.any(Object)
    );
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        previous_response_id: 'resp_1',
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );

    expect(executeTool).toHaveBeenCalledWith({
      file: 'src/api/service.ts',
      line_start: 18,
      line_end: 21,
      title: 'Missing error handling',
    });

    expect(events).toEqual([
      {
        type: 'activity',
        event: 'function_call:report_issue',
      },
      {
        type: 'assistant.text',
        text: 'Done',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: {
          inputTokens: 19,
          cachedInputTokens: 5,
          outputTokens: 10,
        },
      },
    ]);
  });

  it('falls back to stateless tool-loop replay when previous_response_id tool follow-ups fail upstream', async () => {
    vi.useFakeTimers();
    const upstreamError = Object.assign(new Error('502 Upstream request failed'), {
      status: 502,
      error: {
        message: 'Upstream request failed',
        type: 'upstream_error',
      },
    });

    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
          },
        })
      )
      .mockRejectedValueOnce(upstreamError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
          },
        })
      );

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(createMock).toHaveBeenCalledTimes(3);
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        previous_response_id: 'resp_1',
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Review this diff' }],
          },
          expect.objectContaining({
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'report_issue',
          }),
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock.mock.calls[2]?.[0]?.previous_response_id).toBeUndefined();

    expect(events).toEqual([
      {
        type: 'activity',
        event: 'function_call:report_issue',
      },
      {
        type: 'assistant.text',
        text: 'Done',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: {
          inputTokens: 19,
          outputTokens: 10,
        },
      },
    ]);
  });

  it('falls back to stateless replay when the gateway cannot resolve a tool output against previous_response_id', async () => {
    vi.useFakeTimers();
    const orphanedToolOutputError = Object.assign(
      new Error('400 No tool call found for tool output with call_id call_1.'),
      {
        status: 400,
        error: {
          message: 'No tool call found for tool output with call_id call_1.',
          type: 'invalid_request_error',
        },
      }
    );

    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
          },
        })
      )
      .mockRejectedValueOnce(orphanedToolOutputError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
          },
        })
      );

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(createMock).toHaveBeenCalledTimes(3);
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        stream: true,
        previous_response_id: 'resp_1',
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        stream: true,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Review this diff' }],
          },
          expect.objectContaining({
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'report_issue',
          }),
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock.mock.calls[2]?.[0]?.previous_response_id).toBeUndefined();

    expect(events).toEqual([
      {
        type: 'activity',
        event: 'function_call:report_issue',
      },
      {
        type: 'assistant.text',
        text: 'Done',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: {
          inputTokens: 19,
          outputTokens: 10,
        },
      },
    ]);
  });

  it('falls back to stateless replay when a managed continuation loses its response id', async () => {
    vi.useFakeTimers();
    // Gateways that only report the response id on `response.created` leave
    // `previousResponseId` empty, so the tool-output follow-up is sent without
    // `previous_response_id` while still carrying tool outputs only.
    const orphanedToolOutputError = Object.assign(
      new Error('400 No tool call found for tool output with call_id call_1.'),
      {
        status: 400,
        error: {
          message: 'No tool call found for tool output with call_id call_1.',
          type: 'invalid_request_error',
        },
      }
    );

    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: '',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
          },
        })
      )
      .mockRejectedValueOnce(orphanedToolOutputError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: vi.fn().mockResolvedValue({
            content: [{ type: 'text' as const, text: 'Issue recorded' }],
          }),
        },
      ],
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(createMock).toHaveBeenCalledTimes(3);
    expect(createMock.mock.calls[1]?.[0]?.previous_response_id).toBeUndefined();
    expect(createMock.mock.calls[2]?.[0]?.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Review this diff' }],
      },
      expect.objectContaining({
        id: 'fc_1',
        type: 'function_call',
        call_id: 'call_1',
        name: 'report_issue',
      }),
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: 'Issue recorded',
      },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'result', status: 'success', text: 'Done' });
  });

  it('falls back to stateless replay when the orphan tool-output error arrives as a stream error event', async () => {
    vi.useFakeTimers();
    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
          },
        })
      )
      .mockResolvedValueOnce(
        createAsyncStream([
          {
            type: 'error',
            message: 'No tool call found for tool output with call_id call_1.',
          },
        ])
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: vi.fn().mockResolvedValue({
            content: [{ type: 'text' as const, text: 'Issue recorded' }],
          }),
        },
      ],
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(createMock).toHaveBeenCalledTimes(3);
    expect(createMock.mock.calls[2]?.[0]?.previous_response_id).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: 'result', status: 'success', text: 'Done' });
  });

  it('falls back to stateless tool-loop replay when HTTP responses reject previous_response_id continuation', async () => {
    vi.useFakeTimers();
    const unsupportedContinuationError = Object.assign(
      new Error('400 previous_response_id is only supported on Responses WebSocket v2'),
      {
        status: 400,
        error: {
          message: 'previous_response_id is only supported on Responses WebSocket v2',
          type: 'invalid_request_error',
        },
      }
    );

    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
          },
        })
      )
      .mockRejectedValueOnce(unsupportedContinuationError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
          },
        })
      );

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.5',
          light: 'gpt-5-mini',
          validator: 'gpt-5.5',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(createMock).toHaveBeenCalledTimes(3);
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: 'gpt-5.5',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        previous_response_id: 'resp_1',
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        model: 'gpt-5.5',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Review this diff' }],
          },
          expect.objectContaining({
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'report_issue',
          }),
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock.mock.calls[2]?.[0]?.previous_response_id).toBeUndefined();

    expect(events).toEqual([
      {
        type: 'activity',
        event: 'function_call:report_issue',
      },
      {
        type: 'assistant.text',
        text: 'Done',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: {
          inputTokens: 19,
          outputTokens: 10,
        },
      },
    ]);
  });

  it('falls back to item_reference continuation when stateless tool replay is rejected by the gateway', async () => {
    vi.useFakeTimers();
    const unsupportedContinuationError = Object.assign(
      new Error('400 previous_response_id is only supported on Responses WebSocket v2'),
      {
        status: 400,
        error: {
          message: 'previous_response_id is only supported on Responses WebSocket v2',
          type: 'invalid_request_error',
        },
      }
    );

    const itemReferenceRequiredError = Object.assign(
      new Error(
        '400 function_call_output requires item_reference ids matching each call_id on HTTP requests; continuation via previous_response_id is only supported on Responses WebSocket v2'
      ),
      {
        status: 400,
        error: {
          message:
            'function_call_output requires item_reference ids matching each call_id on HTTP requests; continuation via previous_response_id is only supported on Responses WebSocket v2',
          type: 'invalid_request_error',
        },
      }
    );

    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
          },
        })
      )
      .mockRejectedValueOnce(unsupportedContinuationError)
      .mockRejectedValueOnce(itemReferenceRequiredError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 12,
            output_tokens: 7,
          },
        })
      );

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.5',
          light: 'gpt-5-mini',
          validator: 'gpt-5.5',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(createMock).toHaveBeenCalledTimes(4);
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: 'gpt-5.5',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        previous_response_id: 'resp_1',
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        model: 'gpt-5.5',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Review this diff' }],
          },
          expect.objectContaining({
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'report_issue',
          }),
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ],
      }),
      expect.any(Object)
    );
    expect(createMock).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        model: 'gpt-5.5',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        input: expect.arrayContaining([
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Review this diff' }],
          },
          expect.objectContaining({
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'report_issue',
          }),
          {
            type: 'item_reference',
            id: 'call_1',
          },
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'Issue recorded',
          },
        ]),
      }),
      expect.any(Object)
    );
    expect(createMock.mock.calls[3]?.[0]?.previous_response_id).toBeUndefined();

    expect(events).toEqual([
      {
        type: 'activity',
        event: 'function_call:report_issue',
      },
      {
        type: 'assistant.text',
        text: 'Done',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: {
          inputTokens: 20,
          outputTokens: 10,
        },
      },
    ]);
  });

  it('falls back to stateless replay when store=false previous_response_id cannot find reasoning items', async () => {
    vi.useFakeTimers();
    const nonPersistedReasoningError = Object.assign(
      new Error(
        "404 Item with id 'rs_1' not found. Items are not persisted when `store` is set to false. Try again with `store` set to true, or remove this item from your input."
      ),
      {
        status: 404,
        error: {
          message:
            "Item with id 'rs_1' not found. Items are not persisted when `store` is set to false. Try again with `store` set to true, or remove this item from your input.",
          type: 'not_found_error',
        },
      }
    );

    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: '',
          output: [
            {
              id: 'rs_1',
              type: 'reasoning',
              summary: [],
            },
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'report_issue',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
              }),
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
          },
        })
      )
      .mockRejectedValueOnce(nonPersistedReasoningError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
          },
        })
      );

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.5',
          light: 'gpt-5-mini',
          validator: 'gpt-5.5',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(createMock).toHaveBeenCalledTimes(3);
    const statelessInput = createMock.mock.calls[2]?.[0]?.input;
    expect(statelessInput).toEqual(
      expect.arrayContaining([
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Review this diff' }],
        },
        expect.objectContaining({
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_1',
          name: 'report_issue',
        }),
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: 'Issue recorded',
        },
      ])
    );
    expect(
      Array.isArray(statelessInput) &&
        statelessInput.some((item) => item.type === 'reasoning' && item.id === 'rs_1')
    ).toBe(false);

    expect(events).toEqual([
      {
        type: 'activity',
        event: 'function_call:report_issue',
      },
      {
        type: 'assistant.text',
        text: 'Done',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: {
          inputTokens: 19,
          outputTokens: 10,
        },
      },
    ]);
  });

  it.each(['completed', 'incomplete', 'failed', 'empty', 'maxTurns', 'throw'])(
    'counts all tool-loop requests ending with %s',
    async (ending) => {
      vi.useFakeTimers();
      const call = {
        id: 'fc_1',
        type: 'function_call',
        call_id: 'call_1',
        name: 'read',
        arguments: '{}',
        status: 'completed',
      };
      const create = vi
        .fn()
        .mockResolvedValueOnce(
          createOpenAIResponseStream({
            id: 'resp_1',
            status: 'completed',
            output: [call],
            usage: {
              input_tokens: 100,
              output_tokens: 10,
              input_tokens_details: { cached_tokens: 20 },
            },
          })
        )
        .mockImplementationOnce(() => {
          if (ending === 'throw') throw new Error('connection lost');
          return createOpenAIResponseStream({
            id: 'resp_2',
            status: ['empty', 'maxTurns'].includes(ending) ? 'completed' : ending,
            output: ending === 'maxTurns' ? [call] : [],
            output_text: ending === 'maxTurns' || ending === 'empty' ? '' : 'done',
            usage: {
              input_tokens: 300,
              output_tokens: 20,
              input_tokens_details: { cached_tokens: 100 },
            },
          });
        });
      const runtime = new OpenAIResponsesSdkRuntime(
        {
          runtime: 'openai-responses',
          models: { main: 'gpt-5', light: 'gpt-5', validator: 'gpt-5' },
          openai: { apiKey: 'test-key', source: 'argus' },
        },
        { responses: { create } } as any
      );
      const events = [];
      await finishRetries(
        (async () => {
          for await (const event of runtime.execute({
            prompt: 'review',
            cwd: '.',
            maxTurns: 2,
            tools: [
              {
                name: 'read',
                description: 'read',
                inputSchema: {},
                execute: async () => ({ content: [{ type: 'text', text: 'fixture' }] }),
              },
            ],
          }))
            events.push(event);
        })()
      );
      expect(events.at(-1)?.usage).toEqual(
        ending === 'throw'
          ? { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10 }
          : { inputTokens: 400, cachedInputTokens: 120, outputTokens: 30 }
      );
    }
  );

  it.each([
    [false, 'native'],
    [true, 'native'],
    [false, 'sdk'],
    [true, 'sdk'],
    [true, 'silentStream'],
  ] as const)(
    'propagates cancellation after an earlier tool turn: %s (%s)',
    async (afterTool, shape) => {
      const { APIUserAbortError } = await vi.importActual<typeof import('openai')>('openai');
      const abortController = new AbortController();
      const abortError =
        shape === 'sdk'
          ? new APIUserAbortError()
          : Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
      const create = vi.fn();
      if (afterTool) {
        create.mockResolvedValueOnce(
          createOpenAIResponseStream({
            id: 'resp_1',
            status: 'completed',
            output: [
              {
                id: 'fc_1',
                type: 'function_call',
                call_id: 'call_1',
                name: 'read',
                arguments: '{}',
                status: 'completed',
              },
            ],
            usage: { input_tokens: 100, output_tokens: 10 },
          })
        );
      }
      create.mockImplementationOnce(() => {
        if (shape !== 'native') abortController.abort();
        if (shape === 'silentStream') return createAsyncStream([]);
        throw abortError;
      });
      const runtime = new OpenAIResponsesSdkRuntime(
        {
          runtime: 'openai-responses',
          models: { main: 'gpt-5', light: 'gpt-5', validator: 'gpt-5' },
          openai: { apiKey: 'test-key', source: 'argus' },
        },
        { responses: { create } } as any
      );
      const events = [];
      const collect = async () => {
        for await (const event of runtime.execute({
          prompt: 'review',
          cwd: '.',
          maxTurns: 2,
          abortController,
          tools: [
            {
              name: 'read',
              description: 'read',
              inputSchema: {},
              execute: async () => ({ content: [{ type: 'text', text: 'fixture' }] }),
            },
          ],
        }))
          events.push(event);
      };
      await expect(collect()).rejects.toMatchObject({ name: 'AbortError' });
      expect(events.some((event) => event.type === 'result')).toBe(false);
    }
  );

  it('keeps usage disjoint across streamed prompts with tool loops', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'read',
              arguments: '{}',
              status: 'completed',
            },
          ],
          usage: { input_tokens: 100, output_tokens: 10 },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'done',
          usage: { input_tokens: 300, output_tokens: 20 },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_3',
          status: 'completed',
          output_text: 'challenge done',
          usage: { input_tokens: 200, output_tokens: 15 },
        })
      );
    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: { main: 'gpt-5', light: 'gpt-5', validator: 'gpt-5' },
        openai: { apiKey: 'test-key', source: 'argus' },
      },
      { responses: { create } } as any
    );
    async function* prompts() {
      yield 'review';
      yield 'challenge';
    }
    const events = [];
    for await (const event of runtime.execute({
      prompt: prompts(),
      cwd: '.',
      maxTurns: 3,
      tools: [
        {
          name: 'read',
          description: 'read',
          inputSchema: {},
          execute: async () => ({ content: [{ type: 'text', text: 'fixture' }] }),
        },
      ],
    }))
      events.push(event);
    expect(events.filter((event) => event.type === 'result').map((event) => event.usage)).toEqual([
      { inputTokens: 400, outputTokens: 30 },
      { inputTokens: 200, outputTokens: 15 },
    ]);
  });

  it('supports async prompt streams for multi-turn OpenAI Responses sessions', async () => {
    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_1',
          status: 'completed',
          output_text: 'Round 1 complete',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Round 1 complete',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 5,
            output_tokens: 2,
            total_tokens: 7,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_2',
          status: 'completed',
          output_text: 'Round 2 complete',
          output: [
            {
              id: 'msg_2',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Round 2 complete',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 6,
            output_tokens: 3,
            total_tokens: 9,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        })
      );

    async function* promptStream() {
      yield {
        type: 'user',
        message: {
          role: 'user',
          content: 'First validation turn',
        },
        parent_tool_use_id: null,
        session_id: '',
      };
      yield {
        type: 'user',
        message: {
          role: 'user',
          content: 'Second validation turn',
        },
        parent_tool_use_id: null,
        session_id: 'existing-session',
      };
    }

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: promptStream(),
      cwd: 'C:\\repo',
      maxTurns: 6,
    });

    const events = [];
    for await (const event of execution) {
      events.push(event);
    }

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'First validation turn' }],
          },
        ],
        stream: true,
      }),
      expect.any(Object)
    );
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        stream: true,
        previous_response_id: 'resp_1',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Second validation turn' }],
          },
        ],
      }),
      expect.any(Object)
    );

    expect(events).toEqual([
      {
        type: 'assistant.text',
        text: 'Round 1 complete',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Round 1 complete',
        usage: {
          inputTokens: 5,
          outputTokens: 2,
        },
      },
      {
        type: 'assistant.text',
        text: 'Round 2 complete',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Round 2 complete',
        usage: {
          inputTokens: 6,
          outputTokens: 3,
        },
      },
    ]);
  });

  it('normalizes OpenAI tool schemas for strict mode and converts null tool args to undefined', async () => {
    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_schema_1',
          status: 'completed',
          output: [
            {
              type: 'function_call',
              name: 'report_issue',
              call_id: 'call_schema_1',
              arguments: JSON.stringify({
                file: 'src/api/service.ts',
                line_start: 18,
                line_end: 21,
                title: 'Missing error handling',
                suggestion: null,
                updated_issue: {
                  title: 'Updated title',
                  suggestion: null,
                },
              }),
            },
          ],
          usage: {
            input_tokens: 9,
            output_tokens: 3,
          },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_schema_2',
          status: 'completed',
          output_text: 'Done',
          output: [
            {
              id: 'msg_schema_2',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Done',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 11,
            output_tokens: 4,
          },
        })
      );

    const executeTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Issue recorded' }],
    });

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      tools: [
        {
          name: 'report_issue',
          description: 'Capture an issue',
          inputSchema: {
            file: z.string(),
            line_start: z.number(),
            line_end: z.number(),
            title: z.string(),
            suggestion: z.string().optional(),
            updated_issue: z
              .object({
                title: z.string(),
                suggestion: z.string().optional(),
              })
              .optional(),
          },
          execute: executeTool,
        },
      ],
    });

    const events = [];
    for await (const event of execution) {
      events.push(event);
    }

    const firstCall = createMock.mock.calls[0]?.[0];
    const toolParameters = firstCall?.tools?.[0]?.parameters as {
      additionalProperties?: boolean;
      required?: string[];
      properties?: Record<string, any>;
    };

    expect(toolParameters.additionalProperties).toBe(false);
    expect(toolParameters.required).toEqual(
      expect.arrayContaining([
        'file',
        'line_start',
        'line_end',
        'title',
        'suggestion',
        'updated_issue',
      ])
    );
    expect(toolParameters.properties?.suggestion?.type).toEqual(['string', 'null']);
    expect(toolParameters.properties?.updated_issue?.type).toEqual(['object', 'null']);
    expect(toolParameters.properties?.updated_issue?.additionalProperties).toBe(false);
    expect(toolParameters.properties?.updated_issue?.required).toEqual(
      expect.arrayContaining(['title', 'suggestion'])
    );
    expect(toolParameters.properties?.updated_issue?.properties?.suggestion?.type).toEqual([
      'string',
      'null',
    ]);

    expect(executeTool).toHaveBeenCalledWith({
      file: 'src/api/service.ts',
      line_start: 18,
      line_end: 21,
      title: 'Missing error handling',
      suggestion: undefined,
      updated_issue: {
        title: 'Updated title',
        suggestion: undefined,
      },
    });

    expect(events).toEqual([
      {
        type: 'activity',
        event: 'function_call:report_issue',
      },
      {
        type: 'assistant.text',
        text: 'Done',
      },
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: {
          inputTokens: 20,
          outputTokens: 7,
        },
      },
    ]);
  });

  it('generates plain text through the OpenAI Responses runtime abstraction', async () => {
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_text_1',
        status: 'completed',
        output_text: 'runtime text output',
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'runtime text output',
                annotations: [],
              },
            ],
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const result = await runtime.generateText({
      model: 'gpt-5-mini',
      prompt: 'Return JSON only',
    });

    expect(createMock).toHaveBeenCalledWith(
      {
        model: 'gpt-5-mini',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Return JSON only' }],
          },
        ],
        stream: true,
      },
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(result).toEqual({
      text: 'runtime text output',
      completion: 'complete',
      usage: {
        inputTokens: 10,
        outputTokens: 4,
      },
    });
  });

  it('forwards the global reasoning effort to OpenAI Responses text generation', async () => {
    vi.useFakeTimers();
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_reasoning_text',
        status: 'completed',
        output_text: 'runtime text output',
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'runtime text output',
                annotations: [],
              },
            ],
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.5',
          light: 'gpt-5.5',
          validator: 'gpt-5.5',
        },
        reasoningEffort: 'high',
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    await finishRetries(runtime.generateText({ prompt: 'Return JSON only' }));

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-5.5',
        reasoning: { effort: 'high' },
      }),
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
  });

  it('forwards the global reasoning effort to OpenAI Responses execution turns', async () => {
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_reasoning_exec',
        status: 'completed',
        output_text: 'Done',
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'Done',
                annotations: [],
              },
            ],
          },
        ],
        usage: {
          input_tokens: 6,
          output_tokens: 2,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.5',
          light: 'gpt-5.5',
          validator: 'gpt-5.5',
        },
        reasoningEffort: 'xhigh',
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 2,
    });

    for await (const event of execution) {
      if (event.type === 'result') {
        break;
      }
    }

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-5.5',
        reasoning: { effort: 'xhigh' },
      }),
      expect.any(Object)
    );
  });

  it('overrides the reasoning effort for a single execution', async () => {
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_reasoning_override',
        status: 'completed',
        output_text: 'Done',
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'Done',
                annotations: [],
              },
            ],
          },
        ],
        usage: {
          input_tokens: 6,
          output_tokens: 2,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.5',
          light: 'gpt-5.5',
          validator: 'gpt-5.5',
        },
        reasoningEffort: 'high',
        validatorReasoningEffort: 'medium',
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Validate this issue',
      cwd: 'C:\\repo',
      maxTurns: 1,
      reasoningEffort: 'medium',
    });

    for await (const event of execution) {
      if (event.type === 'result') {
        break;
      }
    }

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-5.5',
        reasoning: { effort: 'medium' },
      }),
      expect.any(Object)
    );
  });

  it('retries OpenAI text generation with plain string input when the endpoint rejects message-list input', async () => {
    vi.useFakeTimers();
    const incompatibleInputError = Object.assign(new Error('input must be a string'), {
      status: 400,
      error: {
        message: 'input must be a string',
      },
    });

    const createMock = vi
      .fn()
      .mockRejectedValueOnce(incompatibleInputError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_text_fallback_1',
          status: 'completed',
          output_text: 'runtime text output',
          output: [
            {
              id: 'msg_fallback_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'runtime text output',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 12,
            output_tokens: 4,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const result = await finishRetries(
      runtime.generateText({
        model: 'gpt-5-mini',
        prompt: 'Return JSON only',
      })
    );

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(
      1,
      {
        model: 'gpt-5-mini',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Return JSON only' }],
          },
        ],
        stream: true,
      },
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      {
        model: 'gpt-5-mini',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        input: 'Return JSON only',
        stream: true,
      },
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(result).toEqual({
      text: 'runtime text output',
      completion: 'complete',
      usage: {
        inputTokens: 12,
        outputTokens: 4,
      },
    });
  });

  it('retries OpenAI text generation without max_output_tokens when the endpoint rejects that parameter', async () => {
    vi.useFakeTimers();
    const maxOutputTokensError = Object.assign(new Error('400 status code (no body)'), {
      status: 400,
    });

    const createMock = vi
      .fn()
      .mockRejectedValueOnce(maxOutputTokensError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_text_no_max_1',
          status: 'completed',
          output_text: 'runtime text output',
          output: [
            {
              id: 'msg_no_max_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'runtime text output',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 14,
            output_tokens: 4,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const result = await finishRetries(
      runtime.generateText({
        model: 'gpt-5-mini',
        maxOutputTokens: 1024,
        prompt: 'Return JSON only',
      })
    );

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(
      1,
      {
        model: 'gpt-5-mini',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Return JSON only' }],
          },
        ],
        max_output_tokens: 1024,
        stream: true,
      },
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      {
        model: 'gpt-5-mini',
        instructions: DEFAULT_OPENAI_RESPONSES_INSTRUCTIONS,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Return JSON only' }],
          },
        ],
        stream: true,
      },
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(result).toEqual({
      text: 'runtime text output',
      completion: 'complete',
      usage: {
        inputTokens: 14,
        outputTokens: 4,
      },
    });
  });

  it('retries OpenAI text generation with a larger max_output_tokens when reasoning exhausts the budget', async () => {
    vi.useFakeTimers();
    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_budget_exhausted_1',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ id: 'rs_budget_1', type: 'reasoning', summary: [] }],
          usage: {
            input_tokens: 1200,
            output_tokens: 1024,
          },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_budget_retry_1',
          status: 'completed',
          output_text: 'runtime text output',
          output: [
            {
              id: 'msg_budget_retry_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'runtime text output',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 1200,
            output_tokens: 40,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
        reasoningEffort: 'max',
      } as any,
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const result = await finishRetries(
      runtime.generateText({
        model: 'gpt-5-mini',
        maxOutputTokens: 1024,
        prompt: 'Return JSON only',
      })
    );

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        max_output_tokens: 1024,
        reasoning: { effort: 'max' },
      }),
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        max_output_tokens: 2048,
        reasoning: { effort: 'max' },
      }),
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(result).toEqual({
      text: 'runtime text output',
      completion: 'complete',
      usage: {
        inputTokens: 2400,
        outputTokens: 1064,
      },
    });
  });

  it('keeps failing when the escalated OpenAI output budget is exhausted too', async () => {
    vi.useFakeTimers();
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_budget_exhausted_2',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ id: 'rs_budget_2', type: 'reasoning', summary: [] }],
        usage: {
          input_tokens: 1200,
          output_tokens: 1024,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const error = await finishRetries(
      runtime
        .generateText({
          model: 'gpt-5-mini',
          maxOutputTokens: 1024,
          prompt: 'Return JSON only',
        })
        .then(
          () => undefined,
          (thrown: Error) => thrown
        )
    );

    expect(error?.message).toContain('OpenAI Responses stream completed without text output');
    expect(error?.message).toContain('reason=max_output_tokens');
    expect(error?.message).toContain('attempts=2');
    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry an incomplete OpenAI response that was not cut off by max_output_tokens', async () => {
    vi.useFakeTimers();
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_filtered_1',
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [{ id: 'rs_filtered_1', type: 'reasoning', summary: [] }],
        usage: {
          input_tokens: 10,
          output_tokens: 3,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    await finishRetries(
      expect(
        runtime.generateText({
          model: 'gpt-5-mini',
          maxOutputTokens: 1024,
          prompt: 'Return JSON only',
        })
      ).rejects.toThrow('OpenAI Responses stream completed without text output')
    );
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('does not reintroduce max_output_tokens after the endpoint rejected it', async () => {
    vi.useFakeTimers();
    const maxOutputTokensError = Object.assign(new Error('400 status code (no body)'), {
      status: 400,
    });

    const createMock = vi
      .fn()
      .mockRejectedValueOnce(maxOutputTokensError)
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_fallback_incomplete_1',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ id: 'rs_fallback_1', type: 'reasoning', summary: [] }],
          usage: {
            input_tokens: 100,
            output_tokens: 20,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    await finishRetries(
      expect(
        runtime.generateText({
          model: 'gpt-5-mini',
          maxOutputTokens: 1024,
          prompt: 'Return JSON only',
        })
      ).rejects.toThrow('OpenAI Responses stream completed without text output')
    );

    expect(createMock).toHaveBeenCalledTimes(2);
    const secondRequest = createMock.mock.calls[1][0] as Record<string, unknown>;
    expect(secondRequest).not.toHaveProperty('max_output_tokens');
  });

  it('retries an incomplete OpenAI response that carries no incomplete_details reason', async () => {
    vi.useFakeTimers();
    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_incomplete_without_reason_1',
          status: 'incomplete',
          output: [{ id: 'rs_without_reason_1', type: 'reasoning', summary: [] }],
          usage: {
            input_tokens: 900,
            output_tokens: 1024,
          },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_incomplete_without_reason_2',
          status: 'completed',
          output_text: 'runtime text output',
          output: [
            {
              id: 'msg_without_reason_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'runtime text output',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 900,
            output_tokens: 30,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const result = await finishRetries(
      runtime.generateText({
        model: 'gpt-5-mini',
        maxOutputTokens: 1024,
        prompt: 'Return JSON only',
      })
    );

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ max_output_tokens: 2048 }),
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(result.text).toBe('runtime text output');
  });

  it('escalates the realtime deduplication budget when the floor budget is exhausted', async () => {
    vi.useFakeTimers();
    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_dedup_budget_1',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ id: 'rs_dedup_1', type: 'reasoning', summary: [] }],
          usage: {
            input_tokens: 600,
            output_tokens: 2048,
          },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_dedup_budget_2',
          status: 'completed',
          output_text: '{"is_duplicate":false}',
          output: [
            {
              id: 'msg_dedup_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: '{"is_duplicate":false}',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 600,
            output_tokens: 25,
          },
        })
      );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const result = await finishRetries(
      runtime.generateText({
        model: 'gpt-5-mini',
        maxOutputTokens: 2048,
        prompt: 'Return JSON only',
      })
    );

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ max_output_tokens: 4096 }),
      expect.objectContaining({ maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    expect(result.text).toBe('{"is_duplicate":false}');
    expect(result.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 2073,
    });
  });

  it('does not escalate a max_output_tokens budget that already reached the escalation ceiling', async () => {
    vi.useFakeTimers();
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_budget_at_ceiling_1',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ id: 'rs_at_ceiling_1', type: 'reasoning', summary: [] }],
        usage: {
          input_tokens: 10,
          output_tokens: 8192,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const error = await finishRetries(
      runtime
        .generateText({
          model: 'gpt-5-mini',
          maxOutputTokens: 8192,
          prompt: 'Return JSON only',
        })
        .then(
          () => undefined,
          (thrown: Error) => thrown
        )
    );

    expect(error?.message).toContain('OpenAI Responses stream completed without text output');
    expect(error?.message).toContain('attempts=1');
    expect(error?.message).toContain('tokensUsed=8202');
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the exhausted attempt context when the escalated budget is rejected', async () => {
    vi.useFakeTimers();
    const maxOutputTokensError = Object.assign(new Error('400 status code (no body)'), {
      status: 400,
    });

    const createMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'resp_escalate_rejected_1',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ id: 'rs_rejected_1', type: 'reasoning', summary: [] }],
          usage: {
            input_tokens: 400,
            output_tokens: 2048,
          },
        })
      )
      .mockRejectedValue(maxOutputTokensError);

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const error = await finishRetries(
      runtime
        .generateText({
          model: 'gpt-5-mini',
          maxOutputTokens: 2048,
          prompt: 'Return JSON only',
        })
        .then(
          () => undefined,
          (thrown: Error) => thrown
        )
    );

    expect(error?.message).toContain('reason=max_output_tokens');
    expect(error?.message).toContain('attempts=3');
    expect(error?.message).toContain('tokensUsed=2448');
    expect((error as (Error & { cause?: unknown }) | undefined)?.cause).toBe(maxOutputTokensError);
    expect(createMock).toHaveBeenCalledTimes(3);
  });

  it('reports completed OpenAI stream turns with no text or tool calls as an error', async () => {
    vi.useFakeTimers();
    const createMock = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'resp_empty_1',
        status: 'completed',
        output_text: '',
        output: [],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
        },
      })
    );

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
    });

    const events = [];
    await finishRetries(
      (async () => {
        for await (const event of execution) {
          events.push(event);
        }
      })()
    );

    expect(events).toEqual([
      {
        type: 'result',
        status: 'error_empty_output',
        usage: {
          inputTokens: 10,
          outputTokens: 4,
        },
        error: 'OpenAI Responses stream completed without text or tool calls',
      },
    ]);
  });

  it('does not abort an externally managed AbortController when execution is closed', async () => {
    const createMock = vi.fn();

    const runtime = new OpenAIResponsesSdkRuntime(
      {
        runtime: 'openai-responses',
        models: {
          main: 'gpt-5.3-codex',
          light: 'gpt-5-mini',
          validator: 'gpt-5.3-codex',
        },
        openai: {
          apiKey: 'openai-key',
          source: 'argus',
        },
      },
      {
        responses: {
          create: createMock,
        },
      } as any
    );

    const externalAbortController = new AbortController();
    const execution = runtime.execute({
      prompt: 'Review this diff',
      cwd: 'C:\\repo',
      maxTurns: 6,
      abortController: externalAbortController,
    });

    await execution.close();

    expect(externalAbortController.signal.aborted).toBe(false);
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe('review completion budget', () => {
  const config: ArgusRuntimeConfig = {
    runtime: 'openai-responses',
    models: { main: 'test', light: 'test', validator: 'test' },
    openai: { apiKey: 'test', source: 'argus' },
  };
  const finalResponse = () =>
    createOpenAIResponseStream({
      id: 'done',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Reviewed the changes; no issues found.' }],
        },
      ],
    });
  it('does not turn a successful final allowed request into max-turn failure', async () => {
    const create = vi.fn().mockImplementation(finalResponse);
    const runtime = new OpenAIResponsesSdkRuntime(config, { responses: { create } } as any);
    const events = [];
    for await (const event of runtime.execute({ prompt: 'Review', cwd: '.', maxTurns: 1 }))
      events.push(event);
    expect(events.filter((e) => e.type === 'result').map((e) => e.status)).toEqual(['success']);
  });
  it('reserves closing requests for reporting and refuses late exploration even if the provider requests it', async () => {
    const read = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'evidence' }] }));
    const create = vi
      .fn()
      .mockImplementationOnce(() =>
        createOpenAIResponseStream({
          id: 'r1',
          status: 'completed',
          output: [{ type: 'function_call', name: 'Read', call_id: 'c1', arguments: '{}' }],
        })
      )
      .mockImplementationOnce(() =>
        createOpenAIResponseStream({
          id: 'r2',
          status: 'completed',
          output: [{ type: 'function_call', name: 'Read', call_id: 'c2', arguments: '{}' }],
        })
      )
      .mockImplementationOnce(finalResponse);
    const runtime = new OpenAIResponsesSdkRuntime(config, { responses: { create } } as any);
    const events = [];
    for await (const event of runtime.execute({
      prompt: 'Review',
      cwd: '.',
      maxTurns: 3,
      completionBudget: { reserveTurns: 2, toolNames: ['report_issue', 'report_incomplete'] },
      tools: [
        { name: 'Read', description: 'read', inputSchema: {}, execute: read },
        { name: 'report_issue', description: 'report', inputSchema: {}, execute: read },
      ],
    } as any))
      events.push(event);
    expect(read).toHaveBeenCalledTimes(1);
    // 预算提示走 input 末尾，instructions 全程不变（否则上游前缀缓存会整体失效）
    expect(create.mock.calls[0]![0].instructions).toBe(create.mock.calls[1]![0].instructions);
    expect(create.mock.calls[0]![0].instructions).not.toContain('requests remaining');
    expect(create.mock.calls[1]![0].instructions).toContain('report_incomplete');
    // 工具定义不在中途裁剪
    expect(create.mock.calls[0]![0].tools.map((t: any) => t.name)).toEqual([
      'Read',
      'report_issue',
    ]);
    expect(create.mock.calls[1]![0].tools.map((t: any) => t.name)).toEqual([
      'Read',
      'report_issue',
    ]);
    expect(JSON.stringify(create.mock.calls[2]![0].input)).toContain('closing phase');
    expect(events.filter((e) => e.type === 'result').map((e) => e.status)).toEqual(['success']);
  });

  it('keeps the prompt prefix byte-identical across turns so the provider cache can hit', async () => {
    const read = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'evidence' }] }));
    const create = vi
      .fn()
      .mockImplementationOnce(() =>
        createOpenAIResponseStream({
          id: 'r1',
          status: 'completed',
          output: [{ type: 'function_call', name: 'Read', call_id: 'c1', arguments: '{}' }],
        })
      )
      .mockImplementationOnce(() =>
        createOpenAIResponseStream({
          id: 'r2',
          status: 'completed',
          output: [{ type: 'function_call', name: 'report_issue', call_id: 'c2', arguments: '{}' }],
        })
      )
      .mockImplementationOnce(finalResponse);
    const runtime = new OpenAIResponsesSdkRuntime(config, { responses: { create } } as any);
    for await (const _event of runtime.execute({
      prompt: 'Review',
      cwd: '.',
      maxTurns: 4,
      completionBudget: { reserveTurns: 2, toolNames: ['report_issue', 'report_incomplete'] },
      tools: [
        { name: 'Read', description: 'read', inputSchema: {}, execute: read },
        { name: 'report_issue', description: 'report', inputSchema: {}, execute: read },
      ],
    } as any)) {
      // drain
    }

    const requests = create.mock.calls.map((call: any[]) => call[0]);
    expect(requests).toHaveLength(3);

    // 1) instructions 每一轮完全一致，且不再携带逐轮递减的计数
    expect(new Set(requests.map((request) => request.instructions)).size).toBe(1);
    for (const request of requests) {
      expect(request.instructions).not.toContain('requests remaining');
    }

    // 2) tools 定义每一轮完全一致（收尾轮也不能裁剪，否则前缀缓存同样失效）
    const toolSignature = requests.map((request) =>
      JSON.stringify(request.tools.map((tool: any) => tool.name))
    );
    expect(new Set(toolSignature).size).toBe(1);

    // 3) 逐轮变化的内容只出现在 input 末尾，且原始 prompt 仍是前缀
    const firstInput = requestInputText(requests[0].input);
    expect(firstInput.startsWith('Review')).toBe(true);
    expect(firstInput.trimEnd().endsWith('Stay within your specialist scope.')).toBe(true);
    expect(firstInput).toContain('4 requests remaining');

    const secondInput = requests[1].input as Array<Record<string, any>>;
    expect(Array.isArray(secondInput)).toBe(true);
    const secondLast = secondInput[secondInput.length - 1];
    expect(secondLast.type).toBe('message');
    expect(secondLast.role).toBe('user');
    expect(JSON.stringify(secondLast.content)).toContain('3 requests remaining');
    expect(secondInput[0]!.type).toBe('function_call_output');

    // 4) 收尾轮的提示同样落在 input 末尾
    const closingInput = requests[2].input as Array<Record<string, any>>;
    const closingLast = closingInput[closingInput.length - 1];
    expect(JSON.stringify(closingLast)).toContain('closing phase');
  });
});

// Recovery happens inside a model turn, so provider retries cannot replay completed tools.
describe('OpenAI SDK provider recovery', () => {
  const config: ArgusRuntimeConfig = {
    runtime: 'openai-responses',
    models: { main: 'test', light: 'test', validator: 'test' },
    openai: { apiKey: 'test', source: 'argus' },
  };
  const toolCall = {
    id: 'fc_1',
    type: 'function_call',
    call_id: 'call_1',
    name: 'read',
    arguments: '{}',
  };
  const success = () =>
    createOpenAIResponseStream({
      id: 'done',
      status: 'completed',
      output_text: 'Done',
      usage: { input_tokens: 30, output_tokens: 3 },
    });
  const runtimeFor = (create: ReturnType<typeof vi.fn>) =>
    new OpenAIResponsesSdkRuntime(config, { responses: { create } } as any);
  const runtimeWithAbortedSdkSignal = async () => {
    const { default: OpenAIClient, APIUserAbortError } =
      await vi.importActual<typeof import('openai')>('openai');
    const sdkAbortController = new AbortController();
    const cancellationReason = 'independent SDK cancellation';
    sdkAbortController.abort(cancellationReason);
    const fetchMock = vi.fn();
    const client = new OpenAIClient({
      apiKey: 'test',
      maxRetries: 0,
      fetch: fetchMock as any,
      fetchOptions: { signal: sdkAbortController.signal },
    });
    const create = vi.spyOn(client.responses, 'create');

    return {
      runtime: new OpenAIResponsesSdkRuntime(config, client),
      APIUserAbortError,
      cancellationReason,
      create,
      fetchMock,
    };
  };
  const collect = async (execution: AsyncIterable<unknown>) => {
    const events: any[] = [];
    for await (const event of execution) events.push(event);
    return events;
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  it.each([400, 401, 403, 404, 409, 429, 500, 502, 503, 599, 'thrown'])(
    'retries every non-cancellation failure %s exactly twice',
    async (status) => {
      const failure =
        typeof status === 'number'
          ? Object.assign(new Error('upstream failed'), { status })
          : 'arbitrary thrown value';
      const create = vi.fn().mockRejectedValue(failure);
      const runtime = runtimeFor(create);
      const events = await finishRetries(
        collect(runtime.execute({ prompt: 'Review', cwd: '.', maxTurns: 1 }))
      );
      expect(create).toHaveBeenCalledTimes(3);
      expect(events).toEqual([
        {
          type: 'result',
          status: 'error',
          error: typeof status === 'number' ? 'upstream failed' : failure,
          usage: undefined,
        },
      ]);
      for (const call of create.mock.calls)
        expect(call[1]).toMatchObject({ maxRetries: 0, signal: expect.any(AbortSignal) });
      expect(vi.getTimerCount()).toBe(0);

      create.mockClear();
      await expect(finishRetries(runtime.generateText({ prompt: 'Summary' }))).rejects.toBe(
        failure
      );
      expect(create).toHaveBeenCalledTimes(3);
    }
  );

  it('normalizes the actual OpenAI SDK abort during text generation without parent cancellation', async () => {
    const { runtime, APIUserAbortError, cancellationReason, create, fetchMock } =
      await runtimeWithAbortedSdkSignal();
    const reviewAbortController = new AbortController();
    const pending = runtime
      .generateText({ prompt: 'Summary', abortController: reviewAbortController })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );

    await vi.runAllTimersAsync();
    const outcome = await pending;
    const error = 'error' in outcome ? outcome.error : undefined;

    expect(error).toMatchObject({ name: 'AbortError' });
    expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(APIUserAbortError);
    expect((error as Error & { cause: Error }).cause.cause).toBe(cancellationReason);
    expect(reviewAbortController.signal.aborted).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('normalizes the actual OpenAI SDK abort during execute without parent cancellation', async () => {
    const { runtime, APIUserAbortError, cancellationReason, create, fetchMock } =
      await runtimeWithAbortedSdkSignal();
    const reviewAbortController = new AbortController();
    const pending = collect(
      runtime.execute({
        prompt: 'Review',
        cwd: '.',
        maxTurns: 1,
        abortController: reviewAbortController,
      })
    ).then(
      (events) => ({ events }),
      (error: unknown) => ({ error })
    );

    await vi.runAllTimersAsync();
    const outcome = await pending;
    const error = 'error' in outcome ? outcome.error : undefined;

    expect(error).toMatchObject({ name: 'AbortError' });
    expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(APIUserAbortError);
    expect((error as Error & { cause: Error }).cause.cause).toBe(cancellationReason);
    expect(reviewAbortController.signal.aborted).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { type: 'response.completed', status: 'completed', completion: 'complete' },
    { type: 'response.completed', status: undefined, completion: 'complete' },
    { type: 'response.completed', status: 'in_progress', completion: 'incomplete' },
    { type: 'response.completed', status: 'unknown', completion: 'incomplete' },
    { type: 'response.completed', status: 'incomplete', completion: 'incomplete' },
    {
      type: 'response.completed',
      status: 'completed',
      reason: 'max_output_tokens',
      completion: 'incomplete',
    },
    {
      type: 'response.incomplete',
      status: 'incomplete',
      reason: 'max_output_tokens',
      completion: 'incomplete',
    },
    { type: 'response.incomplete', status: undefined, completion: 'incomplete' },
    { type: 'response.incomplete', status: 'completed', completion: 'incomplete' },
    { type: 'response.failed', status: 'completed', completion: 'incomplete' },
  ])('classifies SDK $type with status $status as $completion', async (terminal) => {
    const text = '{"groups":[]}';
    const usage = { input_tokens: 7, output_tokens: 2 };
    const create = vi.fn(() =>
      createAsyncStream([
        { type: 'response.created', response: { id: 'json', status: 'in_progress', usage } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
        },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
        { type: 'response.output_text.done', output_index: 0, content_index: 0, text },
        {
          type: terminal.type,
          response: {
            id: 'json',
            ...(terminal.status === undefined ? {} : { status: terminal.status }),
            ...(terminal.reason ? { incomplete_details: { reason: terminal.reason } } : {}),
          },
        },
      ])
    );

    await expect(runtimeFor(create).generateText({ prompt: 'Return JSON' })).resolves.toEqual({
      text,
      completion: terminal.completion,
      usage: { inputTokens: 7, outputTokens: 2 },
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('recovers text generation after a completed empty response', async () => {
    const create = vi
      .fn()
      .mockImplementationOnce(() =>
        createOpenAIResponseStream({
          id: 'empty',
          status: 'completed',
          output_text: '',
          output: [],
          usage: { input_tokens: 10, output_tokens: 4 },
        })
      )
      .mockImplementationOnce(success);
    const result = await finishRetries(runtimeFor(create).generateText({ prompt: 'Summary' }));

    expect(result).toEqual({
      text: 'Done',
      completion: 'complete',
      usage: { inputTokens: 40, outputTokens: 7 },
    });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('retries completed empty text three times and reports attempts and accumulated usage', async () => {
    const create = vi.fn(() =>
      createOpenAIResponseStream({
        id: 'empty',
        status: 'completed',
        output_text: '',
        output: [],
        usage: { input_tokens: 10, output_tokens: 4 },
      })
    );
    const error = await finishRetries(
      runtimeFor(create)
        .generateText({ prompt: 'Summary' })
        .then(
          () => undefined,
          (thrown: Error) => thrown
        )
    );

    expect(create).toHaveBeenCalledTimes(3);
    expect(error?.message).toContain('attempts=3');
    expect(error?.message).toContain('tokensUsed=42');
  });

  it('shares the three-request budget between request errors and completed empty text', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('network'), {
          usage: { input_tokens: 5, output_tokens: 1 },
        })
      )
      .mockImplementationOnce(() =>
        createOpenAIResponseStream({
          id: 'empty',
          status: 'completed',
          output_text: '',
          output: [],
          usage: { input_tokens: 10, output_tokens: 4 },
        })
      )
      .mockImplementationOnce(success);
    const result = await finishRetries(runtimeFor(create).generateText({ prompt: 'Summary' }));

    expect(create).toHaveBeenCalledTimes(3);
    expect(result).toEqual({
      text: 'Done',
      completion: 'complete',
      usage: { inputTokens: 45, outputTokens: 8 },
    });
  });

  it('cancels the retry after a completed empty response during backoff', async () => {
    const controller = new AbortController();
    const create = vi.fn().mockImplementation(() =>
      createOpenAIResponseStream({
        id: 'empty',
        status: 'completed',
        output_text: '',
        output: [],
        usage: { input_tokens: 10, output_tokens: 4 },
      })
    );
    const pending = runtimeFor(create)
      .generateText({ prompt: 'Summary', abortController: controller })
      .catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
    controller.abort('cancel empty retry');
    expect(await pending).toMatchObject({ name: 'AbortError', cause: 'cancel empty retry' });
    await vi.runAllTimersAsync();
    expect(create).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses exponential waits and still succeeds on the final request of a single allowed turn', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockImplementationOnce(success);
    const pending = collect(
      runtimeFor(create).execute({ prompt: 'Review', cwd: '.', maxTurns: 1 })
    );
    await vi.advanceTimersByTimeAsync(1999);
    expect(create).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(create).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(create).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).filter((event) => event.type === 'result')).toEqual([
      {
        type: 'result',
        status: 'success',
        text: 'Done',
        usage: { inputTokens: 30, outputTokens: 3 },
      },
    ]);
  });

  it('retries a failed SSE continuation with its completed tool output, excluding failed tools and text', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'saved output' }],
    }));
    const create = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'tool',
          status: 'completed',
          output: [toolCall],
          usage: { input_tokens: 10, output_tokens: 1 },
        })
      )
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'failed',
          status: 'failed',
          output: [{ ...toolCall, call_id: 'failed_call' }],
          output_text: 'Do not publish',
          error: { message: 'provider failure' },
          usage: { input_tokens: 20, output_tokens: 2 },
        })
      )
      .mockImplementationOnce(success);
    const events = await finishRetries(
      collect(
        runtimeFor(create).execute({
          prompt: 'Review',
          cwd: '.',
          maxTurns: 2,
          tools: [{ name: 'read', description: 'read', inputSchema: {}, execute }],
        })
      )
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[2]![0]).toEqual(create.mock.calls[1]![0]);
    expect(create.mock.calls[2]![0]).toMatchObject({
      previous_response_id: 'tool',
      input: [{ type: 'function_call_output', call_id: 'call_1', output: 'saved output' }],
    });
    expect(events.filter((event) => event.type === 'assistant.text')).toEqual([
      { type: 'assistant.text', text: 'Done' },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      status: 'success',
      usage: { inputTokens: 60, outputTokens: 6 },
    });
  });

  it('retries EOF without a terminal event and counts reported usage without executing partial tools', async () => {
    const execute = vi.fn();
    const create = vi
      .fn()
      .mockResolvedValueOnce(
        createAsyncStream([
          {
            type: 'response.created',
            response: {
              id: 'partial',
              status: 'in_progress',
              output: [],
              usage: { input_tokens: 7, output_tokens: 2 },
            },
          },
          { type: 'response.output_item.added', output_index: 0, item: toolCall },
        ])
      )
      .mockImplementationOnce(success);
    const events = await finishRetries(
      collect(
        runtimeFor(create).execute({
          prompt: 'Review',
          cwd: '.',
          maxTurns: 1,
          tools: [{ name: 'read', description: 'read', inputSchema: {}, execute }],
        })
      )
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      status: 'success',
      usage: { inputTokens: 37, outputTokens: 5 },
    });
  });

  it('keeps incomplete tools unexecuted and emits a single terminal on the last allowed turn', async () => {
    const execute = vi.fn();
    const create = vi.fn().mockResolvedValue(
      createOpenAIResponseStream({
        id: 'cut',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [toolCall],
      })
    );
    const events = await collect(
      runtimeFor(create).execute({
        prompt: 'Review',
        cwd: '.',
        maxTurns: 1,
        tools: [{ name: 'read', description: 'read', inputSchema: {}, execute }],
      })
    );
    expect(execute).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'result').map((event) => event.status)).toEqual([
      'incomplete',
    ]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each(['cancelled', { arbitrary: true }, 123])(
    'propagates cancellation during backoff for reason %j without another request',
    async (reason) => {
      const controller = new AbortController();
      const create = vi.fn().mockRejectedValue(new Error('network'));
      const pending = collect(
        runtimeFor(create).execute({
          prompt: 'Review',
          cwd: '.',
          maxTurns: 1,
          abortController: controller,
        })
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(create).toHaveBeenCalledTimes(1);
      controller.abort(reason);
      expect(await pending).toMatchObject({ name: 'AbortError', cause: reason });
      await vi.runAllTimersAsync();
      expect(create).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each(['creation', 'next'])(
    'bounds a hanging stream %s and cleanup for all three requests',
    async (stage) => {
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const cleanup = vi.fn(() => new Promise<IteratorResult<unknown>>(() => {}));
      const create = vi.fn(() =>
        stage === 'creation'
          ? new Promise(() => {})
          : {
              [Symbol.asyncIterator]: () => ({
                next: () => new Promise(() => {}),
                return: cleanup,
              }),
            }
      );
      const events = await finishRetries(
        collect(
          runtimeFor(create).execute({
            prompt: 'Review',
            cwd: '.',
            maxTurns: 1,
            abortController: controller,
          })
        )
      );
      expect(create).toHaveBeenCalledTimes(3);
      expect(events).toEqual([
        {
          type: 'result',
          status: 'error',
          usage: undefined,
          error: 'Model stream idle timeout after 300000ms',
        },
      ]);
      expect(cleanup).toHaveBeenCalledTimes(stage === 'next' ? 3 : 0);
      expect(remove).toHaveBeenCalledTimes(add.mock.calls.length);
      expect(vi.getTimerCount()).toBe(0);
      expect(controller.signal.aborted).toBe(false);
    }
  );

  it('includes reported failed-response usage in text generation recovery', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAIResponseStream({
          id: 'failed',
          status: 'failed',
          usage: { input_tokens: 11, output_tokens: 2 },
        })
      )
      .mockImplementationOnce(success);
    expect(await finishRetries(runtimeFor(create).generateText({ prompt: 'Summary' }))).toEqual({
      text: 'Done',
      completion: 'complete',
      usage: { inputTokens: 41, outputTokens: 5 },
    });
  });
});

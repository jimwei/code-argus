import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ArgusRuntimeConfig } from '../../src/config/env.js';
import { OpenAIResponsesSdkRuntime } from '../../src/runtime/openai-responses-sdk.js';
import { OpenAIResponsesRuntime } from '../../src/runtime/openai-responses.js';

type WireEvent = { type: string; [key: string]: unknown };
type Phase = 'commentary' | 'final_answer';

const config: ArgusRuntimeConfig = {
  runtime: 'openai-responses',
  models: { main: 'gpt-5.3-codex', light: 'gpt-5-mini', validator: 'gpt-5.3-codex' },
  openai: { apiKey: 'test-key', source: 'argus', baseUrl: 'https://responses.example.invalid/v1' },
};
const draft = '{"groups":[["draft-a","draft-b"]]}';
const final = '{"groups":[]}';
const usage = { inputTokens: 11, outputTokens: 5 };
const outputText = (text: string) => ({ type: 'output_text', text, annotations: [] });
const refusal = { type: 'refusal', refusal: 'I cannot complete this request.' };
const message = (index: number, phase: Phase | undefined, content: unknown[]) => ({
  id: `msg_${index}`,
  type: 'message',
  role: 'assistant',
  ...(phase ? { phase } : {}),
  content,
});
const added = (index: number, phase?: Phase): WireEvent => ({
  type: 'response.output_item.added',
  output_index: index,
  item: { ...message(index, phase, []), status: 'in_progress' },
});
const itemDone = (index: number, phase: Phase | undefined, content: unknown[]): WireEvent => ({
  type: 'response.output_item.done',
  output_index: index,
  item: { ...message(index, phase, content), status: 'completed' },
});
const messagePart = (index: number, contentIndex = 0) => ({
  output_index: index,
  content_index: contentIndex,
  item_id: `msg_${index}`,
});
const delta = (index: number, text: string, contentIndex?: number): WireEvent => ({
  type: 'response.output_text.delta',
  ...messagePart(index, contentIndex),
  delta: text,
});
const textDone = (index: number, text: string, contentIndex?: number): WireEvent => ({
  type: 'response.output_text.done',
  ...messagePart(index, contentIndex),
  text,
});
const partDone = (index: number, text: string, contentIndex?: number): WireEvent => ({
  type: 'response.content_part.done',
  ...messagePart(index, contentIndex),
  part: outputText(text),
});
const completedContent = (content: unknown[]): WireEvent =>
  completed({ output: [message(0, 'final_answer', content)] });
const completed = (body: Record<string, unknown> = {}): WireEvent => ({
  type: 'response.completed',
  response: { id: 'resp', usage: { input_tokens: 11, output_tokens: 5 }, ...body },
});

function mockSse(events: WireEvent[]) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const body = events
      .map(
        (event, index) =>
          `event: ${event.type}\ndata: ${JSON.stringify({ sequence_number: index, ...event })}\n\n`
      )
      .join('');
    return new globalThis.Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
}

afterEach(() => vi.restoreAllMocks());

describe.each([
  ['official SDK', OpenAIResponsesSdkRuntime],
  ['pi-ai', OpenAIResponsesRuntime],
] as const)('%s final-answer provenance via mocked SSE', (_label, Runtime) => {
  const generate = () => new Runtime(config).generateText({ prompt: 'Return the final answer.' });

  it.each(['terminal output', 'item done', 'refusal done'])(
    'does not certify draft text followed by a final refusal in %s',
    async (source) => {
      const commentary = message(0, 'commentary', [outputText(draft)]);
      const events = [
        added(0, 'commentary'),
        delta(0, draft),
        itemDone(0, 'commentary', commentary.content),
      ];
      const finalRefusal = message(1, 'final_answer', [refusal]);
      if (source === 'terminal output') {
        events.push(
          completed({ status: 'completed', output_text: draft, output: [commentary, finalRefusal] })
        );
      } else {
        if (source === 'item done') {
          events.push(itemDone(1, 'final_answer', [refusal]));
        } else {
          events.push({
            type: 'response.refusal.done',
            output_index: 1,
            content_index: 0,
            item_id: 'msg_1',
            refusal: refusal.refusal,
          });
        }
        events.push(completed({ status: 'completed', output: [] }));
      }
      const fetch = mockSse(events);

      const result = await generate();
      expect(result).toMatchObject({ completion: 'incomplete', usage });
      // Standalone callers still get best-effort text; pi-ai may also include the refusal.
      expect(result.text).toContain(draft);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    {
      name: 'known ID without an index',
      outputIndex: undefined,
      itemId: 'msg_1',
      completion: 'complete',
    },
    {
      name: 'unknown ID without an index',
      outputIndex: undefined,
      itemId: 'msg_other',
      completion: 'incomplete',
    },
    { name: 'no index or ID', outputIndex: undefined, itemId: undefined, completion: 'incomplete' },
    {
      name: 'invalid explicit index',
      outputIndex: null,
      itemId: 'msg_1',
      completion: 'incomplete',
    },
    {
      name: 'explicit index conflicting with a known ID',
      outputIndex: 0,
      itemId: 'msg_1',
      completion: 'incomplete',
    },
  ] as const)(
    'certifies matching final evidence for $name only when unambiguous',
    async ({ outputIndex, itemId, completion }) => {
      const commentary = message(0, 'commentary', [outputText(draft)]);
      const answer = message(1, 'final_answer', [outputText(final)]);
      const fetch = mockSse([
        added(0, 'commentary'),
        delta(0, draft),
        itemDone(0, 'commentary', commentary.content),
        added(1, 'final_answer'),
        { ...delta(1, final), output_index: outputIndex, item_id: itemId },
        itemDone(1, 'final_answer', answer.content),
        completed({ status: 'completed', output: [commentary, answer] }),
      ]);

      const result = await generate();
      expect(result).toMatchObject({ completion, usage });
      if (completion === 'complete') expect(result.text).toBe(final);
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['text done', { type: 'response.output_text.done', text: final }],
    ['content part done', { type: 'response.content_part.done', part: outputText(final) }],
    ['item done', itemDone(0, 'final_answer', [outputText(final)])],
    ['legacy unphased item done', itemDone(0, undefined, [outputText(final)])],
  ] as const)(
    'uses %s text, not a stale delta, with a skinny completed event',
    async (source, done) => {
      const phase = source === 'legacy unphased item done' ? undefined : 'final_answer';
      const fetch = mockSse([
        added(0, phase),
        delta(0, draft),
        { output_index: 0, content_index: 0, item_id: 'msg_0', ...done },
        completed({ output: [] }),
      ]);

      expect(await generate()).toEqual({ text: final, completion: 'complete', usage });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it('isolates reasoning text and uses phases first supplied by completed items', async () => {
    const reasoningPart = { type: 'reasoning_text', text: 'Consider and discard the draft.' };
    const reasoning = { type: 'reasoning', id: 'rs_0', summary: [] };
    const coordinates = { output_index: 0, item_id: reasoning.id, content_index: 0 };
    const fetch = mockSse([
      {
        type: 'response.created',
        response: { id: 'resp', status: 'in_progress', output: [] },
      },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...reasoning, content: [], status: 'in_progress' },
      },
      {
        type: 'response.content_part.added',
        ...coordinates,
        part: { ...reasoningPart, text: '' },
      },
      { type: 'response.reasoning_text.delta', ...coordinates, delta: reasoningPart.text },
      { type: 'response.reasoning_text.done', ...coordinates, text: reasoningPart.text },
      { type: 'response.content_part.done', ...coordinates, part: reasoningPart },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { ...reasoning, content: [reasoningPart], status: 'completed' },
      },
      added(1),
      delta(1, draft),
      itemDone(1, 'commentary', [outputText(draft)]),
      added(2),
      delta(2, final),
      itemDone(2, 'final_answer', [outputText(final)]),
      completed({
        status: 'completed',
        output_text: draft + final,
        output: [
          { ...reasoning, content: [reasoningPart] },
          message(1, 'commentary', [outputText(draft)]),
          message(2, 'final_answer', [outputText(final)]),
        ],
      }),
    ]);

    expect(await generate()).toEqual({ text: final, completion: 'complete', usage });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['message type with text done', { type: 'message' }, textDone(0, final)],
    ['tracked ID with part done', { id: 'msg_0' }, partDone(0, final)],
    [
      'tracked ID with item done',
      { id: 'msg_0' },
      itemDone(0, 'final_answer', [outputText(final)]),
    ],
  ] as const)(
    'accepts skinny terminal output carrying %s evidence',
    async (_source, item, done) => {
      const fetch = mockSse([
        added(0, 'final_answer'),
        delta(0, draft),
        done,
        completed({ output: [item], output_text: final }),
      ]);

      expect(await generate()).toEqual({ text: final, completion: 'complete', usage });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['item done', 'terminal output'] as const)(
    'reads full text and phase from %s with a tracked ID but no type',
    async (source) => {
      const item = { id: 'msg_1', phase: 'final_answer', content: [outputText(final)] };
      const fetch = mockSse([
        added(0, 'commentary'),
        delta(0, draft),
        itemDone(0, 'commentary', [outputText(draft)]),
        added(1),
        delta(1, draft),
        ...(source === 'item done'
          ? [{ type: 'response.output_item.done', output_index: 1, item }, completed()]
          : [completed({ output: [{ id: 'msg_0' }, item] })]),
      ]);

      expect(await generate()).toEqual({ text: final, completion: 'complete', usage });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it('fills unobserved parts from the first full finalized snapshot', async () => {
    const fetch = mockSse([
      added(0, 'final_answer'),
      delta(0, final.slice(0, 4)),
      textDone(0, final.slice(0, 4)),
      completedContent([outputText(final.slice(0, 4)), outputText(final.slice(4))]),
    ]);

    expect(await generate()).toEqual({ text: final, completion: 'complete', usage });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('selects only the explicit final answer from the terminal structured output', async () => {
    const fetch = mockSse([
      added(0, 'commentary'),
      delta(0, draft),
      completed({
        status: 'completed',
        output_text: draft + final,
        output: [
          message(0, 'commentary', [outputText(draft)]),
          message(1, 'final_answer', [outputText(final)]),
        ],
      }),
    ]);

    expect(await generate()).toEqual({ text: final, completion: 'complete', usage });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['matching IDs', 'resp_a', 'resp_a', 'resp_a', 'complete'],
    ['a different terminal ID', 'resp_a', 'resp_a', 'resp_b', 'incomplete'],
    ['a different in-progress ID', 'resp_a', 'resp_b', 'resp_a', 'incomplete'],
    ['a conflict with the first ID seen in progress', undefined, 'resp_a', 'resp_b', 'incomplete'],
    ['an omitted terminal ID', 'resp_a', undefined, undefined, 'complete'],
    ['an empty terminal ID', 'resp_a', undefined, '', 'complete'],
    ['an ID first supplied at completion', '', undefined, 'resp_a', 'complete'],
  ] as const)(
    'checks response identity with %s',
    async (_name, createdId, progressId, terminalId, completion) => {
      const fetch = mockSse([
        {
          type: 'response.created',
          response: { id: createdId, status: 'in_progress', output: [] },
        },
        {
          type: 'response.in_progress',
          response: { id: progressId, status: 'in_progress', output: [] },
        },
        added(0, 'final_answer'),
        delta(0, final),
        textDone(0, final),
        completed({ id: terminalId, status: 'completed', output: [] }),
      ]);

      expect(await generate()).toEqual({ text: final, completion, usage });
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['matching IDs', 'resp_a', 'resp_a', 'complete'],
    ['conflicting IDs', 'resp_a', 'resp_b', 'incomplete'],
    ['an omitted queued ID', undefined, 'resp_b', 'complete'],
    ['an omitted terminal ID', 'resp_a', undefined, 'complete'],
  ] as const)(
    'checks queued response identity with %s',
    async (_name, id, terminalId, completion) => {
      const fetch = mockSse([
        { type: 'response.queued', response: { id, status: 'queued', output: [] } },
        added(0, 'final_answer'),
        delta(0, final),
        textDone(0, final),
        completed({ id: terminalId, status: 'completed', output: [] }),
      ]);

      expect(await generate()).toEqual({ text: final, completion, usage });
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['unfinalized commentary and a conflicting aggregate', false, draft + draft, 'incomplete'],
    [
      'unfinalized commentary and a seemingly matching aggregate',
      false,
      draft + final,
      'incomplete',
    ],
    ['finalized commentary and a conflicting aggregate', true, draft + draft, 'incomplete'],
    ['finalized commentary and a matching aggregate', true, draft + final, 'complete'],
    ['unfinalized commentary without a terminal aggregate', false, undefined, 'complete'],
  ] as const)(
    'checks aggregate consistency with %s',
    async (_name, commentaryDone, aggregate, completion) => {
      const fetch = mockSse([
        added(0, 'commentary'),
        delta(0, draft),
        ...(commentaryDone ? [itemDone(0, 'commentary', [outputText(draft)])] : []),
        added(1, 'final_answer'),
        delta(1, final),
        textDone(1, final),
        completed({ status: 'completed', output: [], output_text: aggregate }),
      ]);

      const result = await generate();
      expect(result).toMatchObject({ completion, usage });
      if (completion === 'complete') expect(result.text).toBe(final);
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['one unphased message', [], { output: [message(0, undefined, [outputText(final)])] }],
    ['a terminal-only text aggregate', [], { output_text: final }],
    [
      'one streamed message and a terminal aggregate',
      [added(0), delta(0, draft)],
      { output_text: final },
    ],
  ] as const)('accepts a legacy provider with %s', async (_source, streamed, body) => {
    const fetch = mockSse([...streamed, completed({ status: 'completed', ...body })]);

    expect(await generate()).toEqual({ text: final, completion: 'complete', usage });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'refusal in a typeless item done',
      [
        textDone(0, final),
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { id: 'msg_0', content: [refusal] },
        },
        completed(),
      ],
    ],
    [
      'refusal in a typeless terminal item',
      [textDone(0, final), completed({ output: [{ id: 'msg_0', content: [refusal] }] })],
    ],
    [
      'content on a terminal item without type or ID',
      [completed({ output: [{ content: [outputText(final)] }] })],
    ],
    [
      'content on a typeless terminal item with a different ID',
      [completed({ output: [{ id: 'different', content: [outputText(final)] }] })],
    ],
    [
      'omitted terminal content and no done evidence despite a terminal aggregate',
      [completed({ output: [{ id: 'msg_0', type: 'message' }], output_text: final })],
    ],
    [
      'omitted terminal content when a tracked part is still unfinished',
      [textDone(0, final), delta(0, draft, 1), completed({ output: [{ id: 'msg_0' }] })],
    ],
    [
      'a null completed content array',
      [textDone(0, final), completed({ output: [{ id: 'msg_0', content: null }] })],
    ],
    [
      'an empty completed content array after a done part',
      [textDone(0, final), completedContent([])],
    ],
    [
      'conflicting done frames at the same part index',
      [textDone(0, final), partDone(0, draft), completed()],
    ],
    [
      'a finalized item changing a done part',
      [partDone(0, final), itemDone(0, 'final_answer', [outputText(draft)]), completed()],
    ],
    [
      'a terminal array changing part text without changing the concatenation',
      [
        itemDone(0, 'final_answer', [outputText(final.slice(0, 4)), outputText(final.slice(4))]),
        completedContent([outputText(final.slice(0, 5)), outputText(final.slice(5))]),
      ],
    ],
    [
      'a terminal array missing a tracked finalized part',
      [textDone(0, final), partDone(0, draft, 1), completedContent([outputText(final)])],
    ],
    [
      'a terminal array adding a part outside the finalized item',
      [
        itemDone(0, 'final_answer', [outputText(final)]),
        completedContent([outputText(final), outputText(draft)]),
      ],
    ],
    [
      'an extra done part after the finalized item',
      [itemDone(0, 'final_answer', [outputText(final)]), textDone(0, draft, 1), completed()],
    ],
    [
      'a terminal aggregate contradicting the sole finalized message',
      [textDone(0, final), completed({ output_text: draft })],
    ],
    [
      'reasoning text mislabeled as part of a message',
      [
        {
          type: 'response.content_part.done',
          ...messagePart(0),
          part: { type: 'reasoning_text', text: draft },
        },
        completedContent([outputText(final)]),
      ],
    ],
  ] as const)('fails open for %s', async (_source, evidence) => {
    const fetch = mockSse([added(0, 'final_answer'), delta(0, draft), ...evidence]);

    expect(await generate()).toMatchObject({
      completion: 'incomplete',
      usage,
      text: expect.any(String),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unfinalized deltas', [added(0), delta(0, draft), completed({ output: [] })]],
    [
      'an earlier aggregate but no terminal text',
      [
        {
          type: 'response.created',
          response: { id: 'resp', status: 'in_progress', output_text: draft },
        },
        added(0),
        delta(0, draft),
        completed({ output: [] }),
      ],
    ],
    [
      'more than one unphased message',
      [
        added(0),
        delta(0, draft),
        itemDone(0, undefined, [outputText(draft)]),
        itemDone(1, undefined, [outputText(final)]),
        completed({ status: 'completed' }),
      ],
    ],
    [
      'commentary alone',
      [
        added(0, 'commentary'),
        delta(0, draft),
        itemDone(0, 'commentary', [outputText(draft)]),
        completed({ output_text: draft }),
      ],
    ],
  ] as const)('keeps best-effort text but fails open for %s', async (_source, events) => {
    const fetch = mockSse([...events]);

    expect(await generate()).toMatchObject({ completion: 'incomplete', usage });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

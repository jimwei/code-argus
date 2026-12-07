import { describe, expect, it, vi } from 'vitest';
import { deduplicateReportIssues } from '../../src/review/report-deduplicator.js';
import { determineRiskLevel, formatAsJson, formatAsPRComments } from '../../src/review/report.js';
import type { ReviewReport, SymbolLookup, ValidatedIssue } from '../../src/review/types.js';
import { OpenAIResponsesSdkRuntime } from '../../src/runtime/openai-responses-sdk.js';
import { OpenAIResponsesRuntime } from '../../src/runtime/openai-responses.js';
import { parseDiff } from '../../src/git/parser.js';

function finding(id: string, overrides: Partial<ValidatedIssue> = {}): ValidatedIssue {
  return {
    id,
    file: 'plugins/components/input/runtime/index.tsx',
    line_start: 20,
    line_end: 24,
    category: 'logic',
    severity: 'error',
    title: 'Removing pressEnter breaks existing event bindings',
    description: 'Previously saved page actions do not run after an Enter keypress.',
    confidence: 0.9,
    validation_status: 'confirmed',
    grounding_evidence: {
      checked_files: [],
      checked_symbols: [],
      related_context: '',
      reasoning: '',
    },
    final_confidence: 0.95,
    source_agent: 'custom:comprehensive-reviewer',
    ...overrides,
  };
}

function runtimeWithReply(text: unknown) {
  return {
    generateText: vi.fn().mockResolvedValue({
      text,
      completion: 'complete',
      usage: { inputTokens: 12, cachedInputTokens: 5, outputTokens: 4 },
    }),
  };
}

function runtimeWithPairs(duplicatePairs: number[]) {
  return runtimeWithReply(JSON.stringify({ duplicatePairs }));
}

function getCandidates(runtime: ReturnType<typeof runtimeWithPairs>) {
  const { prompt } = runtime.generateText.mock.calls[0]?.[0] as { prompt: string };
  const lines = prompt.split('\n');
  const details = JSON.parse(lines.at(-2)!.slice('Findings: '.length)) as {
    id: number;
    title: string;
  }[];
  const pairs = JSON.parse(
    lines.at(-1)!.slice('Pairs (number, keep ID, possible duplicate ID): '.length)
  ) as [number, number, number][];
  const titles = new Map(details.map(({ id, title }) => [id, title]));
  return {
    prompt,
    pairs: pairs.map(([number, keep, drop]) => [number, titles.get(keep), titles.get(drop)]),
  };
}

const supplemental = 'custom:component-plugin-reviewer';

describe('deduplicateReportIssues', () => {
  it('merges exact duplicates without using the model and keeps the highest-ranked finding', async () => {
    const runtime = runtimeWithPairs([]);
    const high = finding('main');
    const low = finding('specific', {
      file: './plugins/components/input/runtime/index.tsx',
      source_agent: supplemental,
      severity: 'warning',
    });
    const result = await deduplicateReportIssues([high, low], { runtime });

    expect(result.issues).toEqual([high]);
    expect(result.duplicates.get('specific')).toBe('main');
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  describe('changed-line anchors', () => {
    const anchored = finding('anchored', {
      file: 'src/forms/input.ts',
      title: 'Saved input events stop dispatching',
      description: 'Removing registerHandler prevents saved input events from dispatching.',
      final_confidence: 0.9,
    });
    const offDiff = finding('off-diff', {
      file: 'src/forms/caller.ts',
      title: 'Existing input events stop dispatching',
      description: 'Without registerHandler the caller cannot dispatch saved input events.',
      source_agent: supplemental,
      final_confidence: 0.99,
    });
    const unrelated = finding('unrelated', {
      file: 'src/other/cleanup.ts',
      category: 'performance',
      title: 'Socket pool never releases closed connections',
      description: 'Socket connections remain allocated after teardown.',
      final_confidence: 0.95,
    });
    const changedLinesByFile = new Map([[anchored.file, new Set([anchored.line_start])]]);

    it.each([
      [anchored, offDiff, unrelated],
      [anchored, unrelated, offDiff],
      [offDiff, anchored, unrelated],
      [offDiff, unrelated, anchored],
      [unrelated, anchored, offDiff],
      [unrelated, offDiff, anchored],
    ])('keeps the same anchor regardless of input order (%#)', async (...issues) => {
      const runtime = runtimeWithPairs([1]);
      const result = await deduplicateReportIssues(issues, { runtime, changedLinesByFile });

      expect(getCandidates(runtime).pairs).toEqual([[1, anchored.title, offDiff.title]]);
      expect(result.issues).toEqual(issues.filter((issue) => issue !== offDiff));
      expect(result.duplicates).toEqual(new Map([[offDiff.id, anchored.id]]));
    });

    it.each([
      [anchored, offDiff],
      [offDiff, anchored],
    ])(
      'keeps cross-category pairs with different anchors separate regardless of order',
      async (...issues) => {
        const peer = { ...offDiff, category: 'performance' as const };
        const ordered = issues.map((issue) => (issue.id === offDiff.id ? peer : issue));
        const runtime = runtimeWithPairs([1]);
        const result = await deduplicateReportIssues(ordered, { runtime, changedLinesByFile });

        expect(result.issues).toEqual(ordered);
        expect(result.duplicates).toEqual(new Map());
        expect(runtime.generateText).not.toHaveBeenCalled();
      }
    );

    it.each([
      { severity: 'critical', category: 'logic' },
      { severity: 'error', category: 'security' },
      { severity: 'warning', category: 'security' },
    ] as const)(
      'preserves both the $severity/$category finding and the changed-line anchor',
      async (overrides) => {
        const peer = { ...offDiff, ...overrides };
        const issues = [peer, anchored];
        const runtime = runtimeWithPairs([1]);
        const result = await deduplicateReportIssues(issues, { runtime, changedLinesByFile });

        expect(runtime.generateText).not.toHaveBeenCalled();
        expect(result).toEqual({ issues, duplicates: new Map() });
      }
    );
  });

  it('preserves a modified YAML anchor against a duplicate in a neighboring source file', async () => {
    const [yaml] = parseDiff(`diff --git a/src/forms/settings.yaml b/src/forms/settings.yaml
index 1234567..89abcde 100644
--- a/src/forms/settings.yaml
+++ b/src/forms/settings.yaml
@@ -20 +20 @@
-dispatch_submit: true
+dispatch_submit: false`);
    expect(yaml?.category).toBe('data');
    expect(yaml?.changedLines).toEqual([20]);
    const anchored = finding('yaml', {
      file: yaml!.path,
      line_start: 20,
      line_end: 20,
      category: 'logic',
      title: 'Saved submit action is disabled',
      description: 'Changing dispatch_submit disables saved submit behavior.',
    });
    const offDiff = finding('source', {
      file: 'src/forms/settings-loader.ts',
      line_start: 20,
      line_end: 20,
      category: 'logic',
      severity: 'warning',
      source_agent: supplemental,
      title: 'Saved submit action no longer runs',
      description: 'The setting loader no longer enables saved submit behavior.',
    });
    const runtime = runtimeWithPairs([1]);
    const result = await deduplicateReportIssues([offDiff, anchored], {
      runtime,
      changedLinesByFile: new Map([[yaml!.path, new Set(yaml!.changedLines)]]),
    });

    expect(getCandidates(runtime).pairs).toEqual([[1, anchored.title, offDiff.title]]);
    expect(result.issues).toEqual([anchored]);
    expect(result.duplicates).toEqual(new Map([[offDiff.id, anchored.id]]));
  });

  it.each(['./conf/worker.yaml', 'conf/./worker.yaml'])(
    'preserves the report identity of a singleton at %s and only normalizes its comment',
    async (file) => {
      const issue = finding('singleton', { file });
      const runtime = runtimeWithPairs([]);
      const result = await deduplicateReportIssues([issue], { runtime });
      const report = { issues: result.issues, risk_level: 'medium' } as ReviewReport;

      expect(result.issues[0]).toBe(issue);
      expect(result.duplicates.size).toBe(0);
      expect(runtime.generateText).not.toHaveBeenCalled();
      expect(JSON.parse(formatAsJson(report)).issues[0].file).toBe(file);
      expect(JSON.parse(formatAsPRComments(report)).comments[0].file).toBe('conf/worker.yaml');
      expect(issue.file).toBe(file);
    }
  );

  it('keeps the exact winner’s report path and publishes a canonical comment path', async () => {
    const canonical = finding('canonical', {
      file: 'src/forms/input.ts',
      title: 'Value change is not dispatched',
      description: 'The handler never receives the changed input.',
      final_confidence: 0.9,
    });
    const alias = {
      ...canonical,
      id: 'alias',
      file: 'src/forms/./input.ts',
      source_agent: supplemental,
      final_confidence: 0.99,
    };
    const result = await deduplicateReportIssues([canonical, alias]);

    expect(result.duplicates).toEqual(new Map([['canonical', 'alias']]));
    expect(result.issues).toEqual([alias]);
    expect(result.issues[0]).toBe(alias);
    expect(alias.file).toBe('src/forms/./input.ts');
    const comments = JSON.parse(
      formatAsPRComments({ issues: result.issues, risk_level: 'medium' } as ReviewReport)
    ).comments;
    expect(comments.map((comment: { file: string }) => comment.file)).toEqual([
      'src/forms/input.ts',
    ]);
  });

  it('does not trade a real changed-line path for an unverified parent traversal', async () => {
    const canonical = finding('changed', { file: 'conf/worker.yaml', final_confidence: 0.9 });
    const unresolved = {
      ...canonical,
      id: 'unresolved',
      file: 'unknown/../conf/worker.yaml',
      source_agent: supplemental,
      final_confidence: 0.99,
    };
    const runtime = runtimeWithPairs([1]);
    const result = await deduplicateReportIssues([unresolved, canonical], {
      changedLinesByFile: new Map([[canonical.file, new Set([canonical.line_start])]]),
      runtime,
    });

    expect(result.issues).toContain(canonical);
    expect(result.duplicates.has(canonical.id)).toBe(false);
    const report = { issues: result.issues, risk_level: 'medium' } as ReviewReport;
    expect(JSON.parse(formatAsPRComments(report)).comments).toContainEqual(
      expect.objectContaining({ id: canonical.id, file: canonical.file })
    );
  });

  it.each([
    '/checkout/./worker.yaml',
    '../conf/worker.yaml',
    'unknown/../conf/worker.yaml',
    String.raw`conf/foo\bar.yaml`,
  ])('does not reinterpret the inline comment path %s', (file) => {
    const report = { issues: [finding('path', { file })], risk_level: 'medium' } as ReviewReport;
    expect(JSON.parse(formatAsPRComments(report)).comments[0].file).toBe(file);
  });

  it('does not alias a literal backslash in a Git filename to a directory separator', async () => {
    const runtime = runtimeWithPairs([1]);
    const literal = finding('literal', {
      file: String.raw`src/foo\bar.ts`,
      validation_status: 'pending',
    });
    const directory = { ...literal, id: 'directory', file: 'src/foo/bar.ts' };
    const result = await deduplicateReportIssues([literal, directory], { runtime });
    expect(result.issues).toEqual([literal, directory]);
    expect(result.duplicates.size).toBe(0);
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  it('does not merge distinct original causes when validation rewrites them identically', async () => {
    const runtime = runtimeWithPairs([1]);
    const issues = [
      finding('evict', {
        description: 'The cache did not refresh.',
        original_description: 'Evict stale entries before refreshing.',
      }),
      finding('retry', {
        description: 'The cache did not refresh.',
        original_description: 'Retry after a transient refresh failure.',
      }),
    ];
    const result = await deduplicateReportIssues(issues, { runtime });
    expect(result.issues).toEqual(issues);
    expect(result.duplicates.size).toBe(0);
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  it('preserves distinct code snippets and structured grounding even for identical wording', async () => {
    const runtime = runtimeWithPairs([1]);
    const base = finding('base', {
      code_snippet: 'if (keepEvent) emit(action);',
      grounding_evidence: {
        checked_files: ['src/input.ts'],
        checked_symbols: [{ name: 'emit', type: 'definition', locations: ['src/input.ts:20'] }],
        related_context: 'Dispatch to the saved action',
        reasoning: 'Only one handler is registered',
      },
    });
    const issues = [
      base,
      { ...base, id: 'different-code', code_snippet: 'if (dropEvent) emit(action);' },
      {
        ...base,
        id: 'different-symbol',
        grounding_evidence: {
          ...base.grounding_evidence,
          checked_symbols: [{ name: 'emit', type: 'reference', locations: ['src/input.ts:34'] }],
        },
      },
      {
        ...base,
        id: 'different-checked-file',
        grounding_evidence: {
          ...base.grounding_evidence,
          checked_files: ['src/other-input.ts'],
          related_context: 'A second handler is registered',
          reasoning: 'The other handler is independent',
        },
      },
    ];
    expect(await deduplicateReportIssues(issues, { runtime })).toEqual({
      issues,
      duplicates: new Map(),
    });
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  it.each([
    { merge: true, relatedContext: 'Pressing Enter skips the saved handler', reasoning: undefined },
    {
      merge: true,
      relatedContext: 'Pressing Enter skips the saved handler',
      reasoning: 'The saved handler does not run when Enter is pressed.',
    },
    {
      merge: true,
      relatedContext: undefined,
      reasoning: 'The saved handler does not run when Enter is pressed.',
    },
    {
      merge: false,
      relatedContext: 'A separate callback fails after dispatch',
      reasoning: 'A separate callback fails after the saved action was dispatched.',
    },
  ])(
    'asks the model to compare different validator prose (merge=$merge, context=$relatedContext, reason=$reasoning)',
    async ({ merge, relatedContext, reasoning }) => {
      const runtime = runtimeWithPairs(merge ? [1] : []);
      const main = finding('main', {
        final_confidence: 0.99,
        grounding_evidence: {
          ...finding('base').grounding_evidence,
          checked_files: ['src/input.ts'],
          checked_symbols: [{ name: 'emit', type: 'definition', locations: ['src/input.ts:20'] }],
          related_context: 'The saved Enter handler is not dispatched',
          reasoning: 'Pressing Enter never dispatches the saved action.',
        },
      });
      const specialist = {
        ...main,
        id: 'specialist',
        source_agent: supplemental,
        final_confidence: 0.95,
        grounding_evidence: {
          ...main.grounding_evidence,
          related_context: relatedContext ?? main.grounding_evidence.related_context,
          reasoning: reasoning ?? main.grounding_evidence.reasoning,
        },
      };
      const input = [specialist, main];
      const result = await deduplicateReportIssues(input, { runtime });
      expect(runtime.generateText).toHaveBeenCalledOnce();
      const { prompt, pairs } = getCandidates(runtime);
      expect(pairs).toHaveLength(1);
      for (const { grounding_evidence: evidence } of input) {
        expect(prompt).toContain(evidence.related_context);
        expect(prompt).toContain(evidence.reasoning);
      }
      expect(result.issues).toEqual(merge ? [main] : input);
      expect(result.duplicates).toEqual(merge ? new Map([['specialist', 'main']]) : new Map());
    }
  );

  it('keeps unvalidated copies with different reasoning out of semantic comparison', async () => {
    const runtime = runtimeWithPairs([1]);
    const one = finding('one', { validation_status: 'pending' });
    const two = {
      ...one,
      id: 'two',
      grounding_evidence: { ...one.grounding_evidence, reasoning: 'Different reasoning' },
    };
    const result = await deduplicateReportIssues([one, two], { runtime });
    expect(result.issues).toEqual([one, two]);
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'compares the same checked files in a different order only semantically (merge=%s)',
    async (merge) => {
      const runtime = runtimeWithPairs(merge ? [1] : []);
      const files = ['src/input.ts', 'src/events.ts'];
      const reorderedFiles = ['src/events.ts', 'src/input.ts'];
      const primary = finding('primary', {
        final_confidence: 0.99,
        grounding_evidence: { ...finding('base').grounding_evidence, checked_files: files },
      });
      const specialist = {
        ...primary,
        id: 'specialist',
        source_agent: supplemental,
        final_confidence: 0.95,
        grounding_evidence: { ...primary.grounding_evidence, checked_files: reorderedFiles },
      };
      const input = [specialist, primary];
      const result = await deduplicateReportIssues(input, { runtime });
      expect(runtime.generateText).toHaveBeenCalledOnce();
      const { prompt, pairs } = getCandidates(runtime);
      expect(pairs).toHaveLength(1);
      expect(prompt).toContain('"checked_files":["src/input.ts","src/events.ts"]');
      expect(prompt).toContain('"checked_files":["src/events.ts","src/input.ts"]');
      expect(files).toEqual(['src/input.ts', 'src/events.ts']);
      expect(reorderedFiles).toEqual(['src/events.ts', 'src/input.ts']);
      expect(result.issues).toEqual(merge ? [primary] : input);
      expect(result.duplicates).toEqual(merge ? new Map([['specialist', 'primary']]) : new Map());
    }
  );

  describe('checked symbol evidence', () => {
    const symbols: SymbolLookup[] = [
      { name: 'handleEnter', type: 'definition', locations: ['src/input.ts:20'] },
      { name: 'emit', type: 'reference', locations: ['src/input.ts:22', 'src/input.ts:27'] },
    ];

    function compareSymbolLists(specialistSymbols: SymbolLookup[], merge: boolean) {
      const primary = finding('primary', {
        final_confidence: 0.99,
        grounding_evidence: { ...finding('base').grounding_evidence, checked_symbols: symbols },
      });
      const specialist = {
        ...primary,
        id: 'specialist',
        source_agent: supplemental,
        final_confidence: 0.95,
        grounding_evidence: { ...primary.grounding_evidence, checked_symbols: specialistSymbols },
      };
      const runtime = runtimeWithPairs(merge ? [1] : []);
      const input = [specialist, primary];
      return { input, primary, runtime, result: deduplicateReportIssues(input, { runtime }) };
    }

    it.each([
      { order: 'symbols', merge: true },
      { order: 'locations', merge: true },
      { order: 'both', merge: false },
    ])('compares reordered $order only semantically (merge=$merge)', async ({ order, merge }) => {
      const reordered = symbols.map((symbol) => ({
        ...symbol,
        locations: order === 'symbols' ? [...symbol.locations] : symbol.locations.toReversed(),
      }));
      if (order !== 'locations') reordered.reverse();
      const originalEvidence = JSON.stringify(symbols);
      const reorderedEvidence = JSON.stringify(reordered);
      const { input, primary, runtime, result } = compareSymbolLists(reordered, merge);
      const outcome = await result;
      expect(runtime.generateText).toHaveBeenCalledOnce();
      const { prompt, pairs } = getCandidates(runtime);
      expect(pairs).toHaveLength(1);
      expect(prompt).toContain(`"checked_symbols":${originalEvidence}`);
      expect(prompt).toContain(`"checked_symbols":${reorderedEvidence}`);
      expect(JSON.stringify(symbols)).toBe(originalEvidence);
      expect(JSON.stringify(reordered)).toBe(reorderedEvidence);
      expect(outcome.issues).toEqual(merge ? [primary] : input);
      expect(outcome.duplicates).toEqual(merge ? new Map([['specialist', 'primary']]) : new Map());
    });

    it.each([
      { type: 'call', merge: true },
      { type: 'configuration', merge: true },
      { type: 'configuration', merge: false },
    ])(
      'offers evidence labeled $type without rewriting it (merge=$merge)',
      async ({ type, merge }) => {
        const original = finding('original');
        const evidence = { ...symbols[0]!, type };
        const peer = finding('peer', {
          title: 'Existing Enter actions stop firing',
          severity: 'warning',
          source_agent: supplemental,
          grounding_evidence: { ...original.grounding_evidence, checked_symbols: [evidence] },
        });
        const runtime = runtimeWithPairs(merge ? [1] : []);
        const result = await deduplicateReportIssues([original, peer], { runtime });
        expect(runtime.generateText).toHaveBeenCalledOnce();
        const { prompt, pairs } = getCandidates(runtime);
        expect(pairs).toEqual([[1, original.title, peer.title]]);
        expect(prompt).toContain(`"checked_symbols":[${JSON.stringify(evidence)}]`);
        expect(result.issues).toEqual(merge ? [original] : [original, peer]);
        expect(result.duplicates).toEqual(merge ? new Map([['peer', 'original']]) : new Map());
      }
    );

    it.each([undefined, null, 42, '', '  '])(
      'keeps findings with invalid symbol type %j',
      async (type) => {
        const original = finding('original');
        const peer = finding('peer', {
          title: 'Existing Enter actions stop firing',
          grounding_evidence: {
            ...original.grounding_evidence,
            checked_symbols: [{ ...symbols[0]!, type } as SymbolLookup],
          },
        });
        const issues = [original, peer, { ...peer, id: 'another' }];
        const runtime = runtimeWithPairs([1]);
        expect(await deduplicateReportIssues(issues, { runtime })).toEqual({
          issues,
          duplicates: new Map(),
        });
        expect(runtime.generateText).not.toHaveBeenCalled();
      }
    );

    it.each([
      { name: 'symbol name', change: { name: 'dispatch' } },
      { name: 'symbol type', change: { type: 'definition' as const } },
      { name: 'additional symbol label', change: { type: 'call' as const } },
      { name: 'actual location', change: { locations: ['src/input.ts:22', 'src/input.ts:28'] } },
    ])('keeps the pair out of semantic comparison when the $name differs', async ({ change }) => {
      const { input, runtime, result } = compareSymbolLists(
        [{ ...symbols[1]!, ...change }, symbols[0]!],
        true
      );
      expect(await result).toEqual({ issues: input, duplicates: new Map() });
      expect(runtime.generateText).not.toHaveBeenCalled();
    });

    it('keeps locations associated with their symbols rather than comparing them independently', async () => {
      const { input, runtime, result } = compareSymbolLists(
        [
          { ...symbols[1]!, locations: symbols[0]!.locations },
          { ...symbols[0]!, locations: symbols[1]!.locations },
        ],
        true
      );
      expect(await result).toEqual({ issues: input, duplicates: new Map() });
      expect(runtime.generateText).not.toHaveBeenCalled();
    });
  });

  it('compares structured evidence by field values rather than object key order', async () => {
    const runtime = runtimeWithPairs([]);
    const high = finding('high', {
      grounding_evidence: {
        checked_files: ['src/input.ts'],
        checked_symbols: [{ name: 'emit', type: 'definition', locations: ['src/input.ts:20'] }],
        related_context: 'Dispatch to the saved action',
        reasoning: 'Only one handler is registered',
      },
    });
    const low = finding('low', {
      severity: 'warning',
      grounding_evidence: {
        reasoning: high.grounding_evidence.reasoning,
        related_context: high.grounding_evidence.related_context,
        checked_symbols: [{ locations: ['src/input.ts:20'], type: 'definition', name: 'emit' }],
        checked_files: high.grounding_evidence.checked_files,
      },
    });
    expect(await deduplicateReportIssues([low, high], { runtime })).toEqual({
      issues: [high],
      duplicates: new Map([['low', 'high']]),
    });
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  it('finds a nearby cross-file paraphrase by its shared identifier without broadening to distant or same-reviewer reports', async () => {
    const runtime = runtimeWithPairs([1]);
    const main = finding('runtime', { final_confidence: 1 });
    const design = finding('design', {
      file: 'plugins/components/input/design-time/index.ts',
      line_start: 165,
      line_end: 166,
      title: 'Legacy actions silently disappear on upgrade',
      description: 'The designer no longer persists `pressEnter` metadata in its schema.',
      source_agent: supplemental,
    });
    const unrelated = { ...design, id: 'unrelated', file: 'plugins/database/index.ts' };
    const sameReviewer = {
      ...main,
      id: 'same-reviewer',
      file: 'plugins/components/input/audit/index.ts',
      title: 'Removing a callback breaks event bindings',
    };
    const result = await deduplicateReportIssues([main, design, unrelated, sameReviewer], {
      runtime,
    });

    expect(runtime.generateText).toHaveBeenCalledTimes(1);
    const { prompt, pairs } = getCandidates(runtime);
    expect(prompt).toContain('design-time/index.ts');
    expect(prompt).not.toContain('database/index.ts');
    expect(prompt).not.toContain('audit/index.ts');
    expect(pairs).toEqual([[1, main.title, design.title]]);
    expect(result.issues).toEqual([main, unrelated, sameReviewer]);
    expect(result.duplicates).toEqual(new Map([['design', 'runtime']]));
    expect(result.usage).toEqual({ inputTokens: 12, cachedInputTokens: 5, outputTokens: 4 });
  });

  it('requires semantic agreement rather than merging unrelated findings on the same lines', async () => {
    const runtime = runtimeWithPairs([]);
    const issues = [
      finding('one'),
      finding('two', {
        title: 'Unsaved draft is lost during a refresh',
        description: 'A binding refresh can overwrite the draft',
        source_agent: supplemental,
      }),
    ];
    expect((await deduplicateReportIssues(issues, { runtime })).issues).toEqual(issues);
    expect(runtime.generateText).toHaveBeenCalledTimes(1);
  });

  it('does not infer transitive duplicates through a removed finding', async () => {
    const runtime = runtimeWithPairs([2, 1]);
    const issues = [
      finding('first'),
      finding('second', {
        source_agent: supplemental,
        line_start: 23,
        line_end: 26,
        description: 'Paraphrase',
      }),
      finding('third', {
        line_start: 26,
        line_end: 30,
        description: 'Overlaps only through the second candidate',
      }),
    ];
    expect((await deduplicateReportIssues(issues, { runtime })).issues.map((i) => i.id)).toEqual([
      'first',
      'third',
    ]);
  });

  it.each([
    ['non-string reply', { duplicatePairs: [1] }],
    ['non-JSON reply', 'not JSON'],
    ['truncated JSON', '{"duplicatePairs":[1'],
    ['trailing comma', '{"duplicatePairs":[1,]}'],
    ['trailing prose', '{"duplicatePairs":[1]}\nThis was the final result.'],
    ['leading prose', 'Here is the result: {"duplicatePairs":[1]}'],
    ['two JSON objects', '{"duplicatePairs":[1]}\n{"duplicatePairs":[]}'],
    ['duplicate JSON keys', '{"duplicatePairs":[],"duplicatePairs":[1]}'],
    ['two fences', '```json\n{"duplicatePairs":[1]}\n```\n```json\n{"duplicatePairs":[]}\n```'],
    ['unclosed fence', '```json\n{"duplicatePairs":[1]}'],
    ['bad index alongside a valid one', '{"duplicatePairs":[1,99]}'],
    ['zero alongside a valid index', '{"duplicatePairs":[1,0]}'],
    ['fractional index alongside a valid one', '{"duplicatePairs":[1,0.5]}'],
    ['string index', '{"duplicatePairs":["1"]}'],
    ['repeated index', '{"duplicatePairs":[1,1]}'],
  ])('rejects the entire semantic decision on %s', async (_name, reply) => {
    const issues = [finding('one'), finding('two', { title: 'Potential duplicate' })];
    const runtime = runtimeWithReply(reply);
    const result = await deduplicateReportIssues(issues, { runtime });
    expect(result.issues).toEqual(issues);
    expect(result.duplicates.size).toBe(0);
    expect(runtime.generateText).toHaveBeenCalledOnce();
  });

  it('accepts a single complete fenced JSON decision', async () => {
    const winner = finding('one', { severity: 'critical' });
    const duplicate = finding('two', { title: 'Potential duplicate' });
    const runtime = runtimeWithReply('```json\r\n{"duplicatePairs":[1]}\r\n```');
    const result = await deduplicateReportIssues([duplicate, winner], { runtime });
    expect(result.issues).toEqual([winner]);
    expect(result.duplicates).toEqual(new Map([['two', 'one']]));
  });

  it.each(['incomplete', undefined] as const)(
    'keeps both findings when valid JSON has %s provider completion',
    async (completion) => {
      const issues = [finding('one'), finding('two', { title: 'Potential duplicate' })];
      const runtime = runtimeWithPairs([1]);
      const usage = { inputTokens: 15, cachedInputTokens: 3, outputTokens: 6 };
      runtime.generateText.mockResolvedValue({ text: '{"duplicatePairs":[1]}', completion, usage });
      expect(await deduplicateReportIssues(issues, { runtime })).toEqual({
        issues,
        duplicates: new Map(),
        usage,
      });
    }
  );

  describe.each([
    ['SDK', OpenAIResponsesSdkRuntime],
    ['pi-ai', OpenAIResponsesRuntime],
  ] as const)('%s provider-to-merge gate', (_name, Runtime) => {
    const duplicateDecision = '{"duplicatePairs":[1]}';
    const keepDecision = '{"duplicatePairs":[]}';
    const text = (value: string) => ({ type: 'output_text', text: value, annotations: [] });
    const message = (content: unknown[], index = 0, phase = 'final_answer') => ({
      id: `msg_${index}`,
      type: 'message',
      role: 'assistant',
      phase,
      content,
    });
    const added = (index: number, phase = 'final_answer') => ({
      type: 'response.output_item.added',
      output_index: index,
      item: { ...message([], index, phase), status: 'in_progress' },
    });
    const coordinates = (index: number) => ({
      output_index: index,
      content_index: 0,
      item_id: `msg_${index}`,
    });
    const delta = (index: number, value: string) => ({
      type: 'response.output_text.delta',
      ...coordinates(index),
      delta: value,
    });
    const commentary = 'Comparing findings. ';

    it.each([
      {
        name: 'skinny refusal',
        output: [{ id: 'msg_0', content: [{ type: 'refusal', refusal: 'No decision.' }] }],
        merge: false,
      },
      { name: 'conflicting terminal', output: [message([text(keepDecision)])], merge: false },
      { name: 'consistent terminal', output: [message([text(duplicateDecision)])], merge: true },
      {
        name: 'conflicting terminal aggregate with unfinalized commentary',
        output: [],
        aggregate: commentary + keepDecision,
        merge: false,
      },
      {
        name: 'conflicting ID after creation',
        output: [],
        initialEvent: {
          type: 'response.created',
          response: { id: 'resp_a', status: 'in_progress', output: [] },
        },
        terminalId: 'resp_b',
        merge: false,
      },
      {
        name: 'conflicting ID after queueing',
        output: [],
        initialEvent: {
          type: 'response.queued',
          response: { id: 'resp_a', status: 'queued', output: [] },
        },
        terminalId: 'resp_b',
        merge: false,
      },
    ])(
      'keeps findings unless the completed decision is consistent: $name',
      async ({ output, aggregate, initialEvent, terminalId = 'resp', merge }) => {
        const index = aggregate === undefined ? 0 : 1;
        const events = [
          ...(initialEvent ? [initialEvent] : []),
          ...(index === 1 ? [added(0, 'commentary'), delta(0, commentary)] : []),
          added(index),
          delta(index, duplicateDecision),
          {
            type: 'response.output_text.done',
            ...coordinates(index),
            text: duplicateDecision,
          },
          {
            type: 'response.output_item.done',
            output_index: index,
            item: { ...message([text(duplicateDecision)], index), status: 'completed' },
          },
          {
            type: 'response.completed',
            response: {
              id: terminalId,
              status: 'completed',
              output,
              output_text: aggregate,
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          },
        ];
        const fetch = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(
            async () =>
              new globalThis.Response(
                events
                  .map(
                    (event, i) =>
                      `event: ${event.type}\ndata: ${JSON.stringify({ sequence_number: i, ...event })}\n\n`
                  )
                  .join(''),
                { headers: { 'content-type': 'text/event-stream' } }
              )
          );
        try {
          const runtime = new Runtime({
            runtime: 'openai-responses',
            models: { main: 'gpt-5', light: 'gpt-5-mini', validator: 'gpt-5' },
            openai: {
              apiKey: 'test-key',
              source: 'argus',
              baseUrl: 'https://responses.example.invalid/v1',
            },
          });
          const original = finding('original', { severity: 'critical' });
          const peer = finding('peer', { title: 'Potential duplicate' });
          const result = await deduplicateReportIssues([original, peer], { runtime });
          expect(fetch).toHaveBeenCalledOnce();
          expect(result.issues).toEqual(merge ? [original] : [original, peer]);
          expect(result.duplicates).toEqual(merge ? new Map([['peer', 'original']]) : new Map());
        } finally {
          fetch.mockRestore();
        }
      }
    );
  });

  it.each(['failure', 'cancelled'])('keeps potential issues on %s', async (failure) => {
    const issues = [finding('one'), finding('two', { title: 'Potential duplicate' })];
    const runtime = runtimeWithPairs([1]);
    const controller = new AbortController();
    if (failure === 'failure') runtime.generateText.mockRejectedValue(new Error('unavailable'));
    if (failure === 'cancelled') controller.abort();
    const result = await deduplicateReportIssues(issues, { runtime, signal: controller.signal });
    expect(result.issues).toEqual(issues);
    expect(result.duplicates.size).toBe(0);
  });

  it('returns findings on timeout even when the runtime never resolves', async () => {
    vi.useFakeTimers();
    try {
      const runtime = { generateText: vi.fn(() => new Promise<never>(() => {})) };
      const issues = [
        finding('one'),
        finding('two', { title: 'Potential duplicate', source_agent: supplemental }),
      ];
      const pending = deduplicateReportIssues(issues, { runtime });
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await pending).issues).toEqual(issues);
      expect(runtime.generateText).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { file: { path: 'src/input.ts' } },
    { title: [1] },
    { description: { text: 'reported by validator' } },
    { revised_description: { text: 'reported by validator' } },
    { suggestion: null },
    { code_snippet: 2 },
    { rejection_reason: false },
    { severity: 'fatal' },
    { line_start: '20' },
    { final_confidence: NaN },
    { grounding_evidence: null },
    { grounding_evidence: { ...finding('base').grounding_evidence, checked_files: [42] } },
    { grounding_evidence: { ...finding('base').grounding_evidence, checked_symbols: ['emit'] } },
    { grounding_evidence: { ...finding('base').grounding_evidence, reasoning: {} } },
  ])('keeps malformed fields out of both merge passes: %o', async (overrides) => {
    const runtime = runtimeWithPairs([1]);
    const malformed = finding('bad', overrides as Partial<ValidatedIssue>);
    const issues = [finding('good'), malformed];
    expect(await deduplicateReportIssues(issues, { runtime })).toEqual({
      issues,
      duplicates: new Map(),
    });
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  it('retains a null malformed finding while merging valid neighbors', async () => {
    const runtime = runtimeWithPairs([1]);
    const strong = finding('strong', { severity: 'critical' });
    const weak = finding('weak', { title: 'Potential duplicate' });
    const malformed = null as unknown as ValidatedIssue;
    const issues = [weak, malformed, strong];

    expect(await deduplicateReportIssues(issues, { runtime })).toEqual({
      issues: [malformed, strong],
      duplicates: new Map([['weak', 'strong']]),
      usage: { inputTokens: 12, cachedInputTokens: 5, outputTokens: 4 },
    });
  });

  it('retains malformed findings even when valid neighbors are merged', async () => {
    const runtime = runtimeWithPairs([1]);
    const strong = finding('strong', { severity: 'critical' });
    const weak = finding('weak', { title: 'Potential duplicate' });
    const malformed = finding('malformed', { description: {} as string });
    const result = await deduplicateReportIssues([weak, malformed, strong], { runtime });
    expect(result.issues).toEqual([malformed, strong]);
    expect(result.duplicates).toEqual(new Map([['weak', 'strong']]));
  });

  it('does not discard a malformed finding with the same ID as a valid one', async () => {
    const runtime = runtimeWithPairs([1]);
    const winner = finding('winner', { severity: 'critical' });
    const repeatedId = finding('repeated-id');
    const malformed = { ...repeatedId, description: {} as string };
    const issues = [winner, repeatedId, malformed];
    expect(await deduplicateReportIssues(issues, { runtime })).toEqual({
      issues,
      duplicates: new Map(),
    });
    expect(runtime.generateText).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'preserves high risk by keeping the security issue for equal-severity duplicates (reversed: %s)',
    async (reverse) => {
      const runtime = runtimeWithPairs([1]);
      const logic = finding('logic', { final_confidence: 1 });
      const security = finding('security', {
        category: 'security',
        final_confidence: 0.7,
        title: 'Legacy callbacks bypass authorization',
        description: 'The replacement route no longer enforces the saved behavior.',
      });
      const result = await deduplicateReportIssues(
        reverse ? [security, logic] : [logic, security],
        { runtime }
      );
      expect(getCandidates(runtime).pairs).toEqual([[1, security.title, logic.title]]);
      expect(result.issues).toEqual([security]);
      expect(result.duplicates).toEqual(new Map([['logic', 'security']]));
      expect(determineRiskLevel([logic])).toBe('medium');
      expect(determineRiskLevel(result.issues)).toBe('high');
    }
  );

  it.each(['error', 'critical'] as const)(
    'does not erase a security warning or misstate its severity when the matching logic finding is %s',
    async (severity) => {
      const runtime = runtimeWithPairs([1]);
      const security = finding('security', {
        category: 'security',
        severity: 'warning',
        final_confidence: 1,
      });
      const logic = finding('logic', { severity, final_confidence: 0.7 });
      const result = await deduplicateReportIssues([security, logic], { runtime });
      expect(result.issues).toEqual([security, logic]);
      expect(result.duplicates.size).toBe(0);
      expect(runtime.generateText).not.toHaveBeenCalled();
      expect(determineRiskLevel(result.issues)).toBe('high');
    }
  );

  it.each([false, true])(
    'uses confidence and then stable tie breakers for exact duplicates (reversed: %s)',
    async (reverse) => {
      const runtime = runtimeWithPairs([]);
      const winner = finding('a');
      const tied = finding('z');
      const weaker = finding('earlier-id', { final_confidence: 0.8 });
      const issues = [weaker, tied, winner];
      const result = await deduplicateReportIssues(reverse ? issues.reverse() : issues, {
        runtime,
      });
      expect(result.issues).toEqual([winner]);
      expect(result.duplicates).toEqual(
        new Map([
          ['z', 'a'],
          ['earlier-id', 'a'],
        ])
      );
      expect(runtime.generateText).not.toHaveBeenCalled();
    }
  );

  it.each([
    { warningCount: 121, peerSeverity: 'error' },
    { warningCount: 121, peerSeverity: 'warning' },
  ] as const)(
    'prioritizes critical/$peerSeverity over warning-only pairs with $warningCount warnings',
    async ({ warningCount, peerSeverity }) => {
      const runtime = runtimeWithPairs([1]);
      const warnings = Array.from({ length: warningCount }, (_, i) =>
        finding(`warning-${i}`, {
          file: 'other/warnings.ts',
          title: `Almost identical warning ${i}`,
          severity: 'warning',
        })
      );
      const blocker = finding('blocker', { severity: 'critical' });
      const peer = finding('peer', {
        file: 'plugins/components/input/design-time/index.ts',
        title: 'Legacy actions silently disappear on upgrade',
        description: 'The designer no longer persists `pressEnter` metadata in its schema.',
        source_agent: supplemental,
        severity: peerSeverity,
      });
      const result = await deduplicateReportIssues([...warnings, blocker, peer], { runtime });
      const { pairs } = getCandidates(runtime);
      expect(pairs).toHaveLength(5); // One relevant pair, plus four from the crowded warning location.
      expect(pairs[0]).toEqual([1, blocker.title, peer.title]);
      expect(result.issues).toEqual([...warnings, blocker]);
      expect(result.duplicates).toEqual(new Map([['peer', 'blocker']]));
    }
  );

  it('finds an overlapping lower-ranked peer even if the same file has many distant findings', async () => {
    const runtime = runtimeWithPairs([1]);
    const blocker = finding('blocker', { severity: 'critical', line_start: 500, line_end: 502 });
    const peer = finding('peer', {
      severity: 'warning',
      final_confidence: 0.85,
      title: 'Existing action no longer runs',
      line_start: 501,
      line_end: 503,
    });
    const distant = Array.from({ length: 120 }, (_, i) =>
      finding(`distant-${i}`, {
        severity: 'warning',
        title: `Unrelated check ${i}`,
        line_start: i + 1,
        line_end: i + 1,
      })
    );
    const result = await deduplicateReportIssues([...distant, blocker, peer], { runtime });
    expect(getCandidates(runtime).pairs[0]).toEqual([1, blocker.title, peer.title]);
    expect(result.duplicates).toEqual(new Map([['peer', 'blocker']]));
  });

  it('queries actual ranges even when an overlapping peer lies far from a broad finding’s endpoints', async () => {
    const runtime = runtimeWithPairs([1]);
    const blocker = finding('blocker', { severity: 'critical', line_start: 1, line_end: 10_000 });
    const peer = finding('peer', {
      severity: 'warning',
      title: 'Existing action no longer runs',
      line_start: 5_000,
      line_end: 5_000,
    });
    const distant = Array.from({ length: 120 }, (_, i) =>
      finding(`distant-${i}`, {
        title: `Unrelated check ${i}`,
        line_start: 12_000 + i,
        line_end: 12_000 + i,
      })
    );
    const result = await deduplicateReportIssues([...distant, blocker, peer], { runtime });
    expect(getCandidates(runtime).pairs).toEqual([[1, blocker.title, peer.title]]);
    expect(result.duplicates).toEqual(new Map([['peer', 'blocker']]));
  });

  it('keeps cross-file peer eligible when its own anchor fills the local comparison quota', async () => {
    const runtime = runtimeWithPairs([]);
    const blocker = finding('blocker', { severity: 'critical' });
    const peer = finding('peer', {
      file: 'plugins/components/input/design-time/index.ts',
      title: 'Legacy actions silently disappear on upgrade',
      description: 'The designer no longer persists `pressEnter` metadata in its schema.',
      source_agent: supplemental,
    });
    const crowd = Array.from({ length: 4 }, (_, i) =>
      finding(`local-${i}`, {
        title: `Different overlapping defect ${i}`,
        description: `Different cause ${i}`,
      })
    );
    await deduplicateReportIssues([blocker, peer, ...crowd], { runtime });
    expect(getCandidates(runtime).pairs).toContainEqual([5, blocker.title, peer.title]);
  });

  it('does not let one high-scoring blocker location use the entire pair budget', async () => {
    const runtime = runtimeWithPairs([]);
    const crowd = Array.from({ length: 9 }, (_, index) =>
      finding(`crowd-${index}`, {
        file: 'crowded/range.ts',
        title: `Shared overlap terms ${index}`,
      })
    );
    const blocker = finding('origin', { severity: 'critical' });
    const peer = finding('peer', {
      file: 'plugins/components/input/design-time/index.ts',
      title: 'Legacy actions silently disappear on upgrade',
      description: 'The designer no longer persists `pressEnter` metadata in its schema.',
      source_agent: supplemental,
    });
    await deduplicateReportIssues([...crowd, blocker, peer], { runtime });
    const { pairs } = getCandidates(runtime);
    expect(pairs).toHaveLength(5);
    expect(pairs.some(([, keep, drop]) => keep === blocker.title && drop === peer.title)).toBe(
      true
    );
  });

  it('includes distinguishing evidence beyond old per-field limits', async () => {
    const common = 'The asynchronous write may still be pending when the handler returns. '.repeat(
      10
    );
    const repeatedSymbol = { name: 'common', type: 'reference' as const, locations: [] };
    const issues = ['persistDraft', 'publishDraft'].map((name) =>
      finding(name, {
        description: `${common}Await ${name}().`,
        code_snippet: `${' '.repeat(250)}${name}()`,
        grounding_evidence: {
          ...finding('base').grounding_evidence,
          checked_symbols: [
            repeatedSymbol,
            repeatedSymbol,
            repeatedSymbol,
            {
              name,
              type: 'reference',
              locations: ['input.ts:21'],
            },
          ],
        },
      })
    );
    const runtime = runtimeWithPairs([]);
    const result = await deduplicateReportIssues(issues, { runtime });
    expect(result.issues).toEqual(issues);
    const { prompt, pairs } = getCandidates(runtime);
    expect(pairs).toHaveLength(1);
    for (const name of ['persistDraft', 'publishDraft']) {
      expect(prompt).toContain(`Await ${name}().`);
      expect(prompt).toContain(`"name":"${name}"`);
      expect(prompt).toContain(`${' '.repeat(250)}${name}()`);
    }
  });

  it('leaves an oversized pair untouched without crowding out a smaller pair', async () => {
    const runtime = runtimeWithPairs([1]);
    const oversized = finding('oversized', {
      file: 'src/heavy.ts',
      severity: 'critical',
      description: '重要证据'.repeat(6_000),
    });
    const otherOversized = {
      ...oversized,
      id: 'other-oversized',
      title: 'Related critical finding',
    };
    const short = finding('short', { file: 'src/light.ts', title: 'First bounded finding' });
    const otherShort = { ...short, id: 'other-short', title: 'Second bounded finding' };
    const result = await deduplicateReportIssues([oversized, otherOversized, short, otherShort], {
      runtime,
    });
    expect(result.issues).toEqual([oversized, otherOversized, short]);
    expect(getCandidates(runtime).pairs).toEqual([[1, short.title, otherShort.title]]);
  });

  it('bounds the serialized request and omits complete pairs rather than truncating JSON', async () => {
    const runtime = runtimeWithPairs([]);
    const escaped = '\u0000中文字'.repeat(600);
    const issues = Array.from({ length: 32 }, (_, i) => {
      const file = `isolated/${i}/file.ts`;
      return [
        finding(`a-${i}`, { file, title: `A${i}${escaped}`, description: escaped }),
        finding(`b-${i}`, { file, title: `B${i}${escaped}`, description: escaped }),
      ];
    }).flat();
    await deduplicateReportIssues(issues, { runtime });
    const { prompt, pairs } = getCandidates(runtime);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(64_000);
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs.length).toBeLessThan(32);
    expect(pairs.every(([number, keep, drop], i) => number === i + 1 && keep && drop)).toBe(true);
  });

  it('does not merge reports with different validation outcomes', async () => {
    const runtime = runtimeWithPairs([1]);
    const issues = [
      finding('good'),
      finding('pending', { source_agent: supplemental, validation_status: 'pending' }),
    ];
    expect((await deduplicateReportIssues(issues, { runtime })).issues).toEqual(issues);
    expect(runtime.generateText).not.toHaveBeenCalled();
  });
});

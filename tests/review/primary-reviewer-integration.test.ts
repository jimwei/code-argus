import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { RuntimeExecuteOptions, RuntimeExecution } from '../../src/runtime/types.js';
import type { LoadedCustomAgent } from '../../src/review/custom-agents/index.js';
import type { DiffFile } from '../../src/git/parser.js';
import type { ValidatedIssue } from '../../src/review/types.js';
const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  generateText: vi.fn(),
  custom: vi.fn(),
  fix: vi.fn(),
  select: vi.fn(),
  segmented: false,
  validator: vi.fn(),
}));
vi.mock('../../src/runtime/factory.js', () => ({
  createRuntimeFromEnv: () => ({
    kind: 'openai-responses',
    config: { models: { main: 'test' } },
    execute: mocks.execute,
    generateText: mocks.generateText,
  }),
}));
vi.mock('../../src/review/custom-agents/executor.js', () => ({
  executeCustomAgents: mocks.custom,
}));
vi.mock('../../src/review/fix-verifier.js', () => ({ executeFixVerifier: mocks.fix }));
vi.mock('../../src/review/agent-selector.js', () => ({ selectAgents: mocks.select }));
vi.mock('../../src/review/streaming-validator.js', () => ({
  createStreamingValidator: mocks.validator,
}));
vi.mock('../../src/diff/index.js', async (original) => ({
  ...(await original<typeof import('../../src/diff/index.js')>()),
  needsSegmentation: () => mocks.segmented,
  segmentDiff: (files: any[]) => ({
    segments: files.map((file) => ({ name: file.path, files: [file], size: 30 })),
    strategy: 'test',
    reason: 'test',
  }),
  rebuildDiffFromSegment: (segment: any) => `+${segment.files[0].path}`,
}));
import { StreamingReviewOrchestrator } from '../../src/review/streaming-orchestrator.js';

const directories: string[] = [];
const files = ['src/a.ts', 'src/b.ts'].map((path) => ({
  path,
  status: 'modified',
  language: 'typescript',
  category: 'source' as const,
  additions: 1,
  deletions: 0,
  changedLines: [1],
  hunks: [],
  content: '+change',
}));
const context = {
  repoPath: '.',
  diff: { diff: '+change' },
  fileAnalyses: [],
  standards: { source: [] },
  diffFiles: files,
};
const usage = {
  input_tokens_used: 5,
  cached_input_tokens_used: 2,
  output_tokens_used: 1,
  tokens_used: 6,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.segmented = false;
  mocks.execute.mockImplementation(() => ({
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'result',
        status: 'success',
        usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 4 },
      };
    },
    close: async () => {},
  }));
  mocks.custom.mockImplementation(async (agents: any[], _options, callbacks) =>
    agents.map((agent) => {
      callbacks.onAgentStart?.(agent);
      const result = {
        agent_id: agent.id,
        agent_name: agent.name,
        issues: [],
        execution_time_ms: 1,
        ...usage,
      };
      callbacks.onAgentComplete?.(agent, result);
      return result;
    })
  );
  mocks.fix.mockResolvedValue({
    total: 1,
    by_status: { fixed: 1, missed: 0, false_positive: 0 },
    results: [],
    ...usage,
  });
  mocks.validator.mockReturnValue({
    enqueue: vi.fn(),
    flush: async () => ({
      issues: [],
      inputTokensUsed: 0,
      cachedInputTokensUsed: 0,
      outputTokensUsed: 0,
      tokensUsed: 0,
    }),
  });
  mocks.select.mockResolvedValue({
    agents: ['logic-reviewer'],
    reasons: {},
    usedLLM: false,
    confidence: 1,
  });
});
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(options: any = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'argus-integration-'));
  directories.push(dir);
  const primary = join(dir, 'primary.yaml');
  await writeFile(
    primary,
    'name: primary\ndescription: Comprehensive\nprompt: Review all dimensions.\n'
  );
  await writeFile(
    join(dir, 'extra.yaml'),
    'name: extra\ndescription: Supplemental\nprompt: Review API contracts.\ntrigger_mode: rule\ntriggers:\n  files: ["**/*.ts"]\n'
  );
  const orchestrator = new StreamingReviewOrchestrator({
    reviewStrategy: 'single',
    primaryReviewerFile: primary,
    customAgentsDirs: [dir],
    disableCustomAgentLLM: true,
    progressMode: 'silent',
    ...options,
  });
  vi.spyOn(orchestrator as any, 'buildContextByRefs').mockResolvedValue({
    context,
    diffFiles: files,
  });
  vi.spyOn(orchestrator as any, 'attachDependencyContext').mockResolvedValue(undefined);
  return { orchestrator, primary };
}
function review(orchestrator: StreamingReviewOrchestrator) {
  return orchestrator.reviewByRefs({
    repoPath: '.',
    externalDiff: { diffContent: '+change' },
  } as any);
}

it('runs the selected primary once, preserves supplemental matching and validator rules', async () => {
  const { orchestrator } = await fixture();
  const report = await review(orchestrator);
  expect(mocks.select).not.toHaveBeenCalled();
  expect(mocks.execute).toHaveBeenCalledTimes(1);
  expect(mocks.custom.mock.calls[0]![0].map((agent: any) => agent.id)).toEqual(['custom:extra']);
  expect(String(mocks.validator.mock.calls[0]![0].projectRules ?? '')).not.toContain(
    'Review all dimensions.'
  );
  expect(report.metadata.agents_used.sort()).toEqual(['custom:extra', 'custom:primary']);
  expect(report.metadata.review_complete).toBe(true);
  expect(report.metadata.tokens_used).toBe(18);
});

it('keeps format-only data changes out of the fast-mode style finding path', async () => {
  const dataFile = files[0] as unknown as DiffFile;
  const original = {
    path: dataFile.path,
    category: dataFile.category,
    changedLines: dataFile.changedLines,
    content: dataFile.content,
  };
  dataFile.path = 'conf/settings.json';
  dataFile.category = 'data';
  dataFile.changedLines = [2];
  dataFile.content = `diff --git a/conf/settings.json b/conf/settings.json\n@@ -2 +2 @@\n-  "enabled": true\n+    "enabled": true`;
  const responses: string[] = [];
  mocks.execute.mockImplementation((options: RuntimeExecuteOptions) => ({
    async *[Symbol.asyncIterator]() {
      const report = options.tools!.find((tool) => tool.name === 'report_issue')!;
      const result = await report.execute({
        file: dataFile.path,
        line_start: 2,
        line_end: 2,
        severity: 'warning',
        category: 'style',
        title: 'Align the JSON indentation',
        description: 'Use two spaces for indentation.',
        confidence: 0.99,
      });
      responses.push(result.content.map((part) => part.text).join('\n'));
      yield { type: 'result', status: 'success' };
    },
    close: async () => {},
  }));
  try {
    const { orchestrator } = await fixture({ reviewMode: 'fast', skipValidation: true });
    const report = await review(orchestrator);
    expect(responses.join('\n')).toContain('Issue filtered');
    expect(report.issues).toEqual([]);
  } finally {
    Object.assign(dataFile, original);
  }
});

it.each([false, true])(
  'counts a shared primary/supplemental root cause once (segmented: %s)',
  async (segmented) => {
    mocks.segmented = segmented;
    const { orchestrator } = await fixture({ reviewMode: 'fast' });
    const baseIssue: ValidatedIssue = {
      id: 'primary',
      file: 'src/a.ts',
      line_start: 1,
      line_end: 1,
      category: 'logic',
      severity: 'error',
      title: 'Saved Enter action stops firing',
      description: 'The previous event is no longer dispatched.',
      confidence: 0.92,
      source_agent: 'custom:primary',
      validation_status: 'confirmed',
      final_confidence: 0.95,
      grounding_evidence: {
        checked_files: [],
        checked_symbols: [],
        related_context: '',
        reasoning: '',
      },
    };
    const duplicate: ValidatedIssue = {
      ...baseIssue,
      id: 'supplemental',
      title: 'Existing input binding is no longer dispatched on Enter',
      severity: 'warning',
      source_agent: 'custom:extra',
    };
    const queued: ValidatedIssue[] = [];
    const validated = new Map([
      [baseIssue.title, baseIssue],
      [duplicate.title, duplicate],
    ]);
    mocks.validator.mockReturnValue({
      enqueue: (issue: ValidatedIssue) => {
        queued.push(validated.get(issue.title)!);
        return null;
      },
      flush: async () => ({
        issues: queued,
        inputTokensUsed: 0,
        cachedInputTokensUsed: 0,
        outputTokensUsed: 0,
        tokensUsed: 0,
      }),
    });
    mocks.execute.mockImplementation((options: RuntimeExecuteOptions) => ({
      async *[Symbol.asyncIterator]() {
        if (!segmented || String(options.prompt).includes('+src/a.ts')) {
          await options.tools!.find((t) => t.name === 'report_issue')!.execute(baseIssue);
        }
        yield {
          type: 'result',
          status: 'success',
          usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 4 },
        };
      },
      close: async () => {},
    }));
    mocks.custom.mockImplementation(async (agents: LoadedCustomAgent[], options, callbacks) =>
      agents.map((agent) => {
        callbacks.onAgentStart?.(agent);
        const issues = !segmented || options.diffContent.includes('+src/a.ts') ? [duplicate] : [];
        issues.forEach((issue) => callbacks.onIssueDiscovered(issue));
        const result = {
          agent_id: agent.id,
          agent_name: agent.name,
          issues,
          execution_time_ms: 1,
          ...usage,
        };
        callbacks.onAgentComplete?.(agent, result);
        return result;
      })
    );
    mocks.generateText.mockResolvedValue({
      text: JSON.stringify({ duplicatePairs: [1] }),
      completion: 'complete',
      usage: { inputTokens: 20, cachedInputTokens: 7, outputTokens: 3 },
    });

    const report = await review(orchestrator);
    expect(queued.map((issue) => issue.id).sort()).toEqual(['primary', 'supplemental']);
    expect(mocks.generateText).toHaveBeenCalledOnce();
    expect(report.issues.map((issue) => issue.id)).toEqual(['primary']);
    expect(report.metrics).toMatchObject({
      total_scanned: 2,
      confirmed: 1,
      deduplicated: 1,
      rejected: 0,
      by_severity: { error: 1, warning: 0 },
    });
    expect(report.metadata.tokens_used).toBe((segmented ? 36 : 18) + 23);
    expect(report.metadata.cached_input_tokens_used).toBe((segmented ? 12 : 6) + 7);
  }
);

it.each([false, true])(
  'keeps a diff-commentable duplicate anchor in normal mode (segmented: %s)',
  async (segmented) => {
    mocks.segmented = segmented;
    const changedFile = files[0]!;
    const originalPath = changedFile.path;
    const originalChangedLines = changedFile.changedLines;
    changedFile.path = 'plugins/components/input/runtime/index.tsx';
    changedFile.changedLines = [20];
    const inDiff = {
      id: 'diff-anchor',
      file: changedFile.path,
      line_start: 20,
      line_end: 22,
      category: 'logic',
      severity: 'error',
      title: 'Enter no longer dispatches saved input actions',
      description: 'Removing the shared event prevents registered handlers from running.',
      confidence: 0.9,
      source_agent: 'custom:primary',
      validation_status: 'confirmed',
      grounding_evidence: {
        checked_files: [],
        checked_symbols: [],
        related_context: '',
        reasoning: '',
      },
      final_confidence: 0.9,
    } satisfies ValidatedIssue;
    const outsideDiff = {
      ...inDiff,
      id: 'outside-diff',
      file: 'plugins/components/input/runtime/TextAreaWrapper.tsx',
      title: 'Saved input actions stop firing after Enter',
      description: 'The removed event dispatch prevents registered handlers from running.',
      source_agent: 'custom:extra',
      final_confidence: 0.99,
    } satisfies ValidatedIssue;
    const queued: ValidatedIssue[] = [];
    mocks.validator.mockReturnValue({
      enqueue: (issue: ValidatedIssue) => {
        queued.push(issue.title === inDiff.title ? inDiff : outsideDiff);
        return null;
      },
      flush: async () => ({
        issues: queued,
        inputTokensUsed: 0,
        cachedInputTokensUsed: 0,
        outputTokensUsed: 0,
        tokensUsed: 0,
      }),
    });
    mocks.execute.mockImplementation((options: RuntimeExecuteOptions) => ({
      async *[Symbol.asyncIterator]() {
        if (!segmented || String(options.prompt).includes(`+${changedFile.path}`)) {
          await options.tools!.find((tool) => tool.name === 'report_issue')!.execute(inDiff);
        }
        yield { type: 'result', status: 'success', usage: { inputTokens: 1, outputTokens: 1 } };
      },
      close: async () => {},
    }));
    let customSegment = 0;
    mocks.custom.mockImplementation(async (agents: LoadedCustomAgent[], _options, callbacks) =>
      agents.map((agent) => {
        callbacks.onAgentStart?.(agent);
        const currentSegment = customSegment++;
        const issues = !segmented || currentSegment === 0 ? [outsideDiff] : [];
        issues.forEach((issue) => callbacks.onIssueDiscovered(issue));
        const result = {
          agent_id: agent.id,
          agent_name: agent.name,
          issues,
          execution_time_ms: 1,
          ...usage,
        };
        callbacks.onAgentComplete?.(agent, result);
        return result;
      })
    );
    mocks.generateText.mockResolvedValue({
      text: JSON.stringify({ duplicatePairs: [1] }),
      completion: 'complete',
      usage: { inputTokens: 3, outputTokens: 1 },
    });

    try {
      const { orchestrator } = await fixture({ reviewMode: 'normal' });
      const report = await review(orchestrator);
      expect(mocks.execute).toHaveBeenCalled();
      expect(queued.map((issue) => issue.title).sort()).toEqual(
        [inDiff.title, outsideDiff.title].sort()
      );
      expect(mocks.generateText).toHaveBeenCalledOnce();
      const prompt = mocks.generateText.mock.calls[0]![0].prompt;
      const promptLines = prompt.split('\n');
      const details = JSON.parse(promptLines.at(-2)!.slice('Findings: '.length));
      const [[, keep]] = JSON.parse(
        promptLines.at(-1)!.slice('Pairs (number, keep ID, possible duplicate ID): '.length)
      );
      expect(details.find((detail: { id: number }) => detail.id === keep)?.file).toBe(
        changedFile.path
      );
      expect(report.issues).toHaveLength(1);
      expect(report.issues[0]?.id).toBe('diff-anchor');
      expect(report.issues[0]?.file).toBe(changedFile.path);
      expect(report.metrics).toMatchObject({ total_scanned: 2, confirmed: 1, deduplicated: 1 });
    } finally {
      changedFile.path = originalPath;
      changedFile.changedLines = originalChangedLines;
      mocks.segmented = false;
    }
  }
);

it.each([
  { id: 'outside-critical', category: 'logic' as const, severity: 'critical' as const },
  { id: 'outside-security', category: 'security' as const, severity: 'error' as const },
])(
  'keeps a higher-priority $id outside the diff alongside the diff anchor',
  async ({ id, category, severity }) => {
    const changedFile = files[0]!;
    const originalPath = changedFile.path;
    const originalChangedLines = changedFile.changedLines;
    changedFile.path = 'plugins/components/input/runtime/index.tsx';
    changedFile.changedLines = [20];
    const inDiff: ValidatedIssue = {
      id: 'diff-error',
      file: changedFile.path,
      line_start: 20,
      line_end: 22,
      category: 'logic',
      severity: 'error',
      title: 'Enter no longer dispatches saved input actions',
      description: 'Removing the shared event prevents registered handlers from running.',
      confidence: 0.95,
      final_confidence: 0.95,
      validation_status: 'confirmed',
      source_agent: 'custom:primary',
      grounding_evidence: {
        checked_files: [],
        checked_symbols: [],
        related_context: '',
        reasoning: '',
      },
    };
    const outside: ValidatedIssue = {
      ...inDiff,
      id,
      file: 'plugins/components/input/runtime/TextAreaWrapper.tsx',
      category,
      severity,
      source_agent: 'custom:extra',
    };
    const issues = [inDiff, outside];
    mocks.validator.mockReturnValue({
      enqueue: vi.fn(),
      flush: async () => ({
        issues,
        inputTokensUsed: 0,
        cachedInputTokensUsed: 0,
        outputTokensUsed: 0,
        tokensUsed: 0,
      }),
    });
    mocks.execute.mockImplementation((options: RuntimeExecuteOptions) => ({
      async *[Symbol.asyncIterator]() {
        if (String(options.prompt).includes(`+${changedFile.path}`)) {
          await options.tools!.find((tool) => tool.name === 'report_issue')!.execute(inDiff);
        }
        yield { type: 'result', status: 'success' };
      },
      close: async () => {},
    }));
    mocks.custom.mockImplementation(async (agents: LoadedCustomAgent[], _options, callbacks) =>
      agents.map((agent) => {
        callbacks.onAgentStart?.(agent);
        callbacks.onIssueDiscovered(outside);
        const result = {
          agent_id: agent.id,
          agent_name: agent.name,
          issues: [outside],
          execution_time_ms: 1,
          ...usage,
        };
        callbacks.onAgentComplete?.(agent, result);
        return result;
      })
    );
    mocks.generateText.mockResolvedValue({
      text: JSON.stringify({ duplicatePairs: [1] }),
      completion: 'complete',
    });

    try {
      const { orchestrator } = await fixture({ reviewMode: 'normal' });
      const report = await review(orchestrator);
      expect(mocks.generateText).not.toHaveBeenCalled();
      expect(report.issues).toHaveLength(2);
      expect(report.issues.map((issue) => issue.id)).toEqual(
        expect.arrayContaining([inDiff.id, id])
      );
    } finally {
      changedFile.path = originalPath;
      changedFile.changedLines = originalChangedLines;
    }
  }
);

it('keeps a confirmed correction when an earlier report from the same reviewer is rejected', async () => {
  const { orchestrator } = await fixture({ reviewMode: 'fast' });
  const submitted: Array<Pick<ValidatedIssue, 'category' | 'severity' | 'confidence'>> = [];
  const confirmed: ValidatedIssue[] = [];
  mocks.validator.mockReturnValue({
    enqueue: (issue: ValidatedIssue) => {
      submitted.push(issue);
      const isConfirmed = issue.category === 'logic';
      const validated: ValidatedIssue = {
        ...issue,
        validation_status: isConfirmed ? 'confirmed' : 'rejected',
        final_confidence: isConfirmed ? issue.confidence : 0,
        grounding_evidence: {
          checked_files: [],
          checked_symbols: [],
          related_context: '',
          reasoning: '',
        },
      };
      if (!isConfirmed) return validated;
      confirmed.push(validated);
      return null;
    },
    flush: async () => ({
      issues: confirmed,
      inputTokensUsed: 0,
      cachedInputTokensUsed: 0,
      outputTokensUsed: 0,
      tokensUsed: 0,
    }),
  });
  mocks.execute.mockImplementation((options: RuntimeExecuteOptions) => ({
    async *[Symbol.asyncIterator]() {
      const tool = options.tools!.find((t) => t.name === 'report_issue')!;
      const finding = {
        file: 'src/a.ts',
        line_start: 1,
        line_end: 1,
        severity: 'error',
        description: 'The Enter handler never calls submit.',
      };
      await tool.execute({
        ...finding,
        category: 'style',
        title: 'Inconsistent keyboard behavior',
        confidence: 0.7,
      });
      await tool.execute({
        ...finding,
        category: 'logic',
        title: 'Keyboard users cannot submit',
        confidence: 0.98,
      });
      yield { type: 'result', status: 'success' };
    },
    close: async () => {},
  }));

  const report = await review(orchestrator);
  expect(submitted).toMatchObject([
    { category: 'style', severity: 'warning', confidence: 0.7 },
    { category: 'logic', severity: 'error', confidence: 0.98 },
  ]);
  expect(report.issues).toMatchObject([{ category: 'logic', severity: 'error' }]);
  expect(report.metrics).toMatchObject({ total_scanned: 2, confirmed: 1, rejected: 1 });
  expect(mocks.generateText).not.toHaveBeenCalled();
});

it('does not report text-only deletions as complete when the reviewer fails', async () => {
  const { orchestrator } = await fixture({ skipValidation: true });
  vi.mocked((orchestrator as any).buildContextByRefs).mockResolvedValue({
    context: { ...context, diff: { diff: '' }, diffFiles: [], deletedFiles: ['src/auth.ts'] },
    diffFiles: [],
  });
  mocks.execute.mockImplementation(() => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'result', status: 'error', error: 'Deletion inspection unavailable' };
    },
    close: async () => {},
  }));
  await expect(review(orchestrator)).rejects.toThrow('Deletion inspection unavailable');
});

it('keeps multi selection and custom triggers compatible when a primary path is configured', async () => {
  const { orchestrator, primary } = await fixture({
    reviewStrategy: 'multi',
    skipValidation: true,
  });
  // An ordinary triggered custom definition must not be suppressed in multi mode.
  await writeFile(
    primary,
    'name: primary\ndescription: Ordinary custom\nprompt: Review.\ntrigger_mode: rule\ntriggers:\n  files: ["**/*.ts"]\n'
  );
  const report = await review(orchestrator);
  expect(mocks.select).toHaveBeenCalledOnce();
  expect(mocks.custom.mock.calls[0]![0]).toHaveLength(2);
  expect(report.metadata.primary_reviewer).toBeUndefined();
  expect(report.metadata.agents_used).toContain('logic-reviewer');
});

it('runs supplemental reviewers per segment and fix verification once for the whole PR', async () => {
  mocks.segmented = true;
  const { orchestrator } = await fixture({ previousReviewData: { issues: [{ id: 'old' }] } });
  const report = await review(orchestrator);
  expect(mocks.execute).toHaveBeenCalledTimes(2);
  expect(mocks.custom).toHaveBeenCalledTimes(2);
  expect(mocks.fix).toHaveBeenCalledOnce();
  expect(mocks.fix.mock.calls[0]![0].diffContent).toBe('+change');
  expect(report.metadata.tokens_used).toBe(42);
  expect(report.metadata.agents_used.sort()).toEqual(['custom:extra', 'custom:primary']);
  expect(report.fix_verification).toBeDefined();
});

it('re-evaluates custom agent triggers per segment', async () => {
  mocks.segmented = true;
  const { orchestrator, primary } = await fixture();
  await writeFile(
    join(dirname(primary), 'b-only.yaml'),
    'name: b-only\ndescription: B files only\nprompt: Review b.\ntrigger_mode: rule\ntriggers:\n  files: ["**/b.ts"]\n'
  );
  await review(orchestrator);
  const agentIdsBySegment = mocks.custom.mock.calls.map((call: any[]) =>
    (call[0] as any[]).map((agent) => agent.id)
  );
  expect(agentIdsBySegment).toHaveLength(2);
  expect(agentIdsBySegment.filter((ids) => ids.includes('custom:b-only'))).toHaveLength(1);
});

it('marks a failed segment incomplete and retains successful usage and partial findings', async () => {
  mocks.segmented = true;
  const { orchestrator } = await fixture({ skipValidation: true });
  const run = vi.spyOn(orchestrator as any, 'runAgentsWithStreaming');
  run.mockImplementation(async (segmentContext: any) => {
    if (segmentContext.diff.diff.includes('a.ts')) throw new Error('missing segment evidence');
    return {
      checklists: [],
      tokens: 12,
      inputTokensUsed: 10,
      cachedInputTokensUsed: 4,
      outputTokensUsed: 2,
    };
  });
  const report = await review(orchestrator);
  expect(report.metadata.review_complete).toBe(false);
  expect(report.metadata.incomplete_reasons?.join(' ')).toContain('a.ts');
  expect(report.metadata.tokens_used).toBe(24);
  expect(report.metrics.files_reviewed).toBe(1);
});

it('resets execution completeness between repeated reviews on the same orchestrator', async () => {
  const { orchestrator } = await fixture({ skipValidation: true, ignoreCoverageWarnings: false });
  const incompleteExecution = (options: RuntimeExecuteOptions): RuntimeExecution => ({
    async *[Symbol.asyncIterator]() {
      const tool = options.tools?.find((tool) => tool.name === 'report_incomplete');
      if (!tool) throw new Error('Missing report_incomplete tool');
      await tool.execute({ reason: 'Missing evidence' });
      yield { type: 'result', status: 'success' };
    },
    close: async () => {},
  });
  mocks.execute.mockImplementationOnce(incompleteExecution);
  const partial = await review(orchestrator);
  expect(partial.metadata.review_complete).toBe(false);
  expect(partial.metadata.incomplete_reasons?.join(' ')).toContain('Missing evidence');
  expect((await review(orchestrator)).metadata.review_complete).toBe(true);
});

it.each(['refs', 'legacy', 'segmented'] as const)(
  'returns an incomplete zero-finding report without retrying missing evidence through %s',
  async (entry) => {
    mocks.segmented = entry === 'segmented';
    const { orchestrator } = await fixture({
      ignoreCoverageWarnings: false,
      skipValidation: true,
      local: true,
      customAgentsDirs: [],
    });
    // Inject the parsed diff fixture to isolate execution-state transitions from Git setup.
    const contextBuilder = orchestrator as unknown as { buildContext(): Promise<unknown> };
    vi.spyOn(contextBuilder, 'buildContext').mockResolvedValue({ context, diffFiles: files });
    mocks.execute.mockImplementation(
      (options: RuntimeExecuteOptions): RuntimeExecution => ({
        async *[Symbol.asyncIterator]() {
          const tool = options.tools?.find((tool) => tool.name === 'report_incomplete');
          if (!tool) throw new Error('Missing report_incomplete tool');
          await tool.execute({ reason: 'ActiveReports rendering is unavailable' });
          yield { type: 'result', status: 'success', usage: { inputTokens: 10, outputTokens: 2 } };
        },
        close: async () => {},
      })
    );
    const report =
      entry === 'legacy'
        ? await orchestrator.review({
            repoPath: '.',
            sourceBranch: 'feature',
            targetBranch: 'main',
          })
        : await review(orchestrator);
    expect(report.issues).toEqual([]);
    expect(report.metadata.review_complete).toBe(false);
    expect(report.metadata.incomplete_reasons?.join(' ')).toContain(
      'ActiveReports rendering is unavailable'
    );
    expect(mocks.execute).toHaveBeenCalledTimes(entry === 'segmented' ? 2 : 1);
    expect(report.metadata.tokens_used).toBe(entry === 'segmented' ? 24 : 12);
  }
);

it('retains confirmed findings alongside a successful reviewer coverage warning', async () => {
  const { orchestrator } = await fixture({
    skipValidation: true,
    customAgentsDirs: [],
    ignoreCoverageWarnings: false,
  });
  mocks.execute.mockImplementation(
    (options: RuntimeExecuteOptions): RuntimeExecution => ({
      async *[Symbol.asyncIterator]() {
        const issueTool = options.tools?.find((tool) => tool.name === 'report_issue');
        const incompleteTool = options.tools?.find((tool) => tool.name === 'report_incomplete');
        if (!issueTool || !incompleteTool) throw new Error('Missing reviewer tools');
        await issueTool.execute({
          file: 'src/a.ts',
          line_start: 1,
          line_end: 1,
          category: 'security',
          severity: 'error',
          title: 'Missing permission check',
          description: 'The mutation allows another user account to be updated.',
          confidence: 0.95,
        });
        await incompleteTool.execute({ reason: 'A separate visual change cannot be rendered' });
        yield { type: 'result', status: 'success', usage: { inputTokens: 10, outputTokens: 2 } };
      },
      close: async () => {},
    })
  );
  const report = await review(orchestrator);
  expect(report.issues).toMatchObject([{ file: 'src/a.ts', title: 'Missing permission check' }]);
  expect(report.metadata.review_complete).toBe(false);
  expect(report.metadata.incomplete_reasons?.join(' ')).toContain(
    'A separate visual change cannot be rendered'
  );
  expect(report.metadata.tokens_used).toBe(12);
});

it.each([
  ['multi', 'refs'],
  ['single', 'refs'],
  ['single', 'legacy'],
  ['single', 'segmented'],
] as const)(
  'ignores explicit coverage gaps but keeps warning findings in %s/%s',
  async (strategy, entry) => {
    mocks.segmented = entry === 'segmented';
    const { orchestrator } = await fixture({
      reviewStrategy: strategy,
      ignoreCoverageWarnings: true,
      skipValidation: true,
      local: true,
      customAgentsDirs: [],
    });
    vi.spyOn(orchestrator as any, 'buildContext').mockResolvedValue({ context, diffFiles: files });
    const warn = vi.spyOn((orchestrator as any).progress, 'warn');
    mocks.execute.mockImplementation(
      (options: RuntimeExecuteOptions): RuntimeExecution => ({
        async *[Symbol.asyncIterator]() {
          expect(options.prompt).toContain('Ignoring coverage warnings is ENABLED');
          const issue = options.tools!.find((tool) => tool.name === 'report_issue')!;
          const gap = options.tools!.find((tool) => tool.name === 'report_incomplete')!;
          if (!String(options.prompt).includes('+src/b.ts'))
            await issue.execute({
              file: 'src/a.ts',
              line_start: 1,
              line_end: 1,
              category: 'logic',
              severity: 'warning',
              title: 'Changed code loses a supplied value',
              description:
                'The changed code drops the supplied value before invoking the dependency.',
              confidence: 0.95,
            });
          await gap.execute({
            reason: 'Caller source unavailable',
          });
          await gap.execute({
            reason: 'Visual change cannot be rendered',
          });
          yield { type: 'result', status: 'success', usage: { inputTokens: 10, outputTokens: 2 } };
        },
        close: async () => {},
      })
    );
    const report =
      entry === 'legacy'
        ? await orchestrator.review({
            repoPath: '.',
            sourceBranch: 'feature',
            targetBranch: 'main',
          })
        : await review(orchestrator);
    expect(report.metadata.review_complete).toBe(true);
    expect(report.metadata.incomplete_reasons).toEqual([]);
    expect(report.issues).toMatchObject([
      { severity: 'warning', title: 'Changed code loses a supplied value' },
    ]);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('source unavailable');
  }
);

it.each([false, true])(
  'handles all explicit coverage reasons (ignore=%s)',
  async (ignoreCoverageWarnings) => {
    const { orchestrator } = await fixture({
      ignoreCoverageWarnings,
      skipValidation: true,
      customAgentsDirs: [],
    });
    mocks.execute.mockImplementation(
      (options: RuntimeExecuteOptions): RuntimeExecution => ({
        async *[Symbol.asyncIterator]() {
          const gap = options.tools!.find((tool) => tool.name === 'report_incomplete')!;
          await gap.execute({ reason: 'Required local evidence missing' });
          await gap.execute({ reason: 'Visual changes cannot be rendered' });
          await gap.execute({
            reason: 'Caller source unavailable',
          });
          yield { type: 'result', status: 'success' };
        },
        close: async () => {},
      })
    );
    const report = await review(orchestrator);
    expect(report.metadata.review_complete).toBe(ignoreCoverageWarnings);
    expect(report.metadata.incomplete_reasons).toHaveLength(ignoreCoverageWarnings ? 0 : 3);
    if (!ignoreCoverageWarnings) {
      expect(report.metadata.incomplete_reasons?.join(' ')).toContain(
        'Required local evidence missing'
      );
      expect(report.metadata.incomplete_reasons?.join(' ')).toContain(
        'Visual changes cannot be rendered'
      );
      expect(report.metadata.incomplete_reasons?.join(' ')).toContain('Caller source unavailable');
    }
  }
);

it.each([undefined, '', ' '])(
  'defaults env %j to ignoring coverage warnings and permits API false',
  async (envValue) => {
    vi.stubEnv('ARGUS_IGNORE_COVERAGE_WARNINGS', envValue);
    try {
      mocks.execute.mockImplementation(
        (options: RuntimeExecuteOptions): RuntimeExecution => ({
          async *[Symbol.asyncIterator]() {
            await options
              .tools!.find((tool) => tool.name === 'report_incomplete')!
              .execute({ reason: 'Missing visual evidence' });
            yield { type: 'result', status: 'success' };
          },
          close: async () => {},
        })
      );
      const enabled = await fixture({ skipValidation: true, customAgentsDirs: [] });
      const disabled = await fixture({
        skipValidation: true,
        customAgentsDirs: [],
        ignoreCoverageWarnings: false,
      });
      expect((await review(enabled.orchestrator)).metadata.review_complete).toBe(true);
      const report = await review(disabled.orchestrator);
      expect(report.metadata.review_complete).toBe(false);
      expect(report.metadata.incomplete_reasons?.join(' ')).toContain('Missing visual evidence');
    } finally {
      vi.unstubAllEnvs();
    }
  }
);

it('captures env once, allows explicit false, and passes the policy to supplemental reviewers', async () => {
  vi.stubEnv('ARGUS_IGNORE_COVERAGE_WARNINGS', 'true');
  try {
    const enabled = await fixture({ skipValidation: true });
    const disabled = await fixture({ skipValidation: true, ignoreCoverageWarnings: false });
    vi.stubEnv('ARGUS_IGNORE_COVERAGE_WARNINGS', 'false');
    mocks.execute.mockImplementation(
      (options: RuntimeExecuteOptions): RuntimeExecution => ({
        async *[Symbol.asyncIterator]() {
          const gap = options.tools!.find((tool) => tool.name === 'report_incomplete')!;
          await gap.execute({
            reason: 'Library unavailable',
          });
          yield { type: 'result', status: 'success' };
        },
        close: async () => {},
      })
    );
    expect((await review(enabled.orchestrator)).metadata.review_complete).toBe(true);
    expect(mocks.custom.mock.calls.at(-1)![1].ignoreCoverageWarnings).toBe(true);
    expect((await review(disabled.orchestrator)).metadata.review_complete).toBe(false);
    expect(mocks.custom.mock.calls.at(-1)![1].ignoreCoverageWarnings).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('includes supplemental coverage gaps in metadata and warning progress', async () => {
  const { orchestrator } = await fixture({
    skipValidation: true,
    ignoreCoverageWarnings: false,
  });
  const warn = vi.spyOn((orchestrator as any).progress, 'warn');
  mocks.custom.mockImplementation(async (agents: any[], _options, callbacks) =>
    agents.map((agent) => {
      const result = {
        agent_id: agent.id,
        agent_name: agent.name,
        issues: [],
        execution_time_ms: 1,
        ...usage,
        coverage_warnings: ['Missing local evidence'],
      };
      callbacks.onAgentComplete(agent, result);
      return result;
    })
  );
  const report = await review(orchestrator);
  expect(report.metadata.review_complete).toBe(false);
  expect(report.metadata.incomplete_reasons?.join(' ')).toContain(
    'custom:extra: Missing local evidence'
  );
  expect(warn).toHaveBeenCalledWith('custom:extra: Missing local evidence');
});

it.each(['error', 'network', 'missing-terminal', 'cancelled'] as const)(
  'does not hide a real %s after an explicit coverage warning',
  async (outcome) => {
    const { orchestrator } = await fixture({
      skipValidation: true,
      customAgentsDirs: [],
      ignoreCoverageWarnings: true,
    });
    mocks.execute.mockImplementation(
      (options: RuntimeExecuteOptions): RuntimeExecution => ({
        async *[Symbol.asyncIterator]() {
          const tool = options.tools?.find((tool) => tool.name === 'report_incomplete');
          if (!tool) throw new Error('Missing report_incomplete tool');
          await tool.execute({
            reason: 'Missing visual evidence',
          });
          if (outcome === 'missing-terminal') return;
          if (outcome === 'cancelled')
            throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
          yield {
            type: 'result',
            status: 'error',
            error:
              outcome === 'network' ? 'Network transport disconnected' : 'HTTP 401 Invalid API key',
          };
        },
        close: async () => {},
      })
    );
    await expect(review(orchestrator)).rejects.toThrow(
      outcome === 'error'
        ? /HTTP 401/
        : outcome === 'network'
          ? /Network transport/
          : outcome === 'cancelled'
            ? /Cancelled/
            : /terminal result/
    );
    expect(mocks.execute).toHaveBeenCalledTimes(outcome === 'cancelled' ? 1 : 2);
  }
);

it.each(['refs', 'legacy'])(
  'preserves partial findings and known usage after exhausted failures through %s',
  async (entry) => {
    const { orchestrator } = await fixture({
      skipValidation: true,
      local: true,
      customAgentsDirs: [],
    });
    vi.spyOn(orchestrator as any, 'buildContext').mockResolvedValue({ context, diffFiles: files });
    let attempt = 0;
    mocks.execute.mockImplementation((options) => ({
      async *[Symbol.asyncIterator]() {
        if (++attempt === 1)
          await options.tools
            .find((tool: any) => tool.name === 'report_issue')
            .execute({
              file: 'src/a.ts',
              line_start: 1,
              line_end: 1,
              category: 'security',
              severity: 'error',
              title: 'Missing permission check',
              description: 'The mutation allows another user account to be updated.',
              confidence: 0.95,
            });
        yield {
          type: 'result',
          status: 'error',
          error: 'Provider stream failed',
          usage: { inputTokens: 10, outputTokens: 2 },
        };
      },
      close: async () => {},
    }));
    const result =
      entry === 'refs'
        ? await review(orchestrator)
        : await orchestrator.review({
            repoPath: '.',
            sourceBranch: 'feature',
            targetBranch: 'main',
          } as any);
    expect(attempt).toBe(2);
    expect(result.issues).toHaveLength(1);
    expect(result.metadata.review_complete).toBe(false);
    expect(result.metadata.incomplete_reasons?.join(' ')).toContain('Provider stream failed');
    expect(result.metadata.tokens_used).toBe(24);
  }
);

it.each(['cancelled', 'unterminated'])(
  'preserves partial findings from a %s primary stream',
  async (outcome) => {
    const { orchestrator } = await fixture({ skipValidation: true, customAgentsDirs: [] });
    let attempt = 0;
    mocks.execute.mockImplementation((options) => ({
      // eslint-disable-next-line require-yield -- mock stream intentionally emits no events
      async *[Symbol.asyncIterator]() {
        if (++attempt === 1)
          await options.tools
            .find((tool: any) => tool.name === 'report_issue')
            .execute({
              file: 'src/a.ts',
              line_start: 1,
              line_end: 1,
              category: 'logic',
              severity: 'error',
              title: 'Lost update',
              description: 'The updated transaction overwrites a newer value.',
              confidence: 0.95,
            });
        if (outcome === 'cancelled')
          throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      },
      close: async () => {},
    }));
    const result = await review(orchestrator);
    expect(result.issues).toHaveLength(1);
    expect(result.metadata.review_complete).toBe(false);
    expect(attempt).toBe(outcome === 'cancelled' ? 1 : 2);
  }
);

it('passes validation tuning to the streaming validator', async () => {
  const { orchestrator } = await fixture({
    validationRounds: 1,
    validationMaxTurns: 15,
    validationReadLimit: 400,
  });
  await review(orchestrator);
  expect(mocks.validator).toHaveBeenCalledWith(
    expect.objectContaining({ maxChallengeRounds: 1, maxTurns: 15, readLimit: 400 })
  );
});

it('reads validation tuning from ARGUS_VALIDATION_* when options are absent', async () => {
  process.env.ARGUS_VALIDATION_ROUNDS = '1';
  process.env.ARGUS_VALIDATION_MAX_TURNS = '15';
  try {
    const { orchestrator } = await fixture();
    await review(orchestrator);
    expect(mocks.validator).toHaveBeenCalledWith(
      expect.objectContaining({ maxChallengeRounds: 1, maxTurns: 15 })
    );
  } finally {
    delete process.env.ARGUS_VALIDATION_ROUNDS;
    delete process.env.ARGUS_VALIDATION_MAX_TURNS;
  }
});

it('marks the review incomplete when a validator session was cut short', async () => {
  mocks.validator.mockReturnValue({
    enqueue: vi.fn(),
    flush: async () => ({
      issues: [],
      inputTokensUsed: 0,
      cachedInputTokensUsed: 0,
      outputTokensUsed: 0,
      tokensUsed: 0,
      incompleteReasons: [
        'Validation turn budget exhausted (15 turns): "Missing guard" (src/a.ts:1) was left unvalidated',
      ],
    }),
  });
  const { orchestrator } = await fixture({ ignoreCoverageWarnings: true });
  const report = await review(orchestrator);
  expect(report.metadata.review_complete).toBe(false);
  expect(report.metadata.incomplete_reasons?.join(' ')).toContain('turn budget exhausted');
});

it.each(['refs', 'legacy', 'segmented'])(
  'propagates exhausted fix verification through %s without claiming completion',
  async (entry) => {
    mocks.segmented = entry === 'segmented';
    const abortController = new AbortController();
    mocks.fix.mockResolvedValue({
      ...usage,
      results: [],
      by_status: { fixed: 0, missed: 0, false_positive: 0, uncertain: 0, obsolete: 0 },
      incomplete: true,
      incomplete_reasons: ['fix-verifier: HTTP 503 retry budget exhausted'],
    });
    const { orchestrator } = await fixture({
      local: true,
      abortController,
      ignoreCoverageWarnings: true,
      previousReviewData: { issues: [{ id: 'previous-1' }] },
    });
    vi.spyOn(orchestrator as any, 'buildContext').mockResolvedValue({ context, diffFiles: files });
    const report =
      entry === 'legacy'
        ? await orchestrator.review({
            repoPath: '.',
            sourceBranch: 'feature',
            targetBranch: 'main',
          } as any)
        : await review(orchestrator);
    expect(report.metadata.review_complete).toBe(false);
    expect(report.metadata.incomplete_reasons?.join(' ')).toContain(
      'HTTP 503 retry budget exhausted'
    );
    expect(report.fix_verification?.incomplete).toBe(true);
    expect(mocks.fix).toHaveBeenCalledOnce();
    expect(mocks.fix).toHaveBeenCalledWith(expect.objectContaining({ abortController }));
    expect(mocks.validator).toHaveBeenCalledWith(expect.objectContaining({ abortController }));
  }
);

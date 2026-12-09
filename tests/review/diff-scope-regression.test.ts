import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RawIssue, ReviewContext, ReviewProgressEvent } from '../../src/review/types.js';
import type { AgentRuntime, RuntimeEvent } from '../../src/runtime/types.js';
import { StreamingReviewOrchestrator } from '../../src/review/streaming-orchestrator.js';
import { IssueAttribution, ReviewChanges } from '../../src/review/pr-attribution.js';

const { makeRuntime } = vi.hoisted(() => ({ makeRuntime: vi.fn() }));
vi.mock('../../src/runtime/factory.js', () => ({ createRuntimeFromEnv: makeRuntime }));

let repo: string;
let base: string;
let previous: string;
let head: string;
let target: string;
const oldRatio = [
  'export function oldRatio(count: number) {',
  '  console.log("ratio");',
  '  return 100 / count;',
  '}',
  '',
].join('\n');
const newRatio = oldRatio.replace('"ratio"', '"ratio requested"');
const symptom = 'export const fee = (quantity: number) => 100 / quantity;\n';
const guarded =
  'import { fee as p } from "./unit";\nexport function receipt(quantity: number) {\n  if (quantity === 0) return 0;\n  return p(quantity);\n}\n';
const readPrice = 'export function displayPrice(price: number) {\n  return price;\n}\n';
const stable = 'export const dailyLimit = 8;\n';

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(label: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
  git('add', '.');
  git('commit', '-qm', label);
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'argus-pr-attribution-'));
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  base = commit('base', {
    'old.ts': oldRatio,
    'price.ts': readPrice,
    'unit.ts': symptom,
    'caller.ts': guarded,
    'limit.ts': stable,
    'truncated.ts': `export const marker = 1;\n${'x'.repeat(9000)}\nexport const preExisting = true;\n`,
  });
  git('switch', '-qc', 'pr');
  previous = commit('earlier review', { 'limit.ts': 'export const dailyLimit = 0;\n' });
  head = commit('current PR', {
    'old.ts': newRatio,
    'price.ts': readPrice.replace('return price;', 'return price * 2;'),
    'caller.ts': guarded.replace('  if (quantity === 0) return 0;\n', ''),
    'limit.ts': stable,
    'receipt.ts': 'export const formatter = () => undefined;\n',
  });
  git('switch', '-qc', 'target', base);
  target = commit('target advanced separately', {
    'old.ts': oldRatio.replace('return 100 / count;', 'return count ? 100 / count : 0;'),
    'price.ts': readPrice.replace('return price;', 'return 0;'),
  });
});

afterEach(() => {
  makeRuntime.mockReset();
  rmSync(repo, { recursive: true, force: true });
});

const evidence = (
  path: string,
  side: 'base' | 'head',
  line: number,
  before: string,
  after: string,
  baselineLine?: number
) => ({
  baseline: 'unaffected',
  ...(baselineLine === undefined ? {} : { baseline_line: baselineLine }),
  before,
  after,
  cause: `${before} changed to ${after}`,
  changes: [{ path, side, line }],
});

const findings = [
  {
    title: 'Pre-existing divide by zero next to logging',
    file: 'old.ts',
    start: 2,
    end: 4,
    citation: evidence(
      'old.ts',
      'head',
      2,
      'zero is guarded before division',
      'zero now reaches division',
      2
    ),
  },
  {
    title: 'Price doubles',
    file: 'price.ts',
    start: 2,
    citation: evidence('price.ts', 'head', 2, 'price is unchanged', 'price is doubled', 2),
  },
  {
    title: 'Unchanged unit price now receives zero',
    file: 'unit.ts',
    start: 1,
    relatedFiles: ['caller.ts'],
    citation: evidence(
      'caller.ts',
      'base',
      3,
      'zero is handled before calling p',
      'p receives zero',
      1
    ),
  },

  {
    title: 'Pre-existing issue cited to an unrelated change',
    file: 'unit.ts',
    start: 1,
    relatedFiles: ['price.ts'],
    citation: evidence(
      'price.ts',
      'head',
      2,
      'the price caller previously rejected zero',
      'the price change now passes zero to fee',
      1
    ),
  },

  {
    title: 'Confirmation cannot use a truncated base window',
    file: 'truncated.ts',
    start: 3,
    relatedFiles: ['price.ts'],
    citation: evidence(
      'price.ts',
      'head',
      2,
      'unrelated change does not affect the issue',
      'unrelated change still does not affect the issue',
      3
    ),
  },
  {
    title: 'A removed adjacent line cannot stand in for the finding location',
    file: 'caller.ts',
    start: 3,
    citation: evidence('caller.ts', 'base', 3, 'caller is guarded', 'caller is unguarded', 3),
  },
  {
    title: 'Withdrawn daily limit change',
    file: 'limit.ts',
    start: 1,
    citation: evidence('limit.ts', 'head', 1, 'limit is eight', 'limit is zero', 1),
  },
  {
    title: 'Plausible report without compared versions',
    file: 'receipt.ts',
    start: 1,
    citation: evidence(
      'receipt.ts',
      'head',
      1,
      'formatter does not exist',
      'formatter returns undefined'
    ),
  },
  {
    title: 'Citation points to context',
    file: 'price.ts',
    start: 2,
    citation: evidence('price.ts', 'head', 1, 'price is unchanged', 'price is doubled', 2),
  },
];

function configureRuntime(
  kind: AgentRuntime['kind'],
  options: {
    expectBase: boolean;
    discovery?: string;
    audit?: 'failure' | 'malformed' | 'unsupported' | 'uncertain';
  } = { expectBase: true }
) {
  const outputs: Record<string, string[]> = {};
  const execute: AgentRuntime['execute'] = ({ tools, prompt }) => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<RuntimeEvent> {
      const report = tools?.find((tool) => tool.name === 'report_issue');
      if (report) {
        if (options.discovery) expect(String(prompt)).toContain(options.discovery);
        for (const finding of findings) {
          await report.execute({
            title: finding.title,
            file: finding.file,
            line_start: finding.start,
            line_end: finding.end ?? finding.start,
            category: 'logic',
            severity: 'error',
            confidence: 0.99,
            description: finding.title,
            ...('relatedFiles' in finding ? { related_files: finding.relatedFiles } : {}),
          });
        }
        yield { type: 'result', status: 'success', text: 'Reviewed' };
        return;
      }

      expect(options.expectBase).toBe(true);
      const readVersions = tools!.find((tool) => tool.name === 'read_review_versions')!;
      const readDiff = tools!.find((tool) => tool.name === 'read_pr_diff')!;
      let finding: (typeof findings)[number] | undefined;
      for await (const message of prompt as AsyncIterable<{ message: { content: string } }>) {
        finding = findings.find((item) => message.message.content.includes(item.title)) ?? finding;
        if (!finding) throw new Error('Missing issue prompt');
        const responses = (outputs[finding.title] ??= []);
        const relatedFiles = 'relatedFiles' in finding ? finding.relatedFiles : [];
        for (const path of new Set([finding.file, ...relatedFiles])) {
          if (path === 'receipt.ts') continue;
          const read = await readVersions.execute({
            path,
            ...(finding.file === 'truncated.ts' ? { base_start: 1, head_start: 3 } : {}),
          });
          responses.push(read.content[0]!.text);
        }
        const change = await readDiff.execute({ path: finding.citation.changes[0]!.path });
        responses.push(change.content[0]!.text);
        // Model semantics are simulated; evidence availability, citations, filtering and events are real.
        // The OpenAI fixture also exercises the gate when a validator incorrectly votes confirmed.
        const unchanged = finding.file === 'old.ts' && kind === 'claude-agent';
        yield {
          type: 'result',
          status: 'success',
          text: JSON.stringify({
            validation_status: unchanged ? 'rejected' : 'confirmed',
            final_confidence: 0.99,
            rejection_reason: unchanged ? 'The same division by zero happens at base' : undefined,
            pr_attribution: finding.citation,
          }),
        };
      }
    },
    close: async () => {},
  });
  makeRuntime.mockReturnValue({
    kind,
    config: { models: { main: 'fixture', validator: 'fixture' } },
    execute,
    generateText: async ({ prompt }: { prompt: string }) => {
      if (!prompt.startsWith('Independently verify PR attribution.')) {
        return { text: JSON.stringify({ is_duplicate: false }) };
      }
      expect(prompt).toContain('Do not treat similar legacy omissions');
      const input = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1));
      const finding = findings.find((item) => item.title === input.finding.title)!;
      const attributable = finding === findings[1] || finding === findings[2];
      if (attributable && options.audit === 'failure') throw new Error('audit unavailable');
      if (attributable && options.audit === 'malformed') return { text: '{"status":' };
      let status: 'confirmed' | 'rejected' | 'uncertain' = 'rejected';
      if (attributable) status = options.audit === 'uncertain' ? 'uncertain' : 'confirmed';
      return {
        text: JSON.stringify({
          status,
          reason: attributable
            ? 'The pinned delta changes the same call and trigger'
            : 'The supplied base already has this defect; the cited delta does not cause it',
          pr_attribution: attributable
            ? options.audit === 'unsupported'
              ? { ...finding.citation, changes: [{ path: 'price.ts', side: 'head', line: 1 }] }
              : finding.citation
            : undefined,
        }),
        usage: { inputTokens: 11, outputTokens: 7 },
      };
    },
  });
  return outputs;
}

function startReview(reviewMode: 'fast' | 'normal', events: ReviewProgressEvent[]) {
  return new StreamingReviewOrchestrator({
    reviewMode,
    validationRounds: 2,
    agents: ['logic-reviewer'],
    smartAgentSelection: false,
    local: true,
    progressMode: 'json',
    onEvent: (event) => events.push(event),
  });
}

it.each([
  { mode: 'fast', kind: 'openai-responses', input: 'external' },
  { mode: 'normal', kind: 'claude-agent', input: 'git' },
  { mode: 'normal', kind: 'openai-responses', input: 'git' },
  { mode: 'fast', kind: 'claude-agent', input: 'external' },
] as const)(
  'confirms only attributable findings in $mode mode using $input discovery',
  async ({ mode, kind, input }) => {
    const events: ReviewProgressEvent[] = [];
    const outputs = configureRuntime(kind, {
      expectBase: true,
      discovery: '+export const dailyLimit = 8;',
    });
    const report = await startReview(mode, events).reviewByRefs({
      repoPath: repo,
      sourceRef: head,
      prTarget: target,
      ...(input === 'external'
        ? { externalDiff: { diffContent: git('diff', previous, head) } }
        : { targetRef: previous }),
    });
    expect(outputs[findings[0]!.title]?.[0]).toContain(`Base ${base}`);
    expect(outputs[findings[0]!.title]?.[0]).not.toContain('return count ?');
    expect(outputs[findings[1]!.title]?.[1]).toContain('+ :2');
    expect(outputs[findings[6]!.title]?.[1]).toContain('No textual net hunk');
    const truncatedBase = outputs[findings[4]!.title]?.[0]?.split('\nHead ')[0];
    expect(truncatedBase).toContain('1: export const marker = 1;');
    expect(truncatedBase).not.toContain('3: export const preExisting = true;');
    const confirmed = events.filter(
      ({ type, data }) => type === 'validation:issue' && data.status === 'confirmed'
    );
    expect(report.issues.map(({ title }) => title).sort()).toEqual(
      [findings[1]!.title, findings[2]!.title].sort()
    );
    expect(confirmed.map(({ data }) => data.title).sort()).toEqual(
      report.issues.map(({ title }) => title).sort()
    );
    expect(report.metrics).toMatchObject({
      total_scanned: 9,
      confirmed: 2,
      rejected: 2,
      uncertain: 5,
    });
    const auditCount = kind === 'claude-agent' ? 3 : 4;
    expect(report.metadata).toMatchObject({
      input_tokens_used: auditCount * 11,
      output_tokens_used: auditCount * 7,
      tokens_used: auditCount * 18,
    });
  }
);

it.each(['failure', 'malformed', 'unsupported', 'uncertain'] as const)(
  'does not publish or return confirmed findings when attribution audit is %s',
  async (audit) => {
    const events: ReviewProgressEvent[] = [];
    configureRuntime('openai-responses', { expectBase: true, audit });
    const report = await startReview('fast', events).reviewByRefs({
      repoPath: repo,
      sourceRef: head,
      prTarget: target,
      externalDiff: { diffContent: git('diff', previous, head) },
    });
    expect(report.issues).toEqual([]);
    const validations = events.filter(({ type }) => type === 'validation:issue');
    expect(validations.filter(({ data }) => data.status === 'confirmed')).toEqual([]);
    for (const finding of [findings[1]!, findings[2]!]) {
      expect(
        validations
          .filter(({ data }) => data.title === finding.title)
          .map(({ data }) => data.status)
      ).toEqual(['discovered', 'uncertain']);
    }
    expect(report.metrics).toMatchObject({ confirmed: 0, rejected: 2, uncertain: 7 });
    if (audit === 'failure') {
      expect(report.metadata.review_complete).toBe(false);
      expect(report.metadata.incomplete_reasons?.join()).toContain('audit unavailable');
    }
  }
);

it('does not confirm an external diff when no exact PR baseline was supplied', async () => {
  const events: ReviewProgressEvent[] = [];
  configureRuntime('openai-responses', { expectBase: false });
  const report = await startReview('fast', events).reviewByRefs({
    repoPath: repo,
    sourceRef: head,
    externalDiff: { diffContent: git('diff', previous, head) },
  });
  expect(report.issues).toEqual([]);
  expect(report.metadata.review_complete).toBe(false);
  expect(report.metadata.incomplete_reasons?.join()).toContain('exact base and head');
  expect(
    events.filter(({ type, data }) => type === 'validation:issue' && data.status === 'uncertain')
  ).toHaveLength(9);
});

it('maps a head line after a deleted base line to its exact predecessor', () => {
  const changes = new ReviewChanges(repo, base, head);
  expect(changes.baseLineForHeadLine('caller.ts', 3)).toBe(4);
});

it.each([
  {
    name: 'a newly inserted asset URL',
    before: 'export const assets = [\n  "base.js",\n];\n',
    after: 'export const assets = [\n  "base.js",\n  "nano.js",\n];\n',
    line: 3,
    baselineLine: 2,
  },
  {
    name: 'an asset URL shifted beyond the default base window',
    before: 'export const assets = ["base.js"];\n',
    after: `${'// Additional context\n'.repeat(80)}export const assets = ["nano.js"];\n`,
    line: 81,
    baselineLine: 1,
  },
])('provides a usable base comparison for $name', ({ before, after, line, baselineLine }) => {
  const baseSha = commit('base asset URLs', { 'assets.ts': before });
  const headSha = commit('new asset URLs', { 'assets.ts': after });
  const issue: RawIssue = {
    id: 'new-asset',
    file: 'assets.ts',
    line_start: line,
    line_end: line,
    category: 'logic',
    severity: 'warning',
    title: 'New asset URL omits its build token',
    description:
      'The newly published resource can reuse a stale cache entry after a same-version rebuild.',
    confidence: 0.9,
    source_agent: 'logic-reviewer',
  };
  const attribution = new IssueAttribution(new ReviewChanges(repo, baseSha, headSha), issue);
  const versions = attribution.readVersions(issue.file);
  const anchor = JSON.parse(/\{"baseline_line":\d+\}/.exec(versions)?.[0] ?? '{}');
  expect(anchor.baseline_line).toBe(baselineLine);
  expect(versions.split('\nHead ')[0]).toContain('"base.js"');
  attribution.readDiff(issue.file, 1, 0);
  const claim = evidence(
    issue.file,
    'head',
    line,
    'The base manifest does not publish the Nano asset',
    'The head manifest publishes a Nano URL without its build token',
    anchor.baseline_line
  );
  expect(attribution.supportsConfirmation(claim)).toBe(true);
  expect(attribution.supportsConfirmation({ ...claim, baseline_line: baselineLine + 1 })).toBe(
    false
  );
});

it('uses the merge base, not target-only changes, for the full pinned Git fallback', async () => {
  const orchestrator = startReview('fast', []);
  const { context } = await orchestrator['buildContextByRefs']({
    repoPath: repo,
    sourceRef: head,
    targetRef: target,
    prTarget: target,
  });
  expect(context.diff).toMatchObject({ baseSha: base, mode: 'branch' });
  expect(context.diff.diff).not.toContain('return count ?');
  expect(context.diff.diff).not.toContain('dailyLimit');
  expect(context.diff.diff).toContain('+  return price * 2;');
});

it('ignores Git replace refs when generating a pinned PR diff', async () => {
  const replacement = commit('replacement tree', {
    'price.ts': readPrice.replace('return price;', 'return -1;'),
    'limit.ts': stable,
  });
  git('replace', head, replacement);

  const { context } = await startReview('fast', [])['buildContextByRefs']({
    repoPath: repo,
    sourceRef: head,
    targetRef: target,
    prTarget: target,
  });

  expect(context.diff.diff).toContain('+  return price * 2;');
  expect(context.diff.diff).not.toContain('return -1;');
});

it('does not mark deleted source code as a no-reviewable-files result', () => {
  const orchestrator = startReview('fast', []);
  const context: ReviewContext = {
    repoPath: repo,
    diff: {
      diff: '',
      sourceBranch: head,
      targetBranch: target,
      repoPath: repo,
      remote: 'origin',
      mode: 'branch',
      baseSha: base,
    },
    fileAnalyses: [],
    standards: { source: [] },
    diffFiles: [],
    deletedFiles: ['removed-source.ts'],
  };

  expect(orchestrator['getReviewExecutionMetadata'](context)).not.toHaveProperty(
    'no_reviewable_changes'
  );
});

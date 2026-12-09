#!/usr/bin/env node
/**
 * @argus/core - Automated Code Review CLI Tool
 * Main Entry Point
 */

// Increase max listeners to prevent warnings (multiple cleanup handlers may be registered)
process.setMaxListeners(20);

// Global error handlers - must be set up first to catch any errors during startup
process.on('uncaughtException', (error, origin) => {
  console.error(`[Argus] Fatal: Uncaught exception from ${origin}:`, error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Argus] Fatal: Unhandled promise rejection:', reason);
  process.exit(1);
});

// Global AbortController for graceful shutdown - registered once at module level
const globalAbortController = new AbortController();
let isGlobalShuttingDown = false;

const handleGlobalShutdown = (signal: string) => {
  if (isGlobalShuttingDown) return;
  isGlobalShuttingDown = true;
  console.log(`\n[Argus] Received ${signal}, gracefully shutting down...`);
  globalAbortController.abort();
  // Give time for cleanup, then force exit
  setTimeout(() => {
    console.log('[Argus] Cleanup timeout, forcing exit');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => handleGlobalShutdown('SIGTERM'));
process.on('SIGINT', () => handleGlobalShutdown('SIGINT'));

import 'dotenv/config';
import { parseReviewStrategy } from './review/primary-reviewer.js';
import { parseIgnoreCoverageWarnings } from './review/coverage-policy.js';
import {
  parseValidationMaxTurns,
  parseValidationReadLimit,
  parseValidationRounds,
} from './review/validation-config.js';
import { initializeEnv } from './config/env.js';

// Initialize environment variables for the active runtime provider
initializeEnv();

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { loadReviewIgnorePatterns } from './config/reviewignore.js';
import {
  reviewByRefs,
  formatReport,
  loadPreviousReview,
  validatePreviousReviewData,
} from './review/index.js';
import { detectRefType } from './git/ref.js';
import { loadConfig, saveConfig, deleteConfigValue, getConfigLocation } from './config/store.js';
import type { PreviousReviewData, PRContext } from './review/types.js';

/**
 * Get package version from package.json
 */
function getVersion(): string {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    // Try to find package.json (works for both src/ and dist/)
    const packageJsonPath = join(__dirname, '..', 'package.json');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
    return packageJson.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Get latest version from npm registry
 */
function getLatestVersion(): string | null {
  try {
    const result = execSync('npm view code-argus version', {
      encoding: 'utf-8',
      timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim();
  } catch {
    return null;
  }
}

/**
 * Compare two semver versions
 * Returns: 1 if v1 > v2, -1 if v1 < v2, 0 if equal
 */
function compareVersions(v1: string, v2: string): number {
  const parts1 = v1.split('.').map(Number);
  const parts2 = v2.split('.').map(Number);

  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 > p2) return 1;
    if (p1 < p2) return -1;
  }
  return 0;
}

/**
 * Run upgrade command
 */
function runUpgradeCommand(): void {
  const currentVersion = getVersion();
  console.log(`当前版本: v${currentVersion}`);
  console.log('正在检查最新版本...');

  const latestVersion = getLatestVersion();

  if (!latestVersion) {
    console.error('❌ 无法获取最新版本信息，请检查网络连接');
    process.exit(1);
  }

  console.log(`最新版本: v${latestVersion}`);

  if (currentVersion === 'unknown') {
    console.log('\n⚠️  无法确定当前版本，尝试升级...');
  } else if (compareVersions(latestVersion, currentVersion) <= 0) {
    console.log('\n✅ 已经是最新版本！');
    return;
  }

  console.log('\n正在升级...');

  // Use spawnSync for better output handling
  const result = spawnSync('npm', ['install', '-g', 'code-argus@latest'], {
    stdio: 'inherit',
    shell: true,
  });

  if (result.status === 0) {
    console.log(`\n✅ 升级成功！v${currentVersion} -> v${latestVersion}`);
  } else {
    console.error('\n❌ 升级失败，请尝试手动执行: npm install -g code-argus@latest');
    if (result.error) {
      console.error('错误信息:', result.error.message);
    }
    process.exit(1);
  }
}

/**
 * Print usage information
 */
function printUsage(): void {
  console.log(`
Usage: argus <command> [options]

Commands:
  review <repo> <source> <target>    Run AI code review with the configured review strategy
  config                             Manage configuration (API key, base URL, model)
  upgrade                            Upgrade to the latest version

Global Options:
  -v, --version                      Show version number
  -h, --help                         Show help

Arguments (for review):
  repo          Path to the git repository
  source        Source branch name or commit SHA
  target        Target branch name or commit SHA

  The tool auto-detects whether source/target are branches or commits:
  - Branch names: Uses three-dot diff (origin/target...origin/source)
  - Commit SHAs:  Uses two-dot diff (target..source) for incremental review

Options (review command):
  --json-logs              Output as JSON event stream (for service integration)
                           All progress and final report are output as JSON lines
  --language=<lang>        Output language: zh (default) | en
  --config-dir=<path>      Config directory (auto-loads rules/ and agents/)
  --rules-dir=<path>       Custom review rules directory
  --agents-dir=<path>      Custom agent definitions directory
  --skip-validation        Skip issue validation (faster but less accurate)
  --ignore-coverage-warnings[=true|false]  Ignore reviewer report_incomplete coverage warnings for all reasons
                           Explicit true/false overrides ARGUS_IGNORE_COVERAGE_WARNINGS; default true
  --review-mode=<mode>     Review mode: normal (default, 5-round validation) | fast (2-round compressed)
  --review-strategy=<mode> 审核策略：multi（默认）| single（主 reviewer + supplemental agents）
  --primary-reviewer=<yaml> single 的可选主定义；留空使用内置综合 reviewer
  --validation-rounds=<n>  每个 issue 的验证轮数 1..5（fast 默认 2，normal 默认 5）
  --validation-max-turns=<n> 每个 issue 的验证轮预算 1..300（默认 30）
  --validation-read-limit=<n> 验证时单次 Read 的行数窗口 60..400（默认 140；仅 openai-responses）
  --verbose                Enable verbose output
  --previous-review=<file> Previous review JSON file for fix verification
  --no-verify-fixes        Disable fix verification (when previous-review is set)
  --require-worktree       Require worktree creation, fail if unable to create
  --local                  Use local branches (skip fetch, no origin/ prefix)

External Diff Options (for integration with PR systems):
  --diff-file=<path>       Read diff from file instead of computing from git
  --diff-stdin             Read diff from stdin instead of computing from git
  --commits=<sha1,sha2>    Only diff specific commits (comma-separated)
  --pr-target=<sha>        Pin the PR target tip for net change attribution; source must be a full SHA
  --no-smart-merge-filter  Disable smart merge filtering for incremental mode
  --pr-context=<file>      PR business context JSON file (see PR Context below)

Config subcommands:
  argus config set <key> <value>     Set a configuration value
  argus config get <key>             Get a configuration value
  argus config list                  List all configuration
  argus config delete <key>          Delete a configuration value
  argus config path                  Show config file location

Config keys:
  api-key       Stored API key for Claude runtime fallback
  base-url      Stored Claude-compatible API base URL
  model         Default main model fallback

Runtime environment:
  ARGUS_RUNTIME        claude-agent (default) | openai-responses
  ARGUS_OPENAI_RESPONSE_IMPL  sdk (default) | pi-ai   (openai-responses protocol stack)
  ARGUS_OPENAI_PROMPT_CACHE_KEY  false (default) | true   (pi-ai agent requests only)
  ARGUS_OPENAI_AGENT_INSTRUCTIONS_IN_INPUT  false (default) | true   (pi-ai agent requests only)
  ARGUS_OPENAI_COMPACT_REVIEW_GREP  false (default) | true   (pi-ai streaming reviewers only)
  Claude credentials   ARGUS_ANTHROPIC_API_KEY / ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN
  OpenAI credentials   ARGUS_OPENAI_API_KEY / OPENAI_API_KEY
  ARGUS_REVIEW_STRATEGY  multi（默认）| single；CLI 参数优先，与 normal/fast 验证模式独立
  ARGUS_PRIMARY_REVIEWER  single 的 YAML 路径；空值使用内置综合定义
  ARGUS_FULL_PROJECT_RULES  false (default) | true   (keep full style and performance project rules)

主 reviewer 定义：
  YAML 使用 name、description，以及 prompt 或 prompt_file（二选一）。
  prompt_file 相对于 YAML 所在目录；可选 max_turns 为 24..500 的整数。
  主定义必跑，同一主文件不作为 supplemental agent 重复运行；其他 custom agents 按触发规则运行。
  未指定预算时按文件数动态计算，重试可能放大预算；预算增加也会增加时间和 token 成本。
  预算耗尽或证据不足会保留部分 findings，并标记 review_complete=false 与 incomplete_reasons。

PR Context (--pr-context):
  Provides business context for code review, typically from Jira integration.
  The JSON file must follow this structure:

  {
    "prTitle": "PROJ-123: Fix login validation",      // PR title (required)
    "prDescription": "Fixes the login bug...",        // PR description (optional)
    "jiraIssues": [                                   // Jira issues array (required, can be empty)
      {
        "key": "PROJ-123",                            // Jira issue key
        "type": "Bug",                                // Issue type (Bug/Story/Task/Epic)
        "summary": "Login fails with special chars",  // Brief summary
        "keyPoints": [                                // Acceptance criteria
          "Handle special characters in password",
          "Show proper error message"
        ],
        "reviewContext": "Check input validation"     // Review focus hint
      }
    ],
    "parseStatus": "found",                           // found | none | partial_error
    "parseMessage": "Successfully processed 1 issue" // Optional status message
  }

Examples:
  # Branch-based review (initial PR review)
  argus review /path/to/repo feature-branch main

  # Commit-based review (incremental review)
  argus review /path/to/repo abc1234 def5678

  # With options
  argus review /path/to/repo feature-branch main --json-logs
  argus config set api-key sk-ant-xxx

  # Verify fixes from previous review
  argus review /path/to/repo feature-branch main --previous-review=./review-1.json

  # External diff from file (e.g., from Bitbucket API)
  argus review /path/to/repo "$PR_HEAD" --pr-target="$PR_TARGET" --diff-file=./pr.diff

  # External diff from stdin
  argus review /path/to/repo "$PR_HEAD" --pr-target="$PR_TARGET" --diff-stdin < ./pr.diff

  # Only review specific commits (skip merge commits)
  argus review /path/to/repo "$PR_HEAD" --pr-target="$PR_TARGET" --commits=abc123,def456,ghi789

  # With PR context (Jira integration)
  argus review /path/to/repo feature-branch main --pr-context=./pr-context.json
`);
}

/**
 * Print config command usage
 */
function printConfigUsage(): void {
  console.log(`
Usage: argus config <subcommand> [options]

Subcommands:
  set <key> <value>    Set a configuration value
  get <key>            Get a configuration value
  list                 List all configuration
  delete <key>         Delete a configuration value
  path                 Show config file location

Keys:
  api-key       Stored API key for Claude runtime fallback
  base-url      Stored Claude-compatible API base URL
  model         Default main model fallback

Examples:
  argus config set api-key sk-ant-api03-xxxxx
  argus config set base-url https://my-proxy.com/v1
  argus config set model claude-sonnet-4-5-20250929
  argus config get api-key
  argus config list
  argus config delete base-url
  argus config path

Note:
  Config is stored in ~/.argus/config.json
  Environment variables take precedence over config file values.
  Runtime selection is env-only via ARGUS_RUNTIME.
  OpenAI credentials are env-only via ARGUS_OPENAI_API_KEY or OPENAI_API_KEY.
`);
}

/**
 * Handle config command
 */
function runConfigCommand(args: string[]): void {
  const subcommand = args[0];

  if (!subcommand || subcommand === 'help' || subcommand === '--help') {
    printConfigUsage();
    return;
  }

  // Map CLI key names to config keys
  const keyMap: Record<string, 'apiKey' | 'baseUrl' | 'model'> = {
    'api-key': 'apiKey',
    apikey: 'apiKey',
    'base-url': 'baseUrl',
    baseurl: 'baseUrl',
    model: 'model',
  };

  switch (subcommand) {
    case 'set': {
      const key = args[1]?.toLowerCase();
      const value = args[2];

      if (!key || !value) {
        console.error('Error: config set requires <key> and <value>\n');
        printConfigUsage();
        process.exit(1);
      }

      const configKey = keyMap[key];
      if (!configKey) {
        console.error(`Error: Unknown config key "${key}"`);
        console.error('Valid keys: api-key, base-url, model');
        process.exit(1);
      }

      saveConfig({ [configKey]: value });

      // Mask API key in output
      const displayValue = configKey === 'apiKey' ? maskApiKey(value) : value;
      console.log(`Set ${key} = ${displayValue}`);
      break;
    }

    case 'get': {
      const key = args[1]?.toLowerCase();

      if (!key) {
        console.error('Error: config get requires <key>\n');
        printConfigUsage();
        process.exit(1);
      }

      const configKey = keyMap[key];
      if (!configKey) {
        console.error(`Error: Unknown config key "${key}"`);
        console.error('Valid keys: api-key, base-url, model');
        process.exit(1);
      }

      const config = loadConfig();
      const value = config[configKey];

      if (value) {
        // Mask API key in output
        const displayValue = configKey === 'apiKey' ? maskApiKey(value) : value;
        console.log(displayValue);
      } else {
        console.log(`(not set)`);
      }
      break;
    }

    case 'list': {
      const config = loadConfig();

      console.log('Current configuration:');
      console.log('=================================');

      if (Object.keys(config).length === 0) {
        console.log('(no configuration set)');
      } else {
        if (config.apiKey) {
          console.log(`api-key:   ${maskApiKey(config.apiKey)}`);
        }
        if (config.baseUrl) {
          console.log(`base-url:  ${config.baseUrl}`);
        }
        if (config.model) {
          console.log(`model:     ${config.model}`);
        }
      }

      console.log('=================================');
      console.log(`Config file: ${getConfigLocation()}`);
      break;
    }

    case 'delete': {
      const key = args[1]?.toLowerCase();

      if (!key) {
        console.error('Error: config delete requires <key>\n');
        printConfigUsage();
        process.exit(1);
      }

      const configKey = keyMap[key];
      if (!configKey) {
        console.error(`Error: Unknown config key "${key}"`);
        console.error('Valid keys: api-key, base-url, model');
        process.exit(1);
      }

      deleteConfigValue(configKey);
      console.log(`Deleted ${key}`);
      break;
    }

    case 'path': {
      console.log(getConfigLocation());
      break;
    }

    default:
      console.error(`Error: Unknown config subcommand "${subcommand}"\n`);
      printConfigUsage();
      process.exit(1);
  }
}

/**
 * Mask API key for display
 */
function maskApiKey(key: string): string {
  if (key.length <= 12) {
    return '***';
  }
  return key.slice(0, 8) + '...' + key.slice(-4);
}

/**
 * External diff options parsed from CLI
 */
interface ExternalDiffOptions {
  diffFile?: string;
  diffStdin?: boolean;
  commits?: string[];
  disableSmartMergeFilter?: boolean;
}

/**
 * Parse CLI options from arguments
 */
function parseOptions(args: string[]): {
  language: 'en' | 'zh';
  configDirs: string[];
  rulesDirs: string[];
  customAgentsDirs: string[];
  reviewIgnorePatterns: string[];
  skipValidation: boolean;
  ignoreCoverageWarnings?: boolean;
  reviewMode: 'fast' | 'normal';
  reviewStrategy?: 'multi' | 'single';
  primaryReviewerFile?: string;
  validationRounds?: number;
  validationMaxTurns?: number;
  validationReadLimit?: number;
  jsonLogs: boolean;
  verbose: boolean;
  previousReview?: string;
  verifyFixes?: boolean;
  requireWorktree?: boolean;
  prContext?: string;
  externalDiff: ExternalDiffOptions;
  prTarget?: string;
  local?: boolean;
} {
  const options: {
    language: 'en' | 'zh';
    configDirs: string[];
    rulesDirs: string[];
    customAgentsDirs: string[];
    reviewIgnorePatterns: string[];
    skipValidation: boolean;
    ignoreCoverageWarnings?: boolean;
    reviewMode: 'fast' | 'normal';
    reviewStrategy?: 'multi' | 'single';
    primaryReviewerFile?: string;
    validationRounds?: number;
    validationMaxTurns?: number;
    validationReadLimit?: number;
    jsonLogs: boolean;
    verbose: boolean;
    previousReview?: string;
    verifyFixes?: boolean;
    requireWorktree?: boolean;
    prContext?: string;
    externalDiff: ExternalDiffOptions;
    prTarget?: string;
    local?: boolean;
  } = {
    language: 'zh',
    configDirs: [],
    rulesDirs: [],
    customAgentsDirs: [],
    reviewIgnorePatterns: [],
    skipValidation: false,
    reviewMode: 'normal',
    jsonLogs: false,
    verbose: false,
    previousReview: undefined,
    verifyFixes: undefined,
    requireWorktree: undefined,
    prContext: undefined,
    externalDiff: {},
    local: undefined,
  };

  for (const arg of args) {
    if (arg.startsWith('--language=')) {
      const language = arg.split('=')[1];
      if (language === 'en' || language === 'zh') {
        options.language = language;
      }
    } else if (arg.startsWith('--config-dir=')) {
      const dir = arg.split('=')[1];
      if (dir) {
        options.configDirs.push(dir);
      }
    } else if (arg.startsWith('--rules-dir=')) {
      const dir = arg.split('=')[1];
      if (dir) {
        options.rulesDirs.push(dir);
      }
    } else if (arg.startsWith('--agents-dir=')) {
      const dir = arg.split('=')[1];
      if (dir) {
        options.customAgentsDirs.push(dir);
      }
    } else if (arg.startsWith('--review-strategy=')) {
      options.reviewStrategy = parseReviewStrategy(arg.slice('--review-strategy='.length));
    } else if (arg.startsWith('--primary-reviewer=')) {
      options.primaryReviewerFile = arg.slice('--primary-reviewer='.length);
    } else if (arg.startsWith('--validation-rounds=')) {
      options.validationRounds = parseValidationRounds(arg.slice('--validation-rounds='.length));
    } else if (arg.startsWith('--validation-max-turns=')) {
      options.validationMaxTurns = parseValidationMaxTurns(
        arg.slice('--validation-max-turns='.length)
      );
    } else if (arg.startsWith('--validation-read-limit=')) {
      options.validationReadLimit = parseValidationReadLimit(
        arg.slice('--validation-read-limit='.length)
      );
    } else if (arg === '--ignore-coverage-warnings') {
      options.ignoreCoverageWarnings = true;
    } else if (arg.startsWith('--ignore-coverage-warnings=')) {
      options.ignoreCoverageWarnings = parseIgnoreCoverageWarnings(
        arg.slice('--ignore-coverage-warnings='.length),
        '--ignore-coverage-warnings'
      );
    } else if (arg === '--skip-validation') {
      options.skipValidation = true;
    } else if (arg.startsWith('--review-mode=')) {
      const mode = arg.split('=')[1];
      if (mode === 'fast' || mode === 'normal') {
        options.reviewMode = mode;
      }
    } else if (arg === '--json-logs') {
      options.jsonLogs = true;
    } else if (arg === '--verbose') {
      options.verbose = true;
    } else if (arg.startsWith('--previous-review=')) {
      const filePath = arg.split('=')[1];
      if (filePath) {
        options.previousReview = filePath;
        // Auto-enable fix verification unless explicitly disabled
        if (options.verifyFixes === undefined) {
          options.verifyFixes = true;
        }
      }
    } else if (arg === '--no-verify-fixes') {
      options.verifyFixes = false;
    } else if (arg === '--verify-fixes') {
      options.verifyFixes = true;
    } else if (arg.startsWith('--diff-file=')) {
      const filePath = arg.split('=')[1];
      if (filePath) {
        options.externalDiff.diffFile = filePath;
      }
    } else if (arg === '--diff-stdin') {
      options.externalDiff.diffStdin = true;
    } else if (arg.startsWith('--pr-target=')) {
      options.prTarget = arg.slice('--pr-target='.length);
    } else if (arg.startsWith('--commits=')) {
      const commits = arg.split('=')[1];
      if (commits) {
        options.externalDiff.commits = commits.split(',').map((c) => c.trim());
      }
    } else if (arg === '--no-smart-merge-filter') {
      options.externalDiff.disableSmartMergeFilter = true;
    } else if (arg === '--require-worktree') {
      options.requireWorktree = true;
    } else if (arg === '--local') {
      options.local = true;
    } else if (arg.startsWith('--pr-context=')) {
      const filePath = arg.split('=')[1];
      if (filePath) {
        options.prContext = filePath;
      }
    }
  }

  // Expand config-dir into rules-dir, agents-dir, and load .argusignore
  for (const configDir of options.configDirs) {
    options.rulesDirs.push(`${configDir}/rules`);
    options.customAgentsDirs.push(`${configDir}/agents`);
  }

  // Load .argusignore patterns from all config directories
  if (options.configDirs.length > 0) {
    options.reviewIgnorePatterns = loadReviewIgnorePatterns(options.configDirs);
  }

  return options;
}

/**
 * Run the review command
 */
async function runReviewCommand(
  repoPath: string,
  sourceRef: string | undefined,
  targetRef: string | undefined,
  options: ReturnType<typeof parseOptions>
): Promise<void> {
  // Determine review mode based on inputs
  const hasExternalDiff =
    options.externalDiff.diffFile || options.externalDiff.diffStdin || options.externalDiff.commits;

  // If using external diff, refs are optional
  let modeLabel: string;
  let sourceType: string | undefined;
  let targetType: string | undefined;

  if (hasExternalDiff) {
    modeLabel = '外部 Diff (External)';
    if (options.externalDiff.diffFile) {
      modeLabel += ` - 文件: ${options.externalDiff.diffFile}`;
    } else if (options.externalDiff.diffStdin) {
      modeLabel += ' - stdin';
    } else if (options.externalDiff.commits) {
      modeLabel += ` - ${options.externalDiff.commits.length} commits`;
    }
  } else if (sourceRef && targetRef) {
    sourceType = detectRefType(sourceRef);
    targetType = detectRefType(targetRef);
    const isIncremental =
      sourceType === 'commit' && targetType === 'commit' && targetRef !== options.prTarget;
    modeLabel = isIncremental ? '增量审查 (Incremental)' : '分支审查 (Branch)';
  } else {
    console.error('Error: Either refs (source/target) or external diff options are required\n');
    printUsage();
    process.exit(1);
  }

  // Load previous review if specified
  let previousReviewData: PreviousReviewData | undefined;
  if (options.previousReview) {
    try {
      previousReviewData = loadPreviousReview(options.previousReview);
      validatePreviousReviewData(previousReviewData);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: Failed to load previous review: ${message}`);
      process.exit(1);
    }
  }

  // Load PR context if specified (Jira integration from bitbucket-pr-manager)
  let prContext: PRContext | undefined;
  if (options.prContext) {
    try {
      const content = readFileSync(options.prContext, 'utf-8');
      prContext = JSON.parse(content) as PRContext;
      // 向后兼容：支持旧版 jiraIssues 字段
      if (!prContext.issues && prContext.jiraIssues) {
        prContext.issues = prContext.jiraIssues;
      }
      const issues = prContext.issues || [];
      if (issues.length > 0) {
        console.log(`PR Context: ${issues.length} issue(s) loaded`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Warning: Failed to load PR context: ${message}`);
      // Don't exit - PR context is optional
    }
  }

  // In JSON logs mode, skip the banner - all output is JSON events
  if (!options.jsonLogs) {
    const configInfo =
      options.configDirs.length > 0 ? `Config:        ${options.configDirs.join(', ')}` : '';
    const rulesInfo =
      options.rulesDirs.length > 0 ? `Rules:         ${options.rulesDirs.join(', ')}` : '';
    const agentsInfo =
      options.customAgentsDirs.length > 0
        ? `Custom Agents: ${options.customAgentsDirs.join(', ')}`
        : '';
    const prevReviewInfo = previousReviewData
      ? `Prev Review:   ${options.previousReview} (${previousReviewData.issues.length} issues)`
      : '';
    const ignoreInfo =
      options.reviewIgnorePatterns.length > 0
        ? `Ignore Rules:  ${options.reviewIgnorePatterns.length} patterns from .argusignore`
        : '';

    if (hasExternalDiff) {
      console.log(`
@argus/core - AI Code Review
=================================
Repository:    ${repoPath}
Review Mode:   ${modeLabel}${configInfo ? '\n' + configInfo : ''}${rulesInfo ? '\n' + rulesInfo : ''}${agentsInfo ? '\n' + agentsInfo : ''}${prevReviewInfo ? '\n' + prevReviewInfo : ''}${ignoreInfo ? '\n' + ignoreInfo : ''}
=================================
`);
    } else {
      const sourceLabel = sourceType === 'commit' ? 'Source Commit' : 'Source Branch';
      const targetLabel = targetType === 'commit' ? 'Target Commit' : 'Target Branch';

      console.log(`
@argus/core - AI Code Review
=================================
Repository:    ${repoPath}
${sourceLabel}: ${sourceRef}
${targetLabel}: ${targetRef}
Review Mode:   ${modeLabel}${configInfo ? '\n' + configInfo : ''}${rulesInfo ? '\n' + rulesInfo : ''}${agentsInfo ? '\n' + agentsInfo : ''}${prevReviewInfo ? '\n' + prevReviewInfo : ''}${ignoreInfo ? '\n' + ignoreInfo : ''}
=================================
`);
    }
  }

  // Build external diff input if provided
  const externalDiffInput = hasExternalDiff
    ? {
        diffFile: options.externalDiff.diffFile,
        diffStdin: options.externalDiff.diffStdin,
        commits: options.externalDiff.commits,
        disableSmartMergeFilter: options.externalDiff.disableSmartMergeFilter,
      }
    : undefined;

  // Use the global AbortController for graceful shutdown (registered at module level)
  // Use the new reviewByRefs API which auto-detects ref types
  const report = await reviewByRefs({
    repoPath,
    sourceRef,
    targetRef,
    prTarget: options.prTarget,
    externalDiff: externalDiffInput,
    options: {
      verbose: options.verbose,
      skipValidation: options.skipValidation,
      ignoreCoverageWarnings: options.ignoreCoverageWarnings,
      reviewMode: options.reviewMode,
      reviewStrategy: options.reviewStrategy,
      primaryReviewerFile: options.primaryReviewerFile,
      validationRounds: options.validationRounds,
      validationMaxTurns: options.validationMaxTurns,
      validationReadLimit: options.validationReadLimit,
      rulesDirs: options.rulesDirs,
      customAgentsDirs: options.customAgentsDirs,
      // Use JSON logs mode if specified, otherwise auto-detect
      progressMode: options.jsonLogs ? 'json' : 'auto',
      // Fix verification options
      previousReviewData,
      verifyFixes: options.verifyFixes,
      // Worktree requirement
      requireWorktree: options.requireWorktree,
      // PR business context (Jira integration)
      prContext,
      // Local branch mode (skip fetch, use local branches)
      local: options.local,
      // AbortController for graceful shutdown (use global one registered at module level)
      abortController: globalAbortController,
      // .argusignore patterns for filtering files from review
      reviewIgnorePatterns: options.reviewIgnorePatterns,
      // Output language for review comments
      language: options.language,
    },
  });

  if (options.jsonLogs) {
    // In JSON logs mode, output the report as a JSON event to stderr
    const reportEvent = {
      type: 'report',
      data: {
        report,
        timestamp: new Date().toISOString(),
      },
    };
    // 安全写入 stderr，避免 ERR_STREAM_WRITE_AFTER_END 错误
    if (process.stderr.writable) {
      try {
        process.stderr.write(JSON.stringify(reportEvent) + '\n');
      } catch {
        // 忽略写入错误
      }
    }
  } else {
    // In normal mode, output formatted markdown report
    const formatted = formatReport(report, {
      format: 'markdown',
      language: options.language,
    });
    console.log(formatted);
  }
}

/**
 * Main CLI function
 */
export async function main(): Promise<void> {
  // Parse command line arguments
  // process.argv[0] = node executable
  // process.argv[1] = script path
  // process.argv[2+] = user arguments
  const args = process.argv.slice(2);

  // Handle no arguments or help
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printUsage();
    return;
  }

  // Handle version
  if (args[0] === '--version' || args[0] === '-v') {
    console.log(`code-argus v${getVersion()}`);
    return;
  }

  // Check if first arg is a command
  const firstArg = args[0];

  // Handle config command
  if (firstArg === 'config') {
    runConfigCommand(args.slice(1));
    return;
  }

  // Handle upgrade command
  if (firstArg === 'upgrade') {
    runUpgradeCommand();
    return;
  }

  // Handle review command
  if (firstArg === 'review') {
    // Parse all arguments to check for external diff options
    const allArgs = args.slice(1);
    const optionArgs = allArgs.filter((a) => a.startsWith('--'));
    const positionalArgs = allArgs.filter((a) => !a.startsWith('--'));
    const options = parseOptions(optionArgs);

    // Check if using external diff mode
    const hasExternalDiff =
      options.externalDiff.diffFile ||
      options.externalDiff.diffStdin ||
      options.externalDiff.commits;

    let repoPath: string;
    let sourceRef: string | undefined;
    let targetRef: string | undefined;

    if (hasExternalDiff) {
      // External diff mode: only repo path is required
      if (positionalArgs.length < 1) {
        console.error('Error: review command with external diff requires <repo>\n');
        printUsage();
        process.exit(1);
      }
      repoPath = positionalArgs[0] ?? '';
      sourceRef = positionalArgs[1]; // Optional
      targetRef = positionalArgs[2]; // Optional
    } else {
      // Normal mode: repo, source, target are required
      if (positionalArgs.length < 3) {
        console.error('Error: review command requires <repo> <source> <target>\n');
        printUsage();
        process.exit(1);
      }
      repoPath = positionalArgs[0] ?? '';
      sourceRef = positionalArgs[1] ?? '';
      targetRef = positionalArgs[2] ?? '';

      // Validate arguments are not empty
      if (!repoPath || !sourceRef || !targetRef) {
        console.error('Error: All arguments must be non-empty\n');
        printUsage();
        process.exit(1);
      }
    }

    try {
      await runReviewCommand(repoPath, sourceRef, targetRef, options);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;

      // Output JSON error event if in json-logs mode
      if (options.jsonLogs) {
        const errorEvent = {
          type: 'review:error',
          data: {
            error: errorMsg,
            stack: errorStack,
            timestamp: new Date().toISOString(),
          },
        };
        // 安全写入 stderr，避免 ERR_STREAM_WRITE_AFTER_END 错误
        if (process.stderr.writable) {
          try {
            process.stderr.write(JSON.stringify(errorEvent) + '\n');
          } catch {
            // 忽略写入错误
          }
        }
      }

      // Also output human-readable error
      if (error instanceof Error) {
        console.error(`\n❌ Review failed: ${error.message}`);
        // 显示堆栈信息以便调试
        if (options.verbose || process.env.DEBUG) {
          console.error('\nStack trace:');
          console.error(error.stack);
        } else if (!options.jsonLogs) {
          console.error('(Run with --verbose or DEBUG=1 to see stack trace)');
        }
      } else {
        console.error('\n❌ Unexpected error:', error);
      }
      process.exit(1);
    }
    return;
  }

  // Unknown command
  console.error(`Error: Unknown command "${firstArg}"\n`);
  printUsage();
  process.exit(1);
}

// Run CLI
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });

import { getMinConfidenceForValidation } from './constants.js';
import {
  normalizeIssueCategory,
  type RawIssue,
  type Severity,
  type ValidatedIssue,
} from './types.js';

/** Normalize model-provided severity aliases before using them as severity keys. */
const SEVERITY_ALIASES: Record<string, Severity> = {
  // Canonical values.
  critical: 'critical',
  error: 'error',
  warning: 'warning',
  suggestion: 'suggestion',
  // Category values that models occasionally emit in the severity field.
  style: 'suggestion',
  maintainability: 'suggestion',
  performance: 'warning',
  logic: 'warning',
  security: 'warning',
  // Other common severities.
  warn: 'warning',
  info: 'suggestion',
  minor: 'suggestion',
  fatal: 'critical',
  high: 'critical',
};

export function normalizeSeverity(value: unknown, fallback: Severity = 'warning'): Severity {
  if (typeof value !== 'string') {
    return fallback;
  }

  const key = value.trim().toLowerCase();
  // hasOwnProperty 兜底：原型链上的属性（如 `toString`）不能被当成别名。
  const alias = Object.prototype.hasOwnProperty.call(SEVERITY_ALIASES, key)
    ? SEVERITY_ALIASES[key]
    : undefined;
  return alias ?? fallback;
}

/** Style findings cannot block publication, regardless of which reviewer reported them. */
export function capStyleSeverity<T extends Pick<RawIssue, 'category' | 'severity'>>(
  issue: T
): Omit<T, 'category' | 'severity'> & Pick<RawIssue, 'category' | 'severity'> {
  const category = normalizeIssueCategory(issue.category);
  if (category !== 'style') return issue;

  const severity = normalizeSeverity(issue.severity);
  if (severity !== 'critical' && severity !== 'error') return issue;

  return { ...issue, category, severity: 'warning' };
}

const LOW_SIGNAL_SUGGESTION_CATEGORIES = new Set(['style', 'maintainability', 'performance']);
const STRICT_WARNING_CATEGORIES = new Set(['style', 'maintainability']);

const STRICT_WARNING_MIN_CONFIDENCE = 0.75;
const STRICT_WARNING_REPORT_CONFIDENCE = 0.8;
const SOFT_WARNING_MAX_CHALLENGE_ROUNDS = 2;

export interface HighSignalValidationPolicy {
  shouldValidate: boolean;
  minConfidence: number;
  maxChallengeRounds: number;
  rejectionReason?: string;
}

export function getHighSignalValidationPolicy(
  issue: Pick<RawIssue, 'category' | 'severity'>,
  defaultMaxChallengeRounds: number
): HighSignalValidationPolicy {
  if (isLowSignalSuggestion(issue)) {
    return {
      shouldValidate: false,
      minConfidence: 1,
      maxChallengeRounds: 0,
      rejectionReason: '低信号软建议：默认不进入验证或最终报告',
    };
  }

  if (isStrictSoftWarning(issue)) {
    return {
      shouldValidate: true,
      minConfidence: STRICT_WARNING_MIN_CONFIDENCE,
      maxChallengeRounds: Math.min(defaultMaxChallengeRounds, SOFT_WARNING_MAX_CHALLENGE_ROUNDS),
    };
  }

  return {
    shouldValidate: true,
    minConfidence: getMinConfidenceForValidation(issue.severity),
    maxChallengeRounds: defaultMaxChallengeRounds,
  };
}

export function shouldIncludeIssueInFinalReport(
  issue: Pick<ValidatedIssue, 'category' | 'severity' | 'final_confidence'>
): boolean {
  if (isLowSignalSuggestion(issue)) {
    return false;
  }

  if (isStrictSoftWarning(issue) && issue.final_confidence < STRICT_WARNING_REPORT_CONFIDENCE) {
    return false;
  }

  return true;
}

function isLowSignalSuggestion(issue: Pick<RawIssue, 'category' | 'severity'>): boolean {
  return issue.severity === 'suggestion' && LOW_SIGNAL_SUGGESTION_CATEGORIES.has(issue.category);
}

function isStrictSoftWarning(issue: Pick<RawIssue, 'category' | 'severity'>): boolean {
  return issue.severity === 'warning' && STRICT_WARNING_CATEGORIES.has(issue.category);
}

import { describe, it, expect, vi } from 'vitest';
import {
  buildValidationSystemPrompt,
  getValidationPromptConfig,
  VALIDATION_PROMPT_CONFIGS,
} from '../../src/review/prompts/validation.js';
import type { IssueCategory } from '../../src/review/types.js';

describe('Validation Prompts', () => {
  describe('VALIDATION_PROMPT_CONFIGS', () => {
    it('should have configs for all issue categories', () => {
      const categories: IssueCategory[] = [
        'style',
        'security',
        'logic',
        'performance',
        'maintainability',
      ];

      for (const category of categories) {
        expect(VALIDATION_PROMPT_CONFIGS[category]).toBeDefined();
        expect(VALIDATION_PROMPT_CONFIGS[category].category).toBe(category);
      }
    });

    it('should have validation focus for each category', () => {
      for (const config of Object.values(VALIDATION_PROMPT_CONFIGS)) {
        expect(config.validationFocus).toBeDefined();
        expect(config.validationFocus.length).toBeGreaterThan(0);
      }
    });

    it('should have rejection criteria for each category', () => {
      for (const config of Object.values(VALIDATION_PROMPT_CONFIGS)) {
        expect(config.rejectionCriteria).toBeDefined();
        expect(config.rejectionCriteria.length).toBeGreaterThan(0);
      }
    });

    it('should have additional system prompt for each category', () => {
      for (const config of Object.values(VALIDATION_PROMPT_CONFIGS)) {
        expect(config.additionalSystemPrompt).toBeDefined();
        expect(config.additionalSystemPrompt.length).toBeGreaterThan(0);
      }
    });
  });

  describe('buildValidationSystemPrompt', () => {
    it('should include base validation prompt', () => {
      const prompt = buildValidationSystemPrompt('security');
      // Should contain the base validation workflow
      expect(prompt).toContain('You are an expert code reviewer');
      expect(prompt).toContain('Validation workflow');
    });

    it('should include JSON format specification', () => {
      const prompt = buildValidationSystemPrompt('security');
      expect(prompt).toContain('validation_status');
      expect(prompt).toContain('grounding_evidence');
    });

    it('should include category-specific prompt for style', () => {
      const prompt = buildValidationSystemPrompt('style');
      expect(prompt).toContain('Style Issue Validation Rules');
      // Style-specific checks
      expect(prompt).toContain('Search similar files');
      expect(prompt).toContain('Check existing patterns');
    });

    it('should include category-specific prompt for security', () => {
      const prompt = buildValidationSystemPrompt('security');
      expect(prompt).toContain('Security Issue Validation Rules');
      // Security-specific checks
      expect(prompt).toContain('Trace data flow');
      expect(prompt).toContain('Check protection layers');
    });

    it('should include category-specific prompt for logic', () => {
      const prompt = buildValidationSystemPrompt('logic');
      expect(prompt).toContain('Logic Issue Validation Rules');
      // Logic-specific checks
      expect(prompt).toContain('Check tests');
      expect(prompt).toContain('Trace call chain');
    });

    it('should include category-specific prompt for performance', () => {
      const prompt = buildValidationSystemPrompt('performance');
      expect(prompt).toContain('Performance Issue Validation Rules');
      // Performance-specific checks (updated to match actual template content)
      expect(prompt).toContain('Analyze call frequency');
      expect(prompt).toContain('Check existing optimizations');
    });

    it('should include category-specific prompt for maintainability', () => {
      const prompt = buildValidationSystemPrompt('maintainability');
      expect(prompt).toContain('Maintainability Issue Validation Rules');
    });

    it('should produce different prompts for different categories', () => {
      const stylePrompt = buildValidationSystemPrompt('style');
      const securityPrompt = buildValidationSystemPrompt('security');
      const logicPrompt = buildValidationSystemPrompt('logic');

      // Should all have the base validation rules
      expect(stylePrompt).toContain('You are an expert code reviewer');
      expect(securityPrompt).toContain('You are an expert code reviewer');
      expect(logicPrompt).toContain('You are an expert code reviewer');

      // But should have different category-specific content
      expect(stylePrompt).not.toContain('Security Issue Validation Rules');
      expect(securityPrompt).not.toContain('Style Issue Validation Rules');
      expect(logicPrompt).not.toContain('Performance Issue Validation Rules');
    });

    it('uses behavior evidence instead of pattern counts in both validation modes', () => {
      for (const fastMode of [false, true]) {
        const prompt = buildValidationSystemPrompt('logic', { fastMode });
        expect(prompt).toContain('Repeated patterns alone do not prove a behavior is intended');
        expect(prompt).toContain(
          'A newly added URL, route, resource, or caller may introduce a risk'
        );
      }
    });
  });

  describe('getValidationPromptConfig', () => {
    it('should return correct config for each category', () => {
      expect(getValidationPromptConfig('style').category).toBe('style');
      expect(getValidationPromptConfig('security').category).toBe('security');
      expect(getValidationPromptConfig('logic').category).toBe('logic');
      expect(getValidationPromptConfig('performance').category).toBe('performance');
      expect(getValidationPromptConfig('maintainability').category).toBe('maintainability');
    });
  });

  describe('Style validation specific rules', () => {
    it('should emphasize checking existing patterns in project', () => {
      const config = getValidationPromptConfig('style');
      expect(config.validationFocus).toContain(
        'Check if the reported style matches existing project patterns'
      );
    });

    it('should have rejection criteria for project conventions', () => {
      const config = getValidationPromptConfig('style');
      expect(config.rejectionCriteria).toContain(
        'The problematic style is already widely used in the project (3+ instances)'
      );
    });
  });

  describe('Security validation specific rules', () => {
    it('should emphasize checking attack paths', () => {
      const config = getValidationPromptConfig('security');
      expect(config.validationFocus).toContain(
        'Check if security middleware or protective measures exist'
      );
    });

    it('should have rejection criteria for protected code paths', () => {
      const config = getValidationPromptConfig('security');
      expect(config.rejectionCriteria.some((r) => r.includes('validated/sanitized'))).toBe(true);
    });
  });

  describe('High-signal validation rules', () => {
    it('should reject maintainability suggestions that are optional simplifications', () => {
      const config = getValidationPromptConfig('maintainability');
      expect(
        config.rejectionCriteria.some((criterion) => criterion.includes('optional simplification'))
      ).toBe(true);
    });

    it('should require performance findings to show real bottleneck evidence', () => {
      const config = getValidationPromptConfig('performance');
      expect(
        config.rejectionCriteria.some((criterion) => criterion.includes('bottleneck evidence'))
      ).toBe(true);
    });
  });

  describe('Unknown categories', () => {
    it('should fall back to the base template instead of crashing', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const prompt = buildValidationSystemPrompt('documentation' as IssueCategory, {
        language: 'zh',
      });

      expect(prompt).toContain('You are an expert code reviewer');
      expect(prompt).toContain('Chinese (中文)');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('documentation'));

      warn.mockRestore();
    });

    it('should resolve unknown categories to a safe prompt config', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const config = getValidationPromptConfig('documentation' as IssueCategory);

      expect(config).toBeDefined();
      expect(config.additionalSystemPrompt).toBe('');
      expect(config.validationFocus).toEqual([]);

      warn.mockRestore();
    });

    it('should not treat prototype properties as category configs', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const config = getValidationPromptConfig('toString' as IssueCategory);

      expect(config.additionalSystemPrompt).toBe('');
      expect(config.validationFocus).toEqual([]);

      warn.mockRestore();
    });
  });
});

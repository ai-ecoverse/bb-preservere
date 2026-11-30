export const DEFAULT_FILTER_PATTERN = 'content[_ -]?filter|flagged for possible';

export interface FailureFacts {
  category: string | null;
  text: string | null;
}

export interface DetectOptions {
  pattern: RegExp | null;
  policyCategory: boolean;
}

export function compilePattern(source: string): RegExp | null {
  const trimmed = source.trim();
  if (trimmed.length === 0) return null;
  try {
    return new RegExp(trimmed, 'i');
  } catch {
    return null;
  }
}

export function isValidPattern(source: string): boolean {
  return source.trim().length === 0 || compilePattern(source) !== null;
}

export function isContentFiltered(facts: FailureFacts, options: DetectOptions): boolean {
  if (options.policyCategory && facts.category === 'policy') return true;
  if (options.pattern === null || facts.text === null) return false;
  return options.pattern.test(facts.text);
}

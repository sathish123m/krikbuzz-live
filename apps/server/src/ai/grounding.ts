export interface NumericFactSheet {
  numericTokens: Iterable<string>;
  facts?: readonly string[];
  text?: string;
}

export function extractNumericTokens(text: string): string[] {
  const withoutSeparators = text.replace(/(?<=\d),(?=\d)/g, '');
  return withoutSeparators.match(/\d+(?:\.\d+)?/g) ?? [];
}

export function buildNumericTokens(facts: readonly string[]): string[] {
  const tokens = new Set<string>();

  for (const fact of facts) {
    for (const token of extractNumericTokens(fact)) {
      tokens.add(token);
    }
  }

  return [...tokens];
}

export function normalizeGeneratedText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function allowedNumericTokens(factSheet: string | NumericFactSheet): Set<string> {
  if (typeof factSheet === 'string') {
    return new Set(extractNumericTokens(factSheet));
  }

  if (factSheet.numericTokens !== undefined) {
    return new Set(factSheet.numericTokens);
  }

  if (factSheet.facts !== undefined) {
    return new Set(buildNumericTokens(factSheet.facts));
  }

  if (factSheet.text !== undefined) {
    return new Set(extractNumericTokens(factSheet.text));
  }

  return new Set();
}

export function isGroundedInFactSheet(text: string, factSheet: string | NumericFactSheet): boolean {
  const allowed = allowedNumericTokens(factSheet);

  for (const token of extractNumericTokens(text)) {
    if (!allowed.has(token)) {
      return false;
    }
  }

  return true;
}

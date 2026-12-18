type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';

class EnglishPluralRules {
  select(value: number): PluralCategory {
    return value === 1 ? 'one' : 'other';
  }
}

const intl = Intl as unknown as { PluralRules?: unknown };
if (typeof intl.PluralRules !== 'function') intl.PluralRules = EnglishPluralRules;

import { describe, expect, it } from 'vitest';
import {
  classifyField,
  classifyForm,
  computeLuhnCheckDigit,
  computeVerhoeffCheckDigit,
  isValidLuhn,
  isValidVerhoeff,
  type FormSchema
} from './index';
import { buildSyntheticTestSet } from './syntheticDataset';

describe('Pattern & checksum validators (TRD 5.1)', () => {
  it('validates Verhoeff check digits and rejects single-digit/transposition errors', () => {
    const aadhaar = `23456789012${computeVerhoeffCheckDigit('23456789012')}`;
    expect(isValidVerhoeff(aadhaar)).toBe(true);
    const badDigit = `${aadhaar.slice(0, -1)}${(Number(aadhaar.at(-1)) + 1) % 10}`;
    expect(isValidVerhoeff(badDigit)).toBe(false);
    const transposed = `${aadhaar.slice(0, 2)}${aadhaar[3]}${aadhaar[2]}${aadhaar.slice(4)}`;
    expect(isValidVerhoeff(transposed)).toBe(false);
  });

  it('validates Luhn check digits and rejects invalid or repeated-digit cards', () => {
    const card = `453214880343646${computeLuhnCheckDigit('453214880343646')}`;
    expect(isValidLuhn(card)).toBe(true);
    const badCard = `${card.slice(0, -1)}${(Number(card.at(-1)) + 3) % 10}`;
    expect(isValidLuhn(badCard)).toBe(false);
    expect(isValidLuhn('0000000000000000')).toBe(false);
  });
});

describe('Sensitive-Data Classifier rules (TRD 5.1 & 6)', () => {
  it('applies schema tags and lets highest level win when L3 pattern is inside lower-tagged field', () => {
    const result = classifyForm(
      {
        theme: { level: 'L0', category: 'public' },
        notes: { level: 'L1', category: 'internal' }
      },
      {
        theme: 'dark',
        notes: 'User PAN is ABCDE1234F'
      }
    );

    expect(result.theme).toEqual({
      level: 'L0',
      category: 'public',
      detector: 'tag',
      confidence: 1.0
    });
    expect(result.notes?.level).toBe('L3');
    expect(result.notes?.category).toBe('pan');
    expect(result.notes?.detector).toBe('pattern');
  });

  it('defaults unknown untagged fields to L2 without over-promoting', () => {
    const result = classifyField('customField', 'just some plain text');
    expect(result).toEqual({
      level: 'L2',
      category: 'unknown',
      detector: 'default',
      confidence: 1.0
    });
  });

  it('promotes detector outputs with confidence < 0.7 by one level (fail closed)', () => {
    const l0Promoted = classifyField('banner', 'hello', {
      level: 'L0',
      category: 'public',
      confidence: 0.6
    });
    const l1Promoted = classifyField('metric', 10, {
      level: 'L1',
      category: 'internal',
      confidence: 0.5
    });
    const l2Promoted = classifyField('note', 'personal', {
      level: 'L2',
      category: 'personal',
      confidence: 0.69
    });
    const l3Capped = classifyField('secret', 'raw', {
      level: 'L3',
      category: 'health',
      confidence: 0.2
    });

    expect(l0Promoted.level).toBe('L1');
    expect(l1Promoted.level).toBe('L2');
    expect(l2Promoted.level).toBe('L3');
    expect(l3Capped.level).toBe('L3');
  });

  it('detects email, +91 phone, and IFSC at L2', () => {
    const map = classifyForm(
      {},
      {
        email: 'asha.rao@example.in',
        phone: '+91 9876543210',
        ifsc: 'HDFC0001234'
      }
    );
    expect(map.email?.level).toBe('L2');
    expect(map.email?.category).toBe('email');
    expect(map.phone?.level).toBe('L2');
    expect(map.phone?.category).toBe('phone');
    expect(map.ifsc?.level).toBe('L2');
    expect(map.ifsc?.category).toBe('ifsc');
  });
});

describe('Synthetic dataset L3 precision, recall & form latency', () => {
  it('achieves >= 95% precision and >= 95% recall on L3 across positive, negative, and near-miss cases', () => {
    const dataset = buildSyntheticTestSet();
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;

    for (const tc of dataset) {
      const actual = classifyField(tc.fieldName, tc.value, tc.tag);
      const expectedL3 = tc.expectedLevel === 'L3';
      const actualL3 = actual.level === 'L3';

      if (expectedL3 && actualL3) tp += 1;
      else if (!expectedL3 && actualL3) fp += 1;
      else if (expectedL3 && !actualL3) fn += 1;
      else tn += 1;

      expect(actual.level, `Case ${tc.id} (${tc.fieldName})`).toBe(tc.expectedLevel);
      if (tc.expectedCategory) {
        expect(actual.category, `Category for ${tc.id}`).toBe(tc.expectedCategory);
      }
    }

    const precision = tp / (tp + fp);
    const recall = tp / (tp + fn);
    console.info(
      `[Classifier L3 Metrics] total=${dataset.length} TP=${tp} FP=${fp} FN=${fn} TN=${tn} precision=${(precision * 100).toFixed(2)}% recall=${(recall * 100).toFixed(2)}%`
    );

    expect(precision).toBeGreaterThanOrEqual(0.95);
    expect(recall).toBeGreaterThanOrEqual(0.95);
  });

  it('classifies a full multi-field form in < 50 ms', () => {
    const schema: FormSchema = {
      language: { level: 'L0', category: 'public' },
      name: { level: 'L2', category: 'name' },
      dob: { level: 'L3', category: 'dob' },
      weightKg: { level: 'L3', category: 'health' },
      heightCm: { level: 'L3', category: 'health' },
      bp: { level: 'L3', category: 'health' },
      conditions: { level: 'L3', category: 'health' },
      salary: { level: 'L3', category: 'salary' }
    };
    const values = {
      language: 'en-IN',
      name: 'Asha Rao',
      dob: '1991-04-12',
      weightKg: 78,
      heightCm: 168,
      bp: '138/88',
      conditions: ['type-2 diabetes'],
      salary: 120000,
      pan: 'ABCDE1234F',
      aadhaar: `23456789012${computeVerhoeffCheckDigit('23456789012')}`,
      card: `453214880343646${computeLuhnCheckDigit('453214880343646')}`,
      email: 'asha.rao@example.in',
      phone: '+91 9876543210',
      ifsc: 'HDFC0001234',
      notes: 'Synthetic test note without extra PII'
    };

    // Warm-up JIT once, then measure 100 form classifications and assert both single & average < 50 ms
    classifyForm(schema, values);
    const iterations = 100;
    const start = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      classifyForm(schema, values);
    }
    const avgMs = (performance.now() - start) / iterations;

    const singleStart = performance.now();
    const map = classifyForm(schema, values);
    const singleMs = performance.now() - singleStart;

    console.info(
      `[Classifier Latency] single=${singleMs.toFixed(3)}ms avg100=${avgMs.toFixed(3)}ms (budget < 50ms)`
    );

    expect(Object.keys(map).length).toBe(15);
    expect(singleMs).toBeLessThan(50);
    expect(avgMs).toBeLessThan(50);
  });
});

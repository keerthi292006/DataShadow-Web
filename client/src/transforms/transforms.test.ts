import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultRegistry } from '../registry';
import { dispatchLocalFunction } from '../runtime/functions';
import type {
  RuntimeWorker,
  RuntimeWorkerRequest,
  RuntimeWorkerResponse
} from '../runtime';
import {
  applyTransforms,
  createPrivacyBudget,
  createVaultKey,
  IncompleteRemotePayloadError,
  sampleLaplace
} from './index';

const healthFeature = defaultRegistry.get('health-risk-check')!;

class DispatchingWorker implements RuntimeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;

  postMessage(request: RuntimeWorkerRequest): void {
    void dispatchLocalFunction(request.functionId, request.input).then(
      (output) => {
        const response: RuntimeWorkerResponse = {
          id: request.id,
          ok: true,
          output
        };
        this.onmessage?.(new MessageEvent('message', { data: response }));
      },
      (error: unknown) => {
        const response: RuntimeWorkerResponse = {
          id: request.id,
          ok: false,
          error: error instanceof Error ? error.message : 'Local function failed.'
        };
        this.onmessage?.(new MessageEvent('message', { data: response }));
      }
    );
  }

  terminate(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TRD 5.5 and 8 Transform Pipeline', () => {
  it('derives health outputs in the worker runtime and keeps only policy-approved bands', async () => {
    vi.stubGlobal('Worker', DispatchingWorker);
    const result = await applyTransforms(
      healthFeature,
      {
        dob: '1991-04-12',
        weightKg: 78,
        heightCm: 168,
        bp: '138/88',
        conditions: ['type-2 diabetes']
      },
      {
        bucketHierarchy: {
          ageBand: { '30-39': { count: 100 } },
          bmiBand: { '25-29.9': { count: 60 } },
          riskBucket: { MEDIUM: { count: 30 } }
        }
      }
    );

    expect(result.payload).toEqual({
      ageBand: '30-39',
      bmiBand: '25-29.9',
      riskBucket: 'MEDIUM'
    });
    expect(result.localData).toMatchObject({ age: 35, bmi: 27.6, riskScore: 0.62 });
    expect(result.log.map((entry) => entry.transform)).toEqual([
      'derive',
      'generalize',
      'generalize',
      'suppress'
    ]);
    expect(JSON.stringify(result.log)).not.toContain('1991-04-12');
  });

  it('coarsens sparse buckets to a parent with at least k=10', async () => {
    const feature = {
      ...healthFeature,
      localFunction: null,
      transforms: ['generalize', 'suppress'] as const,
      remoteNeeds: ['ageBand'],
      inputs: { dob: { level: 'L3' as const, category: 'dob' } }
    };
    const result = await applyTransforms(
      feature,
      { ageBand: '18-29' },
      {
        bucketHierarchy: {
          ageBand: {
            '18-29': { count: 5, parent: '18-39' },
            '18-39': { count: 12 }
          }
        }
      }
    );
    expect(result.payload).toEqual({ ageBand: '18-39' });
    expect(result.log).toContainEqual({
      transform: 'generalize',
      outcome: 'coarsened',
      fields: ['ageBand']
    });
  });

  it('fails closed when no approved k-anonymous bucket can be established', async () => {
    await expect(
      applyTransforms(
        {
          ...healthFeature,
          localFunction: null,
          transforms: ['generalize', 'suppress'],
          remoteNeeds: ['ageBand']
        },
        { ageBand: '18-29' },
        { bucketHierarchy: { ageBand: { '18-29': { count: 3 } } } }
      )
    ).rejects.toMatchObject({
      name: 'IncompleteRemotePayloadError',
      missingFields: ['ageBand']
    });
    await expect(
      applyTransforms(
        {
          ...healthFeature,
          localFunction: null,
          transforms: ['generalize', 'suppress'],
          remoteNeeds: ['ageBand']
        },
        { ageBand: '18-29' }
      )
    ).rejects.toBeInstanceOf(IncompleteRemotePayloadError);
  });

  it('uses the injected OPRF tokenizer and never exposes raw identifiers in the payload or log', async () => {
    const feature = defaultRegistry.get('duplicate-identity-check')!;
    const tokenizeValue = vi.fn(async () => 'opaque-synthetic-token');
    const result = await applyTransforms(
      feature,
      {
        email: 'synthetic@example.test',
        aadhaar: '000000000000'
      },
      {
        tokenizationMappings: [{ sourceField: 'aadhaar', outputField: 'token' }],
        tokenizeValue
      }
    );

    expect(tokenizeValue).toHaveBeenCalledWith('000000000000');
    expect(result.payload).toEqual({ token: 'opaque-synthetic-token' });
    expect(JSON.stringify(result.log)).not.toContain('000000000000');
    await expect(applyTransforms(feature, { aadhaar: '000000000000' })).rejects.toThrow(
      /OPRF-backed token provider/
    );
  });

  it('adds bounded Laplace noise at epsilon 1 and enforces the session budget', async () => {
    const feature = {
      ...defaultRegistry.get('recommendations')!,
      transforms: ['dp', 'suppress'] as const,
      remoteNeeds: ['interestVector']
    };
    const budget = createPrivacyBudget(1);
    const result = await applyTransforms(
      feature,
      {
        interestVector: [0.25, 0.75],
        browsingHistory: ['synthetic-only']
      },
      {
        dpFields: ['interestVector'],
        privacyBudget: budget,
        randomSource: () => 0.5
      }
    );
    expect(result.payload).toEqual({ interestVector: [0.25, 0.75] });
    expect(budget.spentEpsilon).toBe(1);
    expect(sampleLaplace(1, 1, () => 0.5)).toBeCloseTo(0);

    await expect(
      applyTransforms(
        feature,
        { interestVector: [0.25, 0.75] },
        {
          dpFields: ['interestVector'],
          privacyBudget: budget,
          randomSource: () => 0.5
        }
      )
    ).rejects.toThrow(/privacy budget is exhausted/);

    const bounded = await applyTransforms(
      feature,
      { interestVector: [0.2] },
      {
        dpFields: ['interestVector'],
        privacyBudget: createPrivacyBudget(1),
        randomSource: () => 1
      }
    );
    expect(bounded.payload.interestVector).toEqual([1]);
  });

  it('persists epsilon spend across privacy-budget instances for the same session store', () => {
    let stored: string | null = null;
    const store = {
      get: () => stored,
      set: (value: string) => {
        stored = value;
      }
    };
    const first = createPrivacyBudget(5, store);
    expect(first.spend(2)).toBe(true);

    const afterReload = createPrivacyBudget(5, store);
    expect(afterReload.spentEpsilon).toBe(2);
    expect(afterReload.spend(3)).toBe(true);
    expect(afterReload.spend(0.1)).toBe(false);
  });

  it('encrypts local fields with non-extractable AES-GCM keys and excludes them from remote data', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const key = await createVaultKey();
    const feature = {
      ...healthFeature,
      localFunction: null,
      transforms: ['encrypt'] as const,
      inputs: { notes: { level: 'L3' as const, category: 'health' } },
      remoteNeeds: []
    };
    const rawNotes = 'synthetic local note';
    const result = await applyTransforms(
      feature,
      { notes: rawNotes },
      { encryptionKey: key, encryptFields: ['notes'] }
    );

    expect(key.extractable).toBe(false);
    expect(result.payload).toEqual({});
    const encryptedNotes = result.encryptedLocalData.notes;
    expect(encryptedNotes).toBeDefined();
    if (!encryptedNotes) {
      throw new Error('Expected the local note to be encrypted.');
    }
    expect(encryptedNotes.algorithm).toBe('AES-GCM');
    const plaintext = await webcrypto.subtle.decrypt(
      { name: 'AES-GCM', iv: encryptedNotes.iv },
      key,
      encryptedNotes.ciphertext
    );
    expect(new TextDecoder().decode(plaintext)).toBe(JSON.stringify(rawNotes));
    expect(JSON.stringify(result.log)).not.toContain(rawNotes);
  });

  it('removes raw L2/L3 values even if a malformed remoteNeeds list names them', async () => {
    const feature = {
      ...healthFeature,
      localFunction: null,
      transforms: ['suppress'] as const,
      inputs: { dob: { level: 'L3' as const, category: 'dob' } },
      remoteNeeds: ['dob']
    };
    await expect(applyTransforms(feature, { dob: '1991-04-12' })).rejects.toMatchObject({
      name: 'IncompleteRemotePayloadError',
      missingFields: ['dob']
    });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeBmiBudget, computeHealthRisk, computeLoanEligibility } from './functions';
import {
  LocalRuntimePool,
  RUNTIME_TIMEOUT_MS,
  type RuntimeWorker,
  type RuntimeWorkerRequest,
  type RuntimeWorkerResponse,
  workerPoolSize
} from './index';
import { getNumericBackend } from './numeric';

class FakeWorker implements RuntimeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly requests: RuntimeWorkerRequest[] = [];

  constructor(private readonly responds = true) {}

  postMessage(message: RuntimeWorkerRequest): void {
    this.requests.push(message);
    if (this.responds) {
      queueMicrotask(() => {
        const response: RuntimeWorkerResponse = {
          id: message.id,
          ok: true,
          output: { taskId: message.id }
        };
        this.onmessage?.(new MessageEvent('message', { data: response }));
      });
    }
  }

  terminate(): void {}
}

const HEALTH_EXAMPLE = {
  dob: '1991-04-12',
  weightKg: 78,
  heightCm: 168,
  bp: '138/88',
  conditions: ['type-2 diabetes'],
  today: '2026-04-12'
};

const LOAN_BASE = {
  dob: '2000-12-03',
  pan: 'ABCDE1234F',
  monthlyIncome: 50_000,
  existingEmis: 10_000,
  requestedLoanAmount: 500_000,
  tenureMonths: 36,
  bankStatementSummary: 20_000,
  today: '2026-12-03'
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TRD 5.4 Local Runtime', () => {
  it('sizes the worker pool to max(1, cores - 1)', () => {
    expect(workerPoolSize(undefined)).toBe(1);
    expect(workerPoolSize(1)).toBe(1);
    expect(workerPoolSize(2)).toBe(1);
    expect(workerPoolSize(8)).toBe(7);
  });

  it('runs concurrent jobs with no more workers than the computed pool size', async () => {
    const workers: FakeWorker[] = [];
    const pool = new LocalRuntimePool({
      hardwareConcurrency: 4,
      workerFactory: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      }
    });

    const results = await Promise.all(
      Array.from({ length: 7 }, () =>
        pool.execute('computeBmiBudget', { weightKg: 70, heightCm: 175 })
      )
    );

    expect(pool.maxWorkers).toBe(3);
    expect(workers).toHaveLength(3);
    expect(results).toHaveLength(7);
    pool.dispose();
  });

  it('times out a worker task at 2 seconds and invokes replanning', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker(false);
    const decision = {
      route: 'BLOCKED' as const,
      reason: 'Worker timeout; do not send raw input.',
      transforms: []
    };
    const replan = vi.fn(() => decision);
    const pool = new LocalRuntimePool({
      hardwareConcurrency: 2,
      workerFactory: () => worker
    });

    const execution = pool.execute(
      'computeBmiBudget',
      { weightKg: 70, heightCm: 175 },
      { replan }
    );
    expect(pool.timeoutMs).toBe(RUNTIME_TIMEOUT_MS);
    const rejection = expect(execution).rejects.toMatchObject({
      failure: { kind: 'timeout', functionId: 'computeBmiBudget' },
      replannedDecision: decision
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await rejection;
    expect(replan).toHaveBeenCalledOnce();
    pool.dispose();
  });

  it('fails closed instead of computing on the UI thread when workers are unavailable', async () => {
    const pool = new LocalRuntimePool({
      hardwareConcurrency: 1,
      workerFactory: null
    });
    const replannedDecision = {
      route: 'BLOCKED' as const,
      reason: 'Workers are unavailable; local execution is blocked.',
      transforms: []
    };

    await expect(
      pool.execute(
        'computeBmiBudget',
        { weightKg: 70, heightCm: 175 },
        { replan: () => replannedDecision }
      )
    ).rejects.toMatchObject({
      failure: { kind: 'worker-error' },
      replannedDecision
    });
  });

  it('computes health outputs from local inputs and matches the TRD worked example', async () => {
    const result = await computeHealthRisk(HEALTH_EXAMPLE);
    expect(result).toEqual({
      age: 35,
      ageBand: '30-39',
      bmi: 27.6,
      bmiBand: '25-29.9',
      riskScore: 0.62,
      riskBucket: 'MEDIUM'
    });
  });

  it('computes the BMI and budget locally without returning raw input fields', async () => {
    const result = await computeBmiBudget({
      weightKg: 70,
      heightCm: 175,
      monthlyIncome: 80_000,
      monthlyExpenses: 50_000
    });
    expect(result).toEqual({
      bmi: 22.9,
      bmiBand: '18.5-24.9',
      budgetRatio: 0.625,
      monthlySurplus: 30_000
    });
    expect(Object.keys(result)).not.toContain('monthlyIncome');
  });

  it('computes loan eligibility using PAN, age, DTI, EMI and bank-summary checks', async () => {
    const result = await computeLoanEligibility(LOAN_BASE);
    expect(result.panValid).toBe(true);
    expect(result.age).toBe(26);
    expect(result.incomeBand).toBe('50K-1L');
    expect(result.dtiBand).toBe('MODERATE');
    expect(result.indicativeEmi).toBeCloseTo(16_607, 0);
    expect(result.eligible).toBe(true);
  });

  it('keeps compute work under 500 ms and yields the event loop within 100 ms', async () => {
    const start = performance.now();
    const uiYield = new Promise<number>((resolve) => {
      setTimeout(() => resolve(performance.now() - start), 0);
    });
    await Promise.all([
      computeHealthRisk(HEALTH_EXAMPLE),
      computeLoanEligibility(LOAN_BASE),
      computeBmiBudget({ weightKg: 70, heightCm: 175 })
    ]);
    const computeMs = performance.now() - start;
    expect(await uiYield).toBeLessThan(100);
    expect(computeMs).toBeLessThan(500);
    expect(getNumericBackend()).toBe('wasm');
  });

  it('rejects worker failures with an explicit re-plan result', async () => {
    const worker: RuntimeWorker = {
      onmessage: null,
      onerror: null,
      postMessage() {
        queueMicrotask(() => {
          this.onerror?.(new ErrorEvent('error'));
        });
      },
      terminate() {}
    };
    const replannedDecision = {
      route: 'BLOCKED' as const,
      reason: 'Worker failed; execution is blocked.',
      transforms: []
    };
    const pool = new LocalRuntimePool({
      hardwareConcurrency: 2,
      workerFactory: () => worker
    });
    await expect(
      pool.execute(
        'computeBmiBudget',
        { weightKg: 70, heightCm: 175 },
        { replan: () => replannedDecision }
      )
    ).rejects.toMatchObject({ replannedDecision });
    pool.dispose();
  });

  it('fails closed with a blocked decision if no replanning callback is supplied', async () => {
    const worker: RuntimeWorker = {
      onmessage: null,
      onerror: null,
      postMessage() {
        queueMicrotask(() => this.onerror?.(new ErrorEvent('error')));
      },
      terminate() {}
    };
    const pool = new LocalRuntimePool({
      hardwareConcurrency: 2,
      workerFactory: () => worker
    });

    await expect(
      pool.execute('computeBmiBudget', { weightKg: 70, heightCm: 175 })
    ).rejects.toMatchObject({
      replannedDecision: {
        route: 'BLOCKED',
        transforms: []
      }
    });
    pool.dispose();
  });
});

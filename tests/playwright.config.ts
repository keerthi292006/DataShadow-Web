import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: ['parity/**/*.spec.ts', 'offline/**/*.spec.ts', 'privacy-leak/**/*.spec.ts'],
  use: {
    baseURL: 'http://127.0.0.1:4173'
  }
});

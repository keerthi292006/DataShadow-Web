import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import featureSchema from '../server/manifests/features.schema.json';
import { validateFeaturesManifest } from './src/registry/schema';

function validateManifestsPlugin(): Plugin {
  const ajv = new Ajv2020({ allErrors: true });
  const validateJsonSchema = ajv.compile(featureSchema);

  return {
    name: 'datashadow-validate-manifests',
    buildStart() {
      const manifestPath = resolve(__dirname, '../server/manifests/features.json');
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      if (!validateJsonSchema(parsed)) {
        throw new Error(
          `Invalid feature manifest JSON Schema: ${ajv.errorsText(validateJsonSchema.errors)}`
        );
      }
      validateFeaturesManifest(parsed);
    }
  };
}

export default defineConfig({
  plugins: [react(), validateManifestsPlugin()],
  assetsInclude: ['**/*.wasm'],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8000',
      '/health': 'http://127.0.0.1:8000'
    }
  },
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx']
  }
});

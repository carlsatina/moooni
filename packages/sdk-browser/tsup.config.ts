import { defineConfig } from 'tsup';

export default defineConfig([
  { entry: { index: 'src/index.ts' }, format: ['esm', 'cjs'], dts: true, minify: true, sourcemap: true, target: 'es2019', clean: true },
  // Script-tag build: window.Moooni
  { entry: { moooni: 'src/index.ts' }, format: ['iife'], globalName: 'Moooni', minify: true, target: 'es2019', footer: { js: 'Moooni=Moooni.default;' } },
]);

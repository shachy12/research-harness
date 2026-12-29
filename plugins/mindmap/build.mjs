// Bundles the plugin into dist/: server.mjs (its tools) and page/ (its tab). `--watch` keeps going.
import fs from 'node:fs';
import { context } from 'esbuild';

const watch = process.argv.includes('--watch');
fs.mkdirSync('dist/page', { recursive: true });
fs.copyFileSync('src/page.html', 'dist/page/index.html');

const common = { bundle: true, logLevel: 'info', minify: !watch };
const builds = await Promise.all([
  context({ ...common, entryPoints: ['src/server.ts'], outfile: 'dist/server.mjs', platform: 'node', format: 'esm', target: 'node24' }),
  context({
    ...common, entryPoints: ['src/page.tsx'], outfile: 'dist/page/page.js', platform: 'browser', format: 'esm', target: 'es2023', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' },
  }),
]);
for (const build of builds) {
  if (watch) await build.watch();
  else {
    await build.rebuild();
    await build.dispose();
  }
}

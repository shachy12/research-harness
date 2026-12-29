// Copies the built-in plugins, built, to `out` for a packaged app: each one's plugin.json and dist/,
// and api/ with the runner in one file (a packaged app has no node_modules). Used by the builds of
// apps/cli and apps/desktop.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = fileURLToPath(new URL('.', import.meta.url));

export async function packPlugins(out) {
  fs.rmSync(out, { recursive: true, force: true });
  await build({
    entryPoints: [path.join(here, 'api/runner.ts')],
    outfile: path.join(out, 'api/runner.mjs'),
    bundle: true, platform: 'node', target: 'node24', format: 'esm', logLevel: 'info',
    // Some bundled packages are CommonJS and call require().
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  fs.copyFileSync(path.join(here, 'api/page.js'), path.join(out, 'api/page.js'));
  // What Claude reads when it makes a plugin with the user (apps/server/src/plugins/builder.ts).
  for (const file of ['README.md', 'api/plugin.ts', 'api/page.d.ts', 'api/page.js', ...['plugin.json', 'package.json', 'build.mjs', 'tsconfig.json', 'src'].map((f) => `mindmap/${f}`)]) {
    fs.cpSync(path.join(here, file), path.join(out, 'reference', file), { recursive: true, filter: (f) => !f.endsWith('.test.ts') });
  }
  for (const name of fs.readdirSync(here)) {
    const folder = path.join(here, name);
    if (!fs.existsSync(path.join(folder, 'plugin.json'))) continue;
    execSync('npm run build', { cwd: folder, stdio: 'inherit' });
    fs.cpSync(path.join(folder, 'dist'), path.join(out, name, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(folder, 'plugin.json'), path.join(out, name, 'plugin.json'));
  }
}

import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { documentBody, pages } from './pages.mjs';
import { writeWebLicenseNotices } from '../../scripts/package-licenses.mjs';

export async function buildDocumentation(output) {
  try { createRequire(import.meta.url).resolve('vitepress'); } catch {
    throw new Error('Install the locked documentation dependencies with npm ci --prefix site/docs');
  }
  const { build } = await import('vitepress');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const source = resolve(root, 'build/docs-source');
  await rm(source, { recursive: true, force: true });
  for (const page of pages) {
    const target = resolve(source, page.path);
    await mkdir(dirname(target), { recursive: true });
    const markdown = await readFile(resolve(root, page.source), 'utf8');
    await writeFile(target, documentBody(markdown, page.source));
  }
  await cp(resolve(root, 'docs/assets'), resolve(source, 'assets'), { recursive: true });
  const outDir = output ?? resolve(root, 'build/site/docs');
  await build(resolve(root, 'site/docs'), { outDir });
  await cp(resolve(root, 'public/favicon.svg'), resolve(outDir, 'favicon.svg'));
  const notices = resolve(outDir, 'third-party-licenses.txt');
  // The default theme with local search ships these runtimes; the Vite build tool stays local.
  writeWebLicenseNotices(resolve(root, 'site/docs'), notices,
    ['vue', '@vueuse/core', '@vueuse/integrations', 'focus-trap', 'mark.js', 'minisearch']);
  await appendFile(notices, '\nVitePress (MIT)\n\n' + await readFile(resolve(root, 'site/docs/node_modules/vitepress/LICENSE'), 'utf8'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDocumentation(process.argv[2] && resolve(process.argv[2]));
}

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// 3.0 guide images have one source: production components in the dev catalogue.
// The maintenance branch owns its 2.x screenshots and README film stills.
const { positionals } = parseArgs({ allowPositionals: true });
if (positionals.length > 1) throw new Error('Usage: node scripts/update-guide-images.mjs [dev-origin]');
const preview = new URL('/__tooltip-preview?channel-room&layout=full', positionals[0] || 'http://127.0.0.1:8787');
const output = fileURLToPath(new URL('../docs/assets/guide/', import.meta.url));
const browser = process.env.AGENT_BROWSER_PATH || (process.platform === 'win32'
  ? join(process.env.APPDATA, 'npm/node_modules/agent-browser/bin/agent-browser-win32-x64.exe')
  : 'agent-browser');
const session = `piik-guide-images-${process.pid}`;

async function execute(command, args, timeout = 30000) {
  const child = spawn(command, args, { windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  // A newly launched browser daemon can inherit these pipes after its CLI exits.
  child.stdout.destroy(); child.stderr.destroy();
  if (code !== 0) throw new Error(stderr || stdout || `${command} exited with ${code}`);
  return stdout;
}
const run = async (...args) => {
  const result = JSON.parse(await execute(browser, ['--session', session, '--json', ...args]));
  if (!result.success) throw new Error(result.error);
  return result.data;
};
const evaluate = script => run('eval', '-b', Buffer.from(script).toString('base64'));

async function capture(selector, name) {
  await run('wait', selector);
  await run('mouse', 'move', '1', '1');
  await evaluate(`(async () => {
    const target = document.querySelector(${JSON.stringify(selector)});
    await document.fonts.ready;
    await Promise.all(Array.from(target.querySelectorAll('img')).map(img => img.decode()));
    await Promise.all(target.getAnimations({ subtree: true })
      .filter(animation => animation.timeline === document.timeline && animation.effect?.getComputedTiming().iterations !== Infinity)
      .map(animation => animation.finished.catch(() => {})));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()`);
  const isolation = (await evaluate(`(() => {
    const guide = document.querySelector('.c3-room-preview');
    const target = document.querySelector(${JSON.stringify(selector)});
    const previous = [guide, target].map(node => [node.style.getPropertyValue('visibility'), node.style.getPropertyPriority('visibility')]);
    guide.style.visibility = 'hidden'; target.style.visibility = 'visible';
    return previous;
  })()`)).result;
  try {
    await run('screenshot', selector, join(output, `${name}.png`));
  } finally {
    await evaluate(`(() => {
      const nodes = [document.querySelector('.c3-room-preview'), document.querySelector(${JSON.stringify(selector)})];
      ${JSON.stringify(isolation)}.forEach(([value, priority], index) => nodes[index]?.style.setProperty('visibility', value, priority));
    })()`);
  }
  console.log(`${name}.png`);
}

await execute(process.execPath, [fileURLToPath(import.meta.resolve('tsx/cli')), '--tsconfig',
  fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
  fileURLToPath(new URL('./update-guide-diagrams.tsx', import.meta.url))]);
try {
  await run('set', 'viewport', '1280', '760');
  for (const theme of ['light', 'dark']) {
    await run('set', 'media', theme, 'reduced-motion');
    for (const [lang, locale] of [['en', 'en'], ['zh', 'zh-CN']]) {
      await run('open', preview.href);
      await evaluate(`localStorage.setItem("piik:ui-lang", ${JSON.stringify(lang)}); localStorage.setItem("piik:ui-theme", ${JSON.stringify(theme)})`);
      await run('reload');
      await run('wait', '.c3-room-preview .c3-voice-dock-rooms');
      await run('wait', '--fn', `document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
      await run('click', '.c3-room-item[data-selected] .c3-room-lead button[aria-expanded="false"]');
      await run('click', '#c3-companion-trigger[aria-expanded=false]');
      await run('wait', '#c3-people-tab[aria-selected=true]');
      await capture('.c3-room-preview > .c3-app', `channel-room.${locale}${theme === 'dark' ? '.dark' : ''}`);
    }
  }
} finally {
  await run('close');
}

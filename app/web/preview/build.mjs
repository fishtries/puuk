// Run with node preview/build.mjs from app/web. The file opens offline.
import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
const root = fileURLToPath(new URL(process.argv.includes('--desktop') ? '../desktop/' : '.', import.meta.url));
const result = await build({
  root,
  configFile: false,
  publicDir: false,
  build: {
    write: false,
    assetsInlineLimit: Infinity,
    lib: { entry: root + 'main.jsx', name: 'PuukPreview', formats: ['iife'] },
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
});
const files = [result].flat().flatMap((r) => r.output);
const html = (await readFile(root + 'index.html', 'utf8'))
  .replace(
    '</head>',
    () => '<style>' + files.find((x) => x.fileName.endsWith('.css')).source + '</style></head>',
  )
  .replace(
    /<script.*?<\/script>/,
    () =>
      '<script>' +
      files.find((x) => x.type === 'chunk').code.replaceAll('</script', '<\\/script') +
      '</script>',
  );
await mkdir(root + 'dist', { recursive: true });
await writeFile(root + 'dist/Puuk.html', html);

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');

console.log('[buildPages] Running Vite build with VITE_DISABLE_MINT=true...');
const res = spawnSync(process.execPath, [viteBin, 'build'], {
  cwd: rootDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    VITE_DISABLE_MINT: 'true',
    VITE_PAGES_CDN_LLM: 'true',
  },
});

if (res.status !== 0) {
  process.exit(res.status || 1);
}

// Remove unused source assets from dist/ so GitHub Pages deploys only runtime files
const unusedPaths = [
  'textures',
  'model/face-down',
  'model/face-up',
  'model/walking',
  'model/drunk-pack',
  'model/male-locomotion-pack',
  'model/picking-up',
  'model/old-man/Old Russian Guy.Fbx',
  'model/old-man/textures',
  'model/warehouse/Warehouse.fbx',
  'models/smollm2-135m',
];

for (const rel of unusedPaths) {
  const full = path.join(distDir, rel);
  if (fs.existsSync(full)) {
    fs.rmSync(full, { recursive: true, force: true });
    console.log(`[buildPages] Pruned unused dist/${rel}`);
  }
}

const whTexDir = path.join(distDir, 'model', 'warehouse', 'textures');
if (fs.existsSync(whTexDir)) {
  for (const name of fs.readdirSync(whTexDir)) {
    if (name.startsWith('WetConcrete_')) {
      fs.rmSync(path.join(whTexDir, name), { force: true });
      console.log(`[buildPages] Pruned unused dist/model/warehouse/textures/${name}`);
    }
  }
}

fs.writeFileSync(path.join(distDir, '.nojekyll'), '');

let totalBytes = 0;
let maxBytes = 0;
let maxFile = '';
const MAX_LIMIT = 99 * 1024 * 1024;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      const sz = fs.statSync(full).size;
      totalBytes += sz;
      if (sz > maxBytes) {
        maxBytes = sz;
        maxFile = path.relative(distDir, full);
      }
      if (sz > MAX_LIMIT) {
        console.error(`[buildPages] ERROR: ${path.relative(distDir, full)} is ${(sz / 1048576).toFixed(2)} MB (> 99 MB limit)`);
        process.exit(1);
      }
    }
  }
}

walk(distDir);
console.log(
  `[buildPages] Ready! Total dist/: ${(totalBytes / 1048576).toFixed(2)} MB | Largest file: ${maxFile} (${(maxBytes / 1048576).toFixed(2)} MB)`
);

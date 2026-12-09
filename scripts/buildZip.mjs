import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
const modelCheck = path.join(rootDir, 'public', 'models', 'smollm2-135m', 'onnx', 'model_quantized.onnx');
const zipPath = path.join(rootDir, 'the-generative-artist.zip');
const MAX_ZIP_MB = 250;

if (!fs.existsSync(modelCheck)) {
  console.log('[buildZip] Bundled SmolLM2-135M model missing, fetching...');
  const dl = spawnSync(process.execPath, [path.join(__dirname, 'fetchDirectorModel.mjs')], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (dl.status !== 0) process.exit(dl.status || 1);
}

console.log('[buildZip] Running Vite build (VITE_DISABLE_MINT=true)...');
const res = spawnSync(process.execPath, [viteBin, 'build'], {
  cwd: rootDir,
  stdio: 'inherit',
  env: { ...process.env, VITE_DISABLE_MINT: 'true' },
});
if (res.status !== 0) process.exit(res.status || 1);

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
];
for (const rel of unusedPaths) {
  const full = path.join(distDir, rel);
  if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
}
const whTexDir = path.join(distDir, 'model', 'warehouse', 'textures');
if (fs.existsSync(whTexDir)) {
  for (const name of fs.readdirSync(whTexDir)) {
    if (name.startsWith('WetConcrete_')) fs.rmSync(path.join(whTexDir, name), { force: true });
  }
}
fs.writeFileSync(path.join(distDir, '.nojekyll'), '');

if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });

console.log('[buildZip] Packaging self-contained archive -> the-generative-artist.zip ...');
const psCmd = `Compress-Archive -Path "${distDir}\\*" -DestinationPath "${zipPath}" -CompressionLevel Optimal -Force`;
const zipRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
  cwd: rootDir,
  stdio: 'inherit',
});
if (zipRes.status !== 0) process.exit(zipRes.status || 1);

const zipBytes = fs.statSync(zipPath).size;
const zipMb = zipBytes / 1048576;
console.log(`[buildZip] Created the-generative-artist.zip: ${zipMb.toFixed(2)} MB (limit: ${MAX_ZIP_MB} MB)`);
if (zipMb > MAX_ZIP_MB) {
  console.error(`[buildZip] ERROR: Zip exceeds ${MAX_ZIP_MB} MB limit!`);
  process.exit(1);
}

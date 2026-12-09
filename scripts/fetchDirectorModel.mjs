import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'public', 'models', 'smollm2-135m');

const REPO = 'onnx-community/SmolLM2-135M-Instruct-ONNX';
const BASE_URL = `https://huggingface.co/${REPO}/resolve/main/`;

const FILES = [
  'config.json',
  'generation_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model_quantized.onnx',
];

async function downloadFile(relPath) {
  const dst = path.join(outDir, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst) && fs.statSync(dst).size > 0) {
    const mb = (fs.statSync(dst).size / 1048576).toFixed(2);
    console.log(`[fetchDirectorModel] Already exists: ${relPath} (${mb} MB)`);
    return;
  }

  const url = `${BASE_URL}${relPath}`;
  console.log(`[fetchDirectorModel] Downloading ${relPath}...`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const tmpPath = `${dst}.part`;
  const fileStream = fs.createWriteStream(tmpPath);
  const reader = res.body.getReader();
  let received = 0;
  let lastLog = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      fileStream.write(Buffer.from(value));
      received += value.byteLength;
      if (received - lastLog > 15 * 1024 * 1024) {
        lastLog = received;
        console.log(`  ${relPath}: ${(received / 1048576).toFixed(1)} MB...`);
      }
    }
    await new Promise((resolve, reject) => {
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
      fileStream.end();
    });
    fs.renameSync(tmpPath, dst);
    console.log(`[fetchDirectorModel] Saved ${relPath} (${(received / 1048576).toFixed(2)} MB)`);
  } catch (err) {
    try { fileStream.close(); } catch (_) {}
    try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
    throw err;
  }
}

async function main() {
  for (const rel of FILES) {
    await downloadFile(rel);
  }
  let total = 0;
  for (const rel of FILES) {
    total += fs.statSync(path.join(outDir, rel)).size;
  }
  console.log(`[fetchDirectorModel] Done! Total model size: ${(total / 1048576).toFixed(2)} MB`);
}

main().catch((err) => {
  console.error('[fetchDirectorModel] FAILED:', err);
  process.exit(1);
});

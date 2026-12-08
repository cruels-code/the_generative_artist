import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { TezosToolkit, MichelsonMap } from '@taquito/taquito';
import { InMemorySigner } from '@taquito/signer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(rootDir, '.env') });

const PORT = Number(process.env.MINT_SERVER_PORT || 8787);
const TEZOS_NETWORK = (process.env.TEZOS_NETWORK || 'shadownet').toLowerCase();
const TEZOS_RPC_URL = process.env.TEZOS_RPC_URL || 'https://rpc.shadownet.teztnets.com';
const TZKT_API_URL = (process.env.TZKT_API_URL || 'https://api.shadownet.tzkt.io').replace(/\/$/, '');
const OBJKT_BASE_URL = (process.env.OBJKT_BASE_URL || 'https://shadownet.objkt.com').replace(/\/$/, '');
const OBJKT_FACTORY_CONTRACT = process.env.OBJKT_FACTORY_CONTRACT || 'KT1QzpqckWse9964dCh2FVWheRWF2SZNg9V4';
const OBJKT_COLLECTION_ID = process.env.OBJKT_COLLECTION_ID ? Number(process.env.OBJKT_COLLECTION_ID) : null;
const OBJKT_COLLECTION_CONTRACT = (process.env.OBJKT_COLLECTION_CONTRACT || '').trim();
const ARTIST_ADDRESS = (process.env.ARTIST_ADDRESS || '').trim();
const ROYALTY_PER_MILLE = Number(process.env.ROYALTY_PER_MILLE ?? 100); // 100 / 1000 = 10%
const MINT_PRICE_XTZ = Number(process.env.MINT_PRICE_XTZ ?? 10);
const RELAYER_PRIVATE_KEY = (process.env.RELAYER_PRIVATE_KEY || '').trim();
const PINATA_JWT = (process.env.PINATA_JWT || '').trim();

const ARTWORK_TITLE_PREFIX = 'Generative Floor Print';
const ARTWORK_DESCRIPTION =
  "A unique 3480×3480 archival floor print from a generative art study by cruel-art.com\n\nCaptured live from the Ragdoll Artist's Playground.";

const LEDGER_PATH = path.join(__dirname, 'mint-ledger.json');
const MAX_BODY_BYTES = 35 * 1024 * 1024; // Allow up to 35 MB for lossless 3480x3480 PNG + derivatives

// Simple persistent JSON idempotency ledger so a retried paymentOpHash never double-mints
function loadLedger() {
  try {
    if (fs.existsSync(LEDGER_PATH)) {
      return JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    }
  } catch (err) {
    console.warn('[mint-server] Failed to load ledger, starting fresh:', err.message);
  }
  return {};
}

function saveLedger(ledger) {
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2));
}

const mintLedger = loadLedger();
const inFlightOps = new Set();

function getMissingEnvVars() {
  const missing = [];
  if (!ARTIST_ADDRESS) missing.push('ARTIST_ADDRESS');
  const hasStandalone = Boolean(OBJKT_COLLECTION_CONTRACT);
  const hasFactoryId = OBJKT_COLLECTION_ID !== null && !Number.isNaN(OBJKT_COLLECTION_ID);
  if (!hasStandalone && !hasFactoryId) missing.push('OBJKT_COLLECTION_CONTRACT');
  if (!RELAYER_PRIVATE_KEY) missing.push('RELAYER_PRIVATE_KEY');
  if (!PINATA_JWT) missing.push('PINATA_JWT');
  return missing;
}

// Lazy-initialized Taquito instance for the collaborator relayer wallet
let tezosPromise = null;
async function getRelayerTezos() {
  if (!tezosPromise) {
    tezosPromise = (async () => {
      const tezos = new TezosToolkit(TEZOS_RPC_URL);
      const signer = await InMemorySigner.fromSecretKey(RELAYER_PRIVATE_KEY);
      tezos.setProvider({ signer });
      const relayerPkh = await signer.publicKeyHash();
      console.log(`[mint-server] Relayer signer initialized: ${relayerPkh} (${TEZOS_NETWORK})`);
      return { tezos, relayerPkh };
    })();
  }
  return tezosPromise;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function stripDataUrl(dataUrl) {
  const idx = dataUrl.indexOf(',');
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
}

async function pinBufferToIPFS(buffer, filename, mimeType) {
  const form = new FormData();
  const blob = new Blob([buffer], { type: mimeType });
  form.append('file', blob, filename);
  form.append('pinataMetadata', JSON.stringify({ name: filename }));
  form.append('pinataOptions', JSON.stringify({ cidVersion: 1 }));

  const res = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', {
    method: 'POST',
    headers: { Authorization: `Bearer ${PINATA_JWT}` },
    body: form,
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Pinata file upload failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return data.IpfsHash;
}

async function pinJsonToIPFS(jsonObj, name) {
  const res = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${PINATA_JWT}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      pinataContent: jsonObj,
      pinataMetadata: { name },
      pinataOptions: { cidVersion: 1 },
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Pinata JSON upload failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return data.IpfsHash;
}

/**
 * Verifies an on-chain XTZ payment transaction on TzKT (polls up to ~40s for block indexing).
 */
async function verifyPaymentOnTzkt(opHash, expectedSender, expectedTarget, minMutez) {
  const maxAttempts = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(`${TZKT_API_URL}/v1/operations/${encodeURIComponent(opHash)}`);
    if (res.ok) {
      const ops = await res.json();
      if (Array.isArray(ops) && ops.length > 0) {
        const match = ops.find(
          (op) =>
            op.type === 'transaction' &&
            op.status === 'applied' &&
            op.sender?.address === expectedSender &&
            op.target?.address === expectedTarget &&
            Number(op.amount) >= minMutez
        );
        if (match) return match;

        const failed = ops.find((op) => op.status && op.status !== 'applied');
        if (failed) {
          throw new Error(`Payment operation ${opHash} failed on-chain (status: ${failed.status}).`);
        }
        throw new Error(
          `Payment operation ${opHash} did not match expected sender (${expectedSender}), recipient (${expectedTarget}), or minimum amount (${(minMutez / 1e6).toFixed(2)} XTZ).`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timed out waiting for payment ${opHash} to appear on TzKT (${TEZOS_NETWORK}).`);
}

async function handleMintRequest(req, res) {
  const missing = getMissingEnvVars();
  if (missing.length > 0) {
    return sendJson(res, 503, {
      ok: false,
      error: `Mint server is not configured yet. Missing .env variables: ${missing.join(', ')}`,
      missing,
    });
  }

  const body = await readJsonBody(req);
  const {
    buyerAddress,
    paymentOpHash,
    title,
    description,
    artifactPngDataUrl,
    displayWebpDataUrl,
    thumbnailWebpDataUrl,
    attributes = [],
  } = body;

  if (!buyerAddress || !/^(tz1|tz2|tz3|tz4|KT1)[1-9A-HJ-NP-Za-km-z]{33}$/.test(buyerAddress)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid or missing buyer Tezos address.' });
  }
  if (!artifactPngDataUrl || !displayWebpDataUrl || !thumbnailWebpDataUrl) {
    return sendJson(res, 400, { ok: false, error: 'Missing floor image payloads (artifact, display, thumbnail).' });
  }

  const requiresPayment = MINT_PRICE_XTZ > 0;
  const ledgerKey = requiresPayment ? paymentOpHash : `free-${buyerAddress}-${Date.now()}`;
  if (requiresPayment) {
    if (!paymentOpHash || !/^o[1-9A-HJ-NP-Za-km-z]{50}$/.test(paymentOpHash)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid or missing payment operation hash.' });
    }
    if (mintLedger[ledgerKey]) {
      return sendJson(res, 200, { ok: true, alreadyMinted: true, ...mintLedger[ledgerKey] });
    }
    if (inFlightOps.has(ledgerKey)) {
      return sendJson(res, 409, { ok: false, error: 'This payment is already being minted. Please wait.' });
    }
  }

  inFlightOps.add(ledgerKey);
  try {
    // 1. Verify on-chain XTZ payment to ARTIST_ADDRESS on TzKT
    if (requiresPayment) {
      const minMutez = Math.round(MINT_PRICE_XTZ * 1_000_000) - 10; // 10 mutez tolerance for float rounding
      console.log(`[mint-server] Verifying payment ${paymentOpHash} (${MINT_PRICE_XTZ} XTZ -> ${ARTIST_ADDRESS})...`);
      await verifyPaymentOnTzkt(paymentOpHash, buyerAddress, ARTIST_ADDRESS, minMutez);
      console.log(`[mint-server] Payment ${paymentOpHash} verified!`);
    }

    // 2. Determine authoritative consecutive edition number directly from on-chain collection storage
    const { tezos } = await getRelayerTezos();
    let collection = null;
    let mintedTokenId = null;
    if (OBJKT_COLLECTION_CONTRACT) {
      collection = await tezos.contract.at(OBJKT_COLLECTION_CONTRACT);
      const storage = await collection.storage();
      mintedTokenId = Number(storage.last_token_id) + 1;
    }

    // 3. Pin 3480x3480 PNG master + 1400x1400 (< 2 MB) cover + 350x350 thumbnail to IPFS
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const editionLabel = mintedTokenId !== null ? ` #${mintedTokenId}` : '';
    const safeTitle = `${ARTWORK_TITLE_PREFIX}${editionLabel}`;
    const safeDesc = ARTWORK_DESCRIPTION;

    const artifactBuf = Buffer.from(stripDataUrl(artifactPngDataUrl), 'base64');
    const displayBuf = Buffer.from(stripDataUrl(displayWebpDataUrl), 'base64');
    const thumbBuf = Buffer.from(stripDataUrl(thumbnailWebpDataUrl), 'base64');

    if (displayBuf.length >= 2 * 1024 * 1024) {
      return sendJson(res, 400, {
        ok: false,
        error: `Cover image exceeds 2 MB limit (${(displayBuf.length / 1048576).toFixed(2)} MB).`,
      });
    }

    const displayIsJpeg = displayWebpDataUrl.startsWith('data:image/jpeg');
    const displayMime = displayIsJpeg ? 'image/jpeg' : 'image/webp';
    const displayExt = displayIsJpeg ? 'jpg' : 'webp';

    console.log(
      `[mint-server] Pinning assets to IPFS (artifact=${(artifactBuf.length / 1048576).toFixed(2)} MB, cover=${(displayBuf.length / 1024).toFixed(0)} KB, thumb=${(thumbBuf.length / 1024).toFixed(0)} KB)...`
    );
    const [artifactCid, displayCid, thumbCid] = await Promise.all([
      pinBufferToIPFS(artifactBuf, `pendulum-floor-${stamp}-3480.png`, 'image/png'),
      pinBufferToIPFS(displayBuf, `pendulum-floor-${stamp}-cover.${displayExt}`, displayMime),
      pinBufferToIPFS(thumbBuf, `pendulum-floor-${stamp}-350.webp`, 'image/webp'),
    ]);

    const artifactUri = `ipfs://${artifactCid}`;
    const displayUri = `ipfs://${displayCid}`;
    const thumbnailUri = `ipfs://${thumbCid}`;

    // 3. Construct TZIP-21 + objkt-compatible metadata crediting YOU as artist + royalties
    const metadata = {
      name: safeTitle,
      description: safeDesc,
      tags: ['generative', 'physics', 'painting', 'interactive', 'watercolor', 'pendulum'],
      symbol: 'OBJKT',
      artifactUri,
      displayUri,
      thumbnailUri,
      creators: [ARTIST_ADDRESS],
      minter: buyerAddress,
      decimals: 0,
      isBooleanAmount: true,
      shouldPreferSymbol: false,
      date: new Date().toISOString(),
      formats: [
        {
          uri: artifactUri,
          mimeType: 'image/png',
          dimensions: { value: '3480x3480', unit: 'px' },
          fileSize: artifactBuf.length,
        },
        {
          uri: displayUri,
          mimeType: displayMime,
          dimensions: { value: '1400x1400', unit: 'px' },
          fileSize: displayBuf.length,
        },
        {
          uri: thumbnailUri,
          mimeType: 'image/webp',
          dimensions: { value: '350x350', unit: 'px' },
          fileSize: thumbBuf.length,
        },
      ],
      royalties: {
        decimals: 3,
        shares: {
          [ARTIST_ADDRESS]: ROYALTY_PER_MILLE,
        },
      },
      attributes: Array.isArray(attributes) ? attributes.slice(0, 24) : [],
    };

    const metadataCid = await pinJsonToIPFS(metadata, `pendulum-floor-${stamp}-metadata.json`);
    const metadataUri = `ipfs://${metadataCid}`;
    console.log(`[mint-server] Pinned TZIP-21 metadata: ${metadataUri}`);

    // 4. Mint 1/1 directly to buyerAddress using either Standalone objkt FA2 Collection (create_token + mint + lock)
    //    or legacy objkt Minting Factory (mint_artist)!
    const metadataHex = Buffer.from(metadataUri, 'utf8').toString('hex');
    let op;

    if (OBJKT_COLLECTION_CONTRACT && collection) {
      const tokenInfoMap = MichelsonMap.fromLiteral({ '': metadataHex });

      console.log(
        `[mint-server] Batching create_token + mint(id=${mintedTokenId}, title="${safeTitle}", to=${buyerAddress}) + lock on ${OBJKT_COLLECTION_CONTRACT}...`
      );
      op = await tezos.contract
        .batch()
        .withContractCall(collection.methodsObject.create_token(tokenInfoMap))
        .withContractCall(
          collection.methodsObject.mint({
            token_id: mintedTokenId,
            mint_items: [{ to_: buyerAddress, amount: 1 }],
          })
        )
        .withContractCall(
          collection.methodsObject.lock({
            token_id: mintedTokenId,
            mint: true,
            metadata: true,
          })
        )
        .send();
    } else {
      const factory = await tezos.contract.at(OBJKT_FACTORY_CONTRACT);
      console.log(
        `[mint-server] Calling mint_artist on ${OBJKT_FACTORY_CONTRACT} (collection_id=${OBJKT_COLLECTION_ID}, target=${buyerAddress})...`
      );
      op = await factory.methodsObject
        .mint_artist({
          collection_id: OBJKT_COLLECTION_ID,
          editions: 1,
          metadata_cid: metadataHex,
          target: buyerAddress,
        })
        .send();
    }

    console.log(`[mint-server] Mint operation injected: ${op.hash} — waiting for 1 confirmation...`);
    await op.confirmation(1);
    console.log(`[mint-server] Mint confirmed on ${TEZOS_NETWORK}: ${op.hash}`);

    const tzktBase = TEZOS_NETWORK === 'mainnet' ? 'https://tzkt.io' : `https://${TEZOS_NETWORK}.tzkt.io`;
    const objktTokenUrl =
      OBJKT_COLLECTION_CONTRACT && mintedTokenId !== null
        ? `${OBJKT_BASE_URL}/tokens/${OBJKT_COLLECTION_CONTRACT}/${mintedTokenId}`
        : null;
    const receipt = {
      network: TEZOS_NETWORK,
      mintOpHash: op.hash,
      tokenId: mintedTokenId,
      paymentOpHash: paymentOpHash || null,
      buyerAddress,
      artistAddress: ARTIST_ADDRESS,
      collectionId: OBJKT_COLLECTION_ID,
      collectionContract: OBJKT_COLLECTION_CONTRACT || null,
      metadataUri,
      artifactUri,
      tzktUrl: `${tzktBase}/${op.hash}`,
      objktTokenUrl,
      objktCollectionUrl: OBJKT_COLLECTION_CONTRACT
        ? `${OBJKT_BASE_URL}/collections/${OBJKT_COLLECTION_CONTRACT}`
        : `${OBJKT_BASE_URL}/profile/${ARTIST_ADDRESS}/created`,
      timestamp: new Date().toISOString(),
    };

    mintLedger[ledgerKey] = receipt;
    saveLedger(mintLedger);

    return sendJson(res, 200, { ok: true, ...receipt });
  } catch (err) {
    console.error('[mint-server] Mint error:', err);
    return sendJson(res, 500, { ok: false, error: err?.message || 'Unexpected mint relayer error.' });
  } finally {
    inFlightOps.delete(ledgerKey);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/api/mint/config') {
    const missing = getMissingEnvVars();
    let relayerAddress = null;
    let relayerAuthorized = true;
    let nextEditionNumber = null;

    if (OBJKT_COLLECTION_CONTRACT) {
      try {
        const stRes = await fetch(`${TZKT_API_URL}/v1/contracts/${OBJKT_COLLECTION_CONTRACT}/storage`);
        if (stRes.ok) {
          const st = await stRes.json();
          if (st && st.last_token_id !== undefined) {
            nextEditionNumber = Number(st.last_token_id) + 1;
          }
        }
      } catch (err) {
        console.warn('[mint-server] Failed reading next token_id:', err.message);
      }
    }

    if (RELAYER_PRIVATE_KEY) {
      try {
        const { relayerPkh } = await getRelayerTezos();
        relayerAddress = relayerPkh;
        if (OBJKT_COLLECTION_CONTRACT) {
          // Check if relayer is administrator or an active manager on the standalone FA2 collection
          relayerAuthorized = relayerPkh === ARTIST_ADDRESS;
          if (!relayerAuthorized) {
            const mgrRes = await fetch(
              `${TZKT_API_URL}/v1/contracts/${OBJKT_COLLECTION_CONTRACT}/bigmaps/managers/keys/${relayerPkh}`
            );
            if (mgrRes.ok && mgrRes.status === 200) {
              const keyObj = await mgrRes.json();
              relayerAuthorized = Boolean(keyObj && keyObj.active);
            }
          }
        }
      } catch (err) {
        console.warn('[mint-server] Failed checking relayer manager status:', err.message);
      }
    }

    return sendJson(res, 200, {
      ok: true,
      configured: missing.length === 0,
      missing,
      network: TEZOS_NETWORK,
      rpcUrl: TEZOS_RPC_URL,
      objktBaseUrl: OBJKT_BASE_URL,
      factoryContract: OBJKT_FACTORY_CONTRACT,
      collectionId: OBJKT_COLLECTION_ID,
      collectionContract: OBJKT_COLLECTION_CONTRACT || null,
      artistAddress: ARTIST_ADDRESS || null,
      relayerAddress,
      relayerAuthorized,
      nextEditionNumber,
      titlePrefix: ARTWORK_TITLE_PREFIX,
      description: ARTWORK_DESCRIPTION,
      mintPriceXtz: MINT_PRICE_XTZ,
      royaltyPercent: ROYALTY_PER_MILLE / 10,
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/mint') {
    return handleMintRequest(req, res);
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.listen(PORT, () => {
  const missing = getMissingEnvVars();
  console.log(`[mint-server] Listening on http://localhost:${PORT} (network=${TEZOS_NETWORK})`);
  if (missing.length > 0) {
    console.log(`[mint-server] Note: copy .env.example -> .env and set: ${missing.join(', ')}`);
  }
});

import { TezosToolkit } from '@taquito/taquito';
import { BeaconWallet } from '@taquito/beacon-wallet';

function shortAddr(addr) {
  if (!addr || addr.length < 12) return addr || '';
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function formatBytes(bytes) {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function buildMintImageSetFromCanvas(fullCanvas) {
  const artifactPngDataUrl = fullCanvas.toDataURL('image/png');

  const coverCanvas = document.createElement('canvas');
  coverCanvas.width = 1400;
  coverCanvas.height = 1400;
  const coverCtx = coverCanvas.getContext('2d');
  coverCtx.imageSmoothingEnabled = true;
  coverCtx.imageSmoothingQuality = 'high';
  coverCtx.drawImage(fullCanvas, 0, 0, 1400, 1400);

  const MAX_COVER_BYTES = 1.95 * 1024 * 1024;
  const estimateBytes = (dataUrl) => {
    const comma = dataUrl.indexOf(',');
    return comma >= 0 ? Math.floor(((dataUrl.length - comma - 1) * 3) / 4) : dataUrl.length;
  };

  let displayWebpDataUrl = coverCanvas.toDataURL('image/webp', 0.90);
  if (!displayWebpDataUrl.startsWith('data:image/webp')) {
    displayWebpDataUrl = coverCanvas.toDataURL('image/jpeg', 0.88);
  }
  const mime = displayWebpDataUrl.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg';
  let q = 0.84;
  while (estimateBytes(displayWebpDataUrl) > MAX_COVER_BYTES && q >= 0.48) {
    displayWebpDataUrl = coverCanvas.toDataURL(mime, q);
    q -= 0.08;
  }

  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = 350;
  thumbCanvas.height = 350;
  const thumbCtx = thumbCanvas.getContext('2d');
  thumbCtx.imageSmoothingEnabled = true;
  thumbCtx.imageSmoothingQuality = 'high';
  thumbCtx.drawImage(coverCanvas, 0, 0, 350, 350);
  let thumbnailWebpDataUrl = thumbCanvas.toDataURL('image/webp', 0.84);
  if (!thumbnailWebpDataUrl.startsWith('data:image/webp')) {
    thumbnailWebpDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.84);
  }

  return {
    artifactPngDataUrl,
    displayWebpDataUrl,
    thumbnailWebpDataUrl,
    artifactBytes: estimateBytes(artifactPngDataUrl),
    coverBytes: estimateBytes(displayWebpDataUrl),
  };
}

/**
 * Tezos Shadownet / Mainnet Wallet + objkt.com Collaborator Relayer Mint Modal.
 * Users connect via Beacon (Temple, Kukai, Umami, etc.), preview their current 3480x3480 floor,
 * pay XTZ directly to the artist, and receive a 1/1 token minted into the artist's objkt collection!
 */
export function initTezosMintModal({ captureFloorAssets, getSessionTraits, onWalletChange = null }) {
  const overlayEl = document.getElementById('mint-modal');
  const closeBtn = document.getElementById('mint-close-btn');
  const previewImg = document.getElementById('mint-preview-img');
  const assetMetaEl = document.getElementById('mint-asset-meta');
  const titleDisplayEl = document.getElementById('mint-title-display');
  const descDisplayEl = document.getElementById('mint-desc-display');
  const traitsEl = document.getElementById('mint-traits');
  const walletStatusEl = document.getElementById('mint-wallet-status');
  const walletBtn = document.getElementById('mint-wallet-btn');
  const priceBadgeEl = document.getElementById('mint-price-badge');
  const networkBadgeEl = document.getElementById('mint-network-badge');
  const serverNoticeEl = document.getElementById('mint-server-notice');
  const statusBoxEl = document.getElementById('mint-status-box');
  const submitBtn = document.getElementById('mint-submit-btn');

  let serverConfig = null;
  let tezos = null;
  let wallet = null;
  let activeAddress = null;
  let cachedAssets = null;
  let cachedTraits = [];
  let isMinting = false;

  async function fetchConfig() {
    try {
      const res = await fetch('/api/mint/config');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      serverConfig = await res.json();
    } catch {
      serverConfig = {
        ok: false,
        configured: false,
        offline: true,
        network: 'shadownet',
        rpcUrl: 'https://rpc.shadownet.teztnets.com',
        mintPriceXtz: 1.0,
      };
    }
    renderConfigState();
  }

  function getBeaconNetwork(cfg) {
    const net = (cfg?.network || 'shadownet').toLowerCase();
    if (net === 'mainnet') {
      return { type: 'mainnet', rpcUrl: cfg?.rpcUrl || 'https://mainnet.ecadinfra.com' };
    }
    return {
      type: 'shadownet',
      name: 'Shadownet',
      rpcUrl: cfg?.rpcUrl || 'https://rpc.shadownet.teztnets.com',
    };
  }

  function ensureWallet() {
    const rpcUrl = serverConfig?.rpcUrl || 'https://rpc.shadownet.teztnets.com';
    if (!tezos) {
      tezos = new TezosToolkit(rpcUrl);
    }
    if (!wallet) {
      wallet = new BeaconWallet({
        name: 'The Generative Artist',
        network: getBeaconNetwork(serverConfig),
        walletConnectOptions: {
          projectId: '5f710073c2edc5bc98d852ca0366e40c',
        },
      });
      tezos.setWalletProvider(wallet);
    }
    return { tezos, wallet };
  }

  async function restoreWalletSession() {
    try {
      const { wallet: w } = ensureWallet();
      const acc = await w.client.getActiveAccount();
      const expectedType = getBeaconNetwork(serverConfig).type;
      if (acc && acc.network?.type !== expectedType) {
        // Clear stale session from a different network (e.g. Mainnet) so Shadownet connects cleanly
        await w.clearActiveAccount();
        activeAddress = null;
      } else {
        activeAddress = acc?.address || null;
      }
    } catch {
      activeAddress = null;
    }
    renderWalletState();
  }

  async function connectOrDisconnect() {
    if (isMinting) return;
    const { wallet: w } = ensureWallet();
    if (activeAddress) {
      await w.disconnect();
      activeAddress = null;
      renderWalletState();
      return;
    }
    try {
      walletBtn.disabled = true;
      walletBtn.textContent = 'Connecting…';
      await w.disconnect();
      await w.requestPermissions();
      activeAddress = await w.getPKH();
      renderWalletState();
    } catch (err) {
      setStatus(`Wallet connection cancelled: ${err?.message || err}`, 'error');
    } finally {
      walletBtn.disabled = false;
      renderWalletState();
    }
  }

  function renderWalletState() {
    if (activeAddress) {
      walletStatusEl.textContent = `Connected: ${shortAddr(activeAddress)}`;
      walletStatusEl.classList.add('connected');
      walletBtn.textContent = 'Disconnect';
    } else {
      walletStatusEl.textContent = 'No Tezos wallet connected';
      walletStatusEl.classList.remove('connected');
      walletBtn.textContent = 'Connect Wallet';
    }
    if (onWalletChange) onWalletChange(activeAddress, shortAddr(activeAddress));
    updateSubmitButton();
  }

  function renderConfigState() {
    const netLabel = (serverConfig?.network || 'shadownet').toUpperCase();
    networkBadgeEl.textContent = netLabel;
    const price = serverConfig?.mintPriceXtz ?? 10;
    priceBadgeEl.textContent = price > 0 ? `${price} XTZ` : 'FREE (Testnet)';

    if (titleDisplayEl) {
      const prefix = serverConfig?.titlePrefix || 'Generative Floor Print';
      const num = serverConfig?.nextEditionNumber;
      titleDisplayEl.textContent = num != null ? `${prefix} #${num}` : prefix;
    }
    if (descDisplayEl && serverConfig?.description) {
      descDisplayEl.textContent = serverConfig.description;
    }

    if (serverConfig?.offline) {
      serverNoticeEl.innerHTML =
        '<strong>Mint relayer offline.</strong> Start it in a terminal with <code>npm run mint-server</code> (configured via <code>.env</code>).';
      serverNoticeEl.classList.remove('hidden');
    } else if (!serverConfig?.configured) {
      const miss = (serverConfig?.missing || []).join(', ');
      serverNoticeEl.innerHTML =
        `<strong>Relayer setup needed:</strong> copy <code>.env.example</code> → <code>.env</code> and set <code>${miss}</code>, then restart <code>npm run mint-server</code>.`;
      serverNoticeEl.classList.remove('hidden');
    } else if (serverConfig?.collectionContract && serverConfig?.relayerAddress && !serverConfig?.relayerAuthorized) {
      serverNoticeEl.innerHTML =
        `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">` +
        `<span><strong>One-time collection setup:</strong> Authorize assistant wallet <code>${shortAddr(serverConfig.relayerAddress)}</code> to mint into your collection.</span>` +
        `<button id="mint-authorize-btn" class="btn btn-primary" type="button">Authorize Now</button>` +
        `</div>`;
      serverNoticeEl.classList.remove('hidden');
      const authBtn = document.getElementById('mint-authorize-btn');
      if (authBtn) {
        authBtn.addEventListener('click', handleAuthorizeRelayer);
      }
    } else {
      serverNoticeEl.classList.add('hidden');
    }
    updateSubmitButton();
  }

  async function handleAuthorizeRelayer() {
    if (!serverConfig?.collectionContract || !serverConfig?.relayerAddress) return;
    if (!activeAddress) {
      setStatus('First click <strong>Connect Wallet</strong> using your main artist wallet, then click <strong>Authorize Now</strong>.', 'info');
      return;
    }
    const authBtn = document.getElementById('mint-authorize-btn');
    try {
      if (authBtn) {
        authBtn.disabled = true;
        authBtn.textContent = 'Authorizing…';
      }
      setStatus(`Please approve <code>add_manager</code> in your artist wallet (${shortAddr(activeAddress)})…`, 'info');
      const { tezos: tz } = ensureWallet();
      const contract = await tz.wallet.at(serverConfig.collectionContract);
      const op = await contract.methodsObject.add_manager(serverConfig.relayerAddress).send();
      setStatus(`Authorization sent (<code>${shortAddr(op.opHash)}</code>). Waiting for Shadownet confirmation…`, 'info');
      await op.confirmation(1);
      // Give TzKT ~3 seconds to index the new manager bigmap entry
      await new Promise((r) => setTimeout(r, 3000));
      await fetchConfig();
      setStatus('<strong>Assistant wallet authorized!</strong> You are ready to mint 1/1 floors into your collection.', 'success');
    } catch (err) {
      console.error('[tezos-mint] Authorization failed:', err);
      setStatus(`Authorization failed: ${err?.message || err}`, 'error');
      if (authBtn) {
        authBtn.disabled = false;
        authBtn.textContent = 'Authorize Now';
      }
    }
  }

  function updateSubmitButton() {
    if (isMinting) {
      submitBtn.disabled = true;
      return;
    }
    const authOk = serverConfig?.relayerAuthorized !== false;
    const ready = !!(serverConfig?.configured && authOk && activeAddress && cachedAssets);
    submitBtn.disabled = !ready;
    if (!activeAddress) {
      submitBtn.textContent = 'Connect Wallet to Mint';
    } else if (!serverConfig?.configured) {
      submitBtn.textContent = 'Configure Relayer (.env) to Mint';
    } else if (!authOk) {
      submitBtn.textContent = 'Click "Authorize Now" Above First';
    } else {
      const price = serverConfig?.mintPriceXtz ?? 1.0;
      submitBtn.textContent = price > 0 ? `Mint 1/1 for ${price} XTZ` : 'Mint 1/1 Free (Shadownet)';
    }
  }

  function setStatus(html, tone = 'info') {
    if (!html) {
      statusBoxEl.className = 'mint-status hidden';
      statusBoxEl.innerHTML = '';
      return;
    }
    statusBoxEl.className = `mint-status ${tone}`;
    statusBoxEl.innerHTML = html;
  }

  async function handleMint() {
    if (isMinting || !activeAddress || !serverConfig?.configured || !cachedAssets) return;
    isMinting = true;
    updateSubmitButton();

    try {
      const { tezos: tz } = ensureWallet();
      let paymentOpHash = null;
      const priceXtz = Number(serverConfig.mintPriceXtz || 0);

      // Step 1: Buyer sends XTZ payment directly to the artist's Tezos address via Beacon!
      if (priceXtz > 0) {
        setStatus(`1/3 · Please approve the <strong>${priceXtz} XTZ</strong> payment to the artist in your wallet…`, 'info');
        const payOp = await tz.wallet
          .transfer({
            to: serverConfig.artistAddress,
            amount: priceXtz,
          })
          .send();
        paymentOpHash = payOp.opHash;
        setStatus(
          `2/3 · Payment sent (<code>${shortAddr(paymentOpHash)}</code>). Waiting for Shadownet confirmation & pinning 3480×3480 PNG to IPFS…`,
          'info'
        );
        await payOp.confirmation(1);
      } else {
        setStatus('1/2 · Pinning full 3480×3480 PNG & < 2 MB cover image to IPFS…', 'info');
      }

      // Step 2: Relayer verifies payment on TzKT, pins assets + TZIP-21 metadata, and calls objkt mint_artist -> target=buyer!
      setStatus(
        `${priceXtz > 0 ? '3/3' : '2/2'} · Pinning to IPFS & minting 1/1 into the artist's objkt collection…`,
        'info'
      );

      const res = await fetch('/api/mint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          buyerAddress: activeAddress,
          paymentOpHash,
          artifactPngDataUrl: cachedAssets.artifactPngDataUrl,
          displayWebpDataUrl: cachedAssets.displayWebpDataUrl,
          thumbnailWebpDataUrl: cachedAssets.thumbnailWebpDataUrl,
          attributes: cachedTraits,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Relayer error (HTTP ${res.status})`);
      }

      const objktLink = data.objktTokenUrl || data.objktCollectionUrl;
      setStatus(
        `<strong>Minted 1/1${data.tokenId != null ? ` (#${data.tokenId})` : ''} to your wallet!</strong><br/>` +
          `Op: <code>${shortAddr(data.mintOpHash)}</code> · ` +
          `<a href="${data.tzktUrl}" target="_blank" rel="noopener">View on TzKT</a> · ` +
          `<a href="${objktLink}" target="_blank" rel="noopener">View on objkt</a>`,
        'success'
      );
      window.dispatchEvent(new CustomEvent('gallery-refresh'));
    } catch (err) {
      console.error('[tezos-mint] Mint failed:', err);
      setStatus(`Mint failed: ${err?.message || err}`, 'error');
    } finally {
      isMinting = false;
      updateSubmitButton();
    }
  }

  async function open() {
    overlayEl.classList.remove('hidden');
    setStatus('Rendering full 3480×3480 PNG & < 2 MB cover image…', 'info');
    cachedAssets = null;
    updateSubmitButton();

    // Fetch live relayer config (including next consecutive edition #) & restore wallet session
    await fetchConfig();
    await restoreWalletSession();

    // Capture full-res 3480x3480 PNG + <2 MB cover image + 350x350 thumbnail off the current floor
    await new Promise((r) => requestAnimationFrame(r));
    cachedAssets = captureFloorAssets();
    cachedTraits = getSessionTraits();

    previewImg.src = cachedAssets.displayWebpDataUrl;
    assetMetaEl.textContent = `Master: 3480×3480 PNG (${formatBytes(cachedAssets.artifactBytes)}) · Cover: 1400×1400 (${formatBytes(cachedAssets.coverBytes)})`;

    traitsEl.innerHTML = cachedTraits
      .map((t) => `<span class="mint-trait-pill"><span>${t.name}</span><strong>${t.value}</strong></span>`)
      .join('');

    setStatus(null);
    updateSubmitButton();
  }

  function close() {
    if (isMinting) return;
    overlayEl.classList.add('hidden');
  }

  function isOpen() {
    return !overlayEl.classList.contains('hidden');
  }

  closeBtn.addEventListener('click', close);
  overlayEl.addEventListener('click', (e) => {
    if (e.target === overlayEl) close();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) close();
  });
  walletBtn.addEventListener('click', connectOrDisconnect);
  submitBtn.addEventListener('click', handleMint);

  // Fetch config & restore active Shadownet wallet session quietly on load
  fetchConfig().then(() => restoreWalletSession());

  return { open, close, isOpen, connectOrDisconnect };
}

const MIME_CANDIDATES = [
  { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
  { mimeType: 'video/mp4;codecs=avc1.42001f', ext: 'mp4' },
  { mimeType: 'video/mp4;codecs=h264', ext: 'mp4' },
  { mimeType: 'video/mp4', ext: 'mp4' },
  { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
  { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
  { mimeType: 'video/webm', ext: 'webm' },
];

function pickReelCodec() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate.mimeType)) return candidate;
    } catch {
      // ignore unsupported checks
    }
  }
  return null;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawImageCover(ctx, img, x, y, w, h, zoom = 1, panX = 0, panY = 0) {
  const imgRatio = img.width / img.height;
  const boxRatio = w / h;
  let sx = 0;
  let sy = 0;
  let sw = img.width;
  let sh = img.height;
  if (imgRatio > boxRatio) {
    sw = img.height * boxRatio;
    sx = (img.width - sw) / 2;
  } else {
    sh = img.width / boxRatio;
    sy = (img.height - sh) / 2;
  }

  const safeZoom = Math.max(1, zoom);
  const zoomedW = sw / safeZoom;
  const zoomedH = sh / safeZoom;
  const maxOffsetX = Math.max(0, (sw - zoomedW) / 2);
  const maxOffsetY = Math.max(0, (sh - zoomedH) / 2);
  const cx = sx + (sw - zoomedW) / 2 + panX * maxOffsetX;
  const cy = sy + (sh - zoomedH) / 2 + panY * maxOffsetY;

  ctx.drawImage(
    img,
    Math.max(0, Math.min(img.width - zoomedW, cx)),
    Math.max(0, Math.min(img.height - zoomedH, cy)),
    zoomedW,
    zoomedH,
    x,
    y,
    w,
    h
  );
}

function drawImageContain(ctx, img, x, y, w, h, zoom = 1) {
  const imgRatio = img.width / img.height;
  const boxRatio = w / h;
  let dw = w;
  let dh = h;
  if (imgRatio > boxRatio) {
    dh = w / imgRatio;
  } else {
    dw = h * imgRatio;
  }
  dw *= zoom;
  dh *= zoom;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function getLandscapeSlots(width, height, count) {
  const gap = Math.max(8, Math.round(Math.min(width, height) * 0.012));
  const inset = gap;
  const usableWidth = width - inset * 2;
  const usableHeight = height - inset * 2;
  const halfWidth = Math.floor((usableWidth - gap) / 2);
  const halfHeight = Math.floor((usableHeight - gap) / 2);
  if (count <= 1) return [{ x: inset, y: inset, w: usableWidth, h: usableHeight }];
  if (count === 2) return [
    { x: inset, y: inset, w: halfWidth, h: usableHeight },
    { x: inset + halfWidth + gap, y: inset, w: halfWidth, h: usableHeight },
  ];
  if (count === 3) {
    const primaryWidth = Math.floor((usableWidth - gap) / 2);
    const primaryHeight = Math.floor((usableHeight - gap) / 2);
    return [
      { x: inset, y: inset, w: primaryWidth, h: primaryHeight },
      { x: inset, y: inset + primaryHeight + gap, w: primaryWidth, h: primaryHeight },
      { x: inset + primaryWidth + gap, y: inset + primaryHeight + gap, w: primaryWidth, h: primaryHeight },
    ];
  }
  return Array.from({ length: count }, (_, index) => ({
    x: inset + (index % 2) * (halfWidth + gap),
    y: inset + Math.floor(index / 2) * (halfHeight + gap),
    w: halfWidth,
    h: halfHeight,
  }));
}

function resolveStripSlots(templateInfo, layoutMode, shotCount, fallbackW, fallbackH) {
  const width = templateInfo?.width || fallbackW;
  const height = templateInfo?.height || fallbackH;
  const detected = templateInfo?.slots || [];
  if (detected.length) {
    if (detected.length === 1 && shotCount > 1) {
      const base = detected[0];
      const gap = 8;
      const baseH = base.height ?? base.h;
      const baseW = base.width ?? base.w;
      const slotHeight = Math.floor((baseH - gap * (shotCount - 1)) / shotCount);
      return Array.from({ length: shotCount }, (_, index) => ({
        x: base.x,
        y: base.y + index * (slotHeight + gap),
        w: baseW,
        h: slotHeight,
      }));
    }
    return Array.from({ length: shotCount }, (_, index) => {
      const s = detected[index % detected.length];
      return { x: s.x, y: s.y, w: s.width ?? s.w, h: s.height ?? s.h };
    });
  }
  if (layoutMode === 'landscape') return getLandscapeSlots(width, height, shotCount);

  const gap = 16;
  const slotHeight = Math.floor((height - gap * (shotCount - 1)) / shotCount);
  return Array.from({ length: shotCount }, (_, index) => ({
    x: 0,
    y: index * (slotHeight + gap),
    w: width,
    h: slotHeight,
  }));
}

/**
 * Render a 720x1280 (9:16) vertical "Living Strip" video where the photos
 * inside the actual strip template slots move smoothly (live webcam burst
 * boomerang when available, or subtle Ken Burns motion for stills).
 * Returns { arrayBuffer, ext, mimeType } or null if unsupported.
 */
export async function generateVerticalReelBlob({
  frames = [],
  frameUrls = [],
  stripUrl,
  templateSrc = null,
  templateInfo = null,
  layoutMode = null,
  fitMode = 'cover',
  activeCss = 'none',
}) {
  const codec = pickReelCodec();
  if (!codec || typeof HTMLCanvasElement === 'undefined') return null;

  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 1280;
  if (typeof canvas.captureStream !== 'function') return null;

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const normalizedFrames = frames.length
    ? frames
    : frameUrls.filter(Boolean).map(url => ({ url, motionFrames: [] }));

  const stripImg = await loadImage(stripUrl);
  const overlayImg = templateSrc ? await loadImage(templateSrc).catch(() => null) : null;

  const slotSequences = await Promise.all(
    normalizedFrames.map(async (frame) => {
      const motionList = Array.isArray(frame?.motionFrames) && frame.motionFrames.length >= 2
        ? frame.motionFrames
        : [frame?.url].filter(Boolean);
      const loaded = await Promise.all(motionList.map(src => loadImage(src).catch(() => null)));
      const valid = loaded.filter(Boolean);
      if (valid.length > 0) return valid;
      if (frame?.url) {
        const single = await loadImage(frame.url).catch(() => null);
        return single ? [single] : [];
      }
      return [];
    })
  );

  const firstValidImg = slotSequences.flat()[0] || stripImg;
  if (!stripImg || !firstValidImg) return null;

  const W = canvas.width;
  const H = canvas.height;
  const filterCss = activeCss && activeCss !== 'none' ? activeCss : 'none';

  const baseW = templateInfo?.width || stripImg.width;
  const baseH = templateInfo?.height || stripImg.height;
  const effectiveLayout = layoutMode || templateInfo?.orientation || (baseW > baseH ? 'landscape' : 'portrait');
  const slots = resolveStripSlots(templateInfo, effectiveLayout, normalizedFrames.length, baseW, baseH);

  const maxStripW = 600;
  const maxStripH = 1090;
  const stripRatio = stripImg.width / stripImg.height;
  let stripW = maxStripW;
  let stripH = stripW / stripRatio;
  if (stripH > maxStripH) {
    stripH = maxStripH;
    stripW = stripH * stripRatio;
  }
  const stripX = (W - stripW) / 2;
  const stripY = (H - stripH) / 2 + 12;

  const totalDurationMs = 4000;

  const drawFrame = (elapsedMs) => {
    const progress = Math.max(0, Math.min(1, elapsedMs / totalDurationMs));

    // Blurred ambient backdrop from shot 1
    ctx.save();
    ctx.fillStyle = '#0d0d12';
    ctx.fillRect(0, 0, W, H);
    ctx.filter = `blur(38px) brightness(0.38) ${filterCss !== 'none' ? filterCss : ''}`.trim();
    drawImageCover(ctx, firstValidImg, -40, -40, W + 80, H + 80);
    ctx.restore();

    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, 'rgba(12, 12, 18, 0.52)');
    grad.addColorStop(0.5, 'rgba(12, 12, 18, 0.32)');
    grad.addColorStop(1, 'rgba(12, 12, 18, 0.68)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // Strip outer shadow + composited base strip (for solid backgrounds/borders)
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 40;
    ctx.shadowOffsetY = 18;
    drawRoundedRectPath(ctx, stripX, stripY, stripW, stripH, 16);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.shadowColor = 'transparent';

    ctx.save();
    ctx.clip();
    ctx.drawImage(stripImg, stripX, stripY, stripW, stripH);

    // Animate each photo inside its exact template slot
    slots.forEach((slot, idx) => {
      const seq = slotSequences[idx];
      if (!slot || !seq || seq.length === 0) return;

      const dx = stripX + (slot.x / baseW) * stripW;
      const dy = stripY + (slot.y / baseH) * stripH;
      const dw = (slot.w / baseW) * stripW;
      const dh = (slot.h / baseH) * stripH;

      const phase = progress * Math.PI * 2 + idx * 1.15;
      let activeImg = seq[0];
      if (seq.length > 1) {
        // Two smooth forward-backward boomerang cycles across the 4s clip
        const pingPong = 0.5 - 0.5 * Math.cos(progress * Math.PI * 4 + idx * 0.45);
        const frameIdx = Math.min(seq.length - 1, Math.round(pingPong * (seq.length - 1)));
        activeImg = seq[frameIdx];
      }

      const zoom = seq.length > 1
        ? 1.03 + 0.025 * Math.sin(phase)
        : 1.08 + 0.055 * (0.5 - 0.5 * Math.cos(phase));
      const panX = seq.length > 1 ? 0.15 * Math.sin(phase) : 0.75 * Math.sin(phase);
      const panY = seq.length > 1 ? 0.15 * Math.cos(phase) : 0.55 * Math.cos(phase * 0.9);

      ctx.save();
      ctx.beginPath();
      ctx.rect(dx, dy, dw, dh);
      ctx.clip();
      ctx.fillStyle = '#111116';
      ctx.fillRect(dx, dy, dw, dh);
      ctx.filter = filterCss;
      if (fitMode === 'contain') {
        drawImageContain(ctx, activeImg, dx, dy, dw, dh, zoom);
      } else {
        drawImageCover(ctx, activeImg, dx, dy, dw, dh, zoom, panX, panY);
      }
      ctx.restore();
    });

    // Composite the PNG template artwork on top of the moving slots
    if (overlayImg) {
      ctx.drawImage(overlayImg, stripX, stripY, stripW, stripH);
    }
    ctx.restore();
    ctx.restore();

    // Subtle top pill label
    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    drawRoundedRectPath(ctx, W / 2 - 110, 42, 220, 38, 19);
    ctx.fill();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.font = '700 15px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('BORDERLENS', W / 2, 67);
    ctx.restore();
  };

  drawFrame(0);
  const stream = canvas.captureStream(24);
  const chunks = [];
  const recorder = new MediaRecorder(stream, {
    mimeType: codec.mimeType,
    videoBitsPerSecond: 2_200_000,
  });

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const frameIntervalMs = 1000 / 24;

  const arrayBuffer = await new Promise((resolve, reject) => {
    let stopped = false;
    let rafTimer = null;
    const startTime = performance.now();

    recorder.onerror = (ev) => {
      stopped = true;
      if (rafTimer) clearTimeout(rafTimer);
      reject(ev?.error || new Error('MediaRecorder error'));
    };

    recorder.onstop = async () => {
      try {
        const blob = new Blob(chunks, { type: codec.mimeType });
        resolve(await blob.arrayBuffer());
      } catch (err) {
        reject(err);
      } finally {
        stream.getTracks().forEach((t) => t.stop());
      }
    };

    recorder.start(150);

    const tick = () => {
      if (stopped) return;
      const elapsed = performance.now() - startTime;
      drawFrame(elapsed);
      if (elapsed >= totalDurationMs) {
        stopped = true;
        try {
          recorder.stop();
        } catch (err) {
          reject(err);
        }
        return;
      }
      rafTimer = setTimeout(tick, frameIntervalMs);
    };

    rafTimer = setTimeout(tick, frameIntervalMs);
  });

  return {
    arrayBuffer,
    ext: codec.ext,
    mimeType: codec.mimeType,
  };
}

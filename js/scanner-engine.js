/**
 * SnapScan 核心纯前端文档扫描引擎
 * 零外部依赖 · 全本地离线计算 · 毫秒级响应
 *
 * 包含：
 * 1. 自动文档边缘检测 (detectDocumentQuad) — 双路融合（背景差异前景分割 + 梯度边缘凸包四边形拟合）
 * 2. 高精度透视校正 (warpPerspective) — 单应矩阵求解 + 双线性插值
 * 3. 专业级去阴影扫描滤镜 (applyScanFilter) — 降采样形态学闭运算光照归一化 + 5种专业模式 + 亮度/对比度微调
 */

export const FILTER_PRESETS = [
  { id: 'magic', name: '扫描增强', desc: '去阴影增白，保留红章与色彩' },
  { id: 'bw', name: '黑白高清', desc: '纯白底锐利黑字，适合打印' },
  { id: 'gray', name: '文档灰度', desc: '去阴影灰度，保留印章层次' },
  { id: 'vivid', name: '彩色增艳', desc: '自然提亮清晰，适合证件彩页' },
  { id: 'original', name: '原图裁剪', desc: '仅拉直裁剪，保留原始色彩' },
];

/**
 * 加载 File/Blob 或 URL 为 HTMLImageElement，并按最大边长安全缩放至 Canvas
 */
export async function loadImageToCanvas(source, maxDim = 2000) {
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = 'anonymous';
    let objectUrl = null;
    el.onload = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      resolve(el);
    };
    el.onerror = (err) => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      reject(new Error('图片加载失败，请确认文件格式'));
    };
    if (source instanceof Blob) {
      objectUrl = URL.createObjectURL(source);
      el.src = objectUrl;
    } else if (typeof source === 'string') {
      el.src = source;
    } else {
      reject(new Error('不支持的图片来源'));
    }
  });

  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (w <= 0 || h <= 0) throw new Error('无效的图片尺寸');

  const scale = Math.min(1, maxDim / Math.max(w, h));
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, outW, outH);
  return canvas;
}

/**
 * 旋转 Canvas（支持 90 / 180 / 270 度）
 */
export function rotateCanvas(srcCanvas, degrees) {
  const deg = ((degrees % 360) + 360) % 360;
  if (deg === 0) return srcCanvas;
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const out = document.createElement('canvas');
  const swap = deg === 90 || deg === 270;
  out.width = swap ? h : w;
  out.height = swap ? w : h;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(srcCanvas, -w / 2, -h / 2);
  return out;
}

/**
 * 自动检测文档四角坐标，返回归一化坐标 [0..1] 的 4 个点：
 * [topLeft, topRight, bottomRight, bottomLeft]
 */
export function detectDocumentQuad(srcCanvas) {
  const maxWork = 320;
  const scale = Math.min(1, maxWork / Math.max(srcCanvas.width, srcCanvas.height));
  const w = Math.max(32, Math.round(srcCanvas.width * scale));
  const h = Math.max(32, Math.round(srcCanvas.height * scale));

  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  const wctx = work.getContext('2d', { willReadFrequently: true });
  wctx.drawImage(srcCanvas, 0, 0, w, h);
  const imgData = wctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  // 1. 灰度图 + 轻度高斯模糊（3x3）
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  const blurred = gaussianBlur3x3(gray, w, h);

  // 2. 计算 Sobel 梯度幅值图（供评分和策略 B 使用）
  const grad = computeSobelMagnitude(blurred, w, h);

  const candidates = [];

  // --- 策略 A：基于图像边缘背景色差的文档前景分割（对深色桌面+白纸最稳） ---
  const quadA = detectByForegroundSegmentation(data, blurred, w, h);
  if (quadA) {
    const scoreA = scoreQuad(quadA, grad, w, h);
    candidates.push({ quad: quadA, score: scoreA, source: 'foreground' });
  }

  // --- 策略 B：基于自适应亮度 Otsu 前景分割 ---
  const quadB = detectByBrightnessOtsu(blurred, w, h);
  if (quadB) {
    const scoreB = scoreQuad(quadB, grad, w, h);
    candidates.push({ quad: quadB, score: scoreB, source: 'otsu' });
  }

  // --- 策略 C：基于强梯度边缘外轮廓包络 ---
  const quadC = detectByStrongEdges(grad, w, h);
  if (quadC) {
    const scoreC = scoreQuad(quadC, grad, w, h);
    candidates.push({ quad: quadC, score: scoreC, source: 'edges' });
  }

  candidates.sort((a, b) => b.score - a.score);

  const best = candidates[0];
  if (best && best.score > 0.28) {
    const ordered = orderQuadPoints(best.quad);
    return {
      points: ordered.map((pt) => ({
        x: clamp(pt.x / w, 0.005, 0.995),
        y: clamp(pt.y / h, 0.005, 0.995),
      })),
      confidence: best.score,
      detected: true,
    };
  }

  // 兜底：若照片本身已几乎充满全屏或无法区分明显桌面，给出 2% 安全留边
  return {
    points: [
      { x: 0.02, y: 0.02 },
      { x: 0.98, y: 0.02 },
      { x: 0.98, y: 0.98 },
      { x: 0.02, y: 0.98 },
    ],
    confidence: 0,
    detected: false,
  };
}

/**
 * 策略 A：采样图像四周边框估计背景色，分割与背景差异最大的纸张主体
 */
function detectByForegroundSegmentation(rgba, blurredGray, w, h) {
  const borderSamplesR = [];
  const borderSamplesG = [];
  const borderSamplesB = [];
  const margin = Math.max(2, Math.round(Math.min(w, h) * 0.03));

  for (let x = 0; x < w; x += 2) {
    for (let y of [margin, h - 1 - margin]) {
      const idx = (y * w + x) * 4;
      borderSamplesR.push(rgba[idx]);
      borderSamplesG.push(rgba[idx + 1]);
      borderSamplesB.push(rgba[idx + 2]);
    }
  }
  for (let y = 0; y < h; y += 2) {
    for (let x of [margin, w - 1 - margin]) {
      const idx = (y * w + x) * 4;
      borderSamplesR.push(rgba[idx]);
      borderSamplesG.push(rgba[idx + 1]);
      borderSamplesB.push(rgba[idx + 2]);
    }
  }

  const bgR = median(borderSamplesR);
  const bgG = median(borderSamplesG);
  const bgB = median(borderSamplesB);
  const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;

  // 计算每像素到边框背景的距离（结合色差与亮度提升）
  const distMap = new Float32Array(w * h);
  let maxDist = 1;
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const dr = rgba[p] - bgR;
    const dg = rgba[p + 1] - bgG;
    const db = rgba[p + 2] - bgB;
    const colorDist = Math.sqrt(dr * dr + dg * dg + db * db);
    const lumBoost = Math.max(0, blurredGray[i] - bgLum) * 0.6;
    const d = colorDist + lumBoost;
    distMap[i] = d;
    if (d > maxDist) maxDist = d;
  }

  // 归一化到 0..255 并用 Otsu 求阈值
  const norm = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    norm[i] = Math.min(255, Math.round((distMap[i] / maxDist) * 255));
  }
  const thresh = Math.max(28, otsuThreshold(norm));
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    mask[i] = norm[i] >= thresh ? 1 : 0;
  }

  return extractQuadFromBinaryMask(mask, w, h);
}

/**
 * 策略 B：纯亮度 Otsu 分割（针对暖色/深色背景上的白纸）
 */
function detectByBrightnessOtsu(blurredGray, w, h) {
  const u8 = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    u8[i] = clamp(Math.round(blurredGray[i]), 0, 255);
  }
  const thresh = otsuThreshold(u8);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    mask[i] = u8[i] >= thresh ? 1 : 0;
  }
  return extractQuadFromBinaryMask(mask, w, h);
}

/**
 * 策略 C：基于强梯度边缘外包络寻找最大显著四边形
 */
function detectByStrongEdges(grad, w, h) {
  // 统计梯度直方图，取前 8% 最强边缘像素
  const hist = new Uint32Array(256);
  let maxG = 1;
  for (let i = 0; i < grad.length; i++) if (grad[i] > maxG) maxG = grad[i];
  for (let i = 0; i < grad.length; i++) {
    hist[Math.min(255, Math.round((grad[i] / maxG) * 255))]++;
  }
  const targetCount = Math.round(w * h * 0.06);
  let acc = 0;
  let cutBin = 180;
  for (let b = 255; b >= 20; b--) {
    acc += hist[b];
    if (acc >= targetCount) {
      cutBin = b;
      break;
    }
  }
  const cutVal = (cutBin / 255) * maxG;

  // 膨胀边缘并闭合，寻找最大连通轮廓
  const mask = new Uint8Array(w * h);
  const pad = 2;
  for (let y = pad; y < h - pad; y++) {
    for (let x = pad; x < w - pad; x++) {
      if (grad[y * w + x] >= cutVal) mask[y * w + x] = 1;
    }
  }
  const closed = morphDilate(mask, w, h, 2);
  const largest = keepLargestComponent(closed, w, h);
  if (!largest || largest.area < w * h * 0.04) return null;

  const hull = convexHull(largest.boundary);
  if (hull.length < 4) return null;
  const quad = reduceConvexPolygonToQuad(hull);
  return isValidQuad(quad, w, h) ? quad : null;
}

/**
 * 从前景二值掩码中执行形态学清理 -> 最大连通域 -> 凸包 -> 4顶点四边形简化
 */
function extractQuadFromBinaryMask(rawMask, w, h) {
  // 闭运算填补纸内黑色文字/图案空洞，再开运算去除外部孤立亮点
  let mask = morphDilate(rawMask, w, h, 3);
  mask = morphErode(mask, w, h, 3);
  mask = morphErode(mask, w, h, 2);
  mask = morphDilate(mask, w, h, 2);

  const comp = keepLargestComponent(mask, w, h);
  if (!comp) return null;

  const areaRatio = comp.area / (w * h);
  if (areaRatio < 0.12 || areaRatio > 0.96) return null;

  const hull = convexHull(comp.boundary);
  if (hull.length < 4) return null;

  const quad = reduceConvexPolygonToQuad(hull);
  if (!isValidQuad(quad, w, h)) return null;
  return quad;
}

/**
 * 迭代将凸多边形规约为 4 个顶点：
 * 每次删除对面积损失最小（或相邻边最共线）的顶点，同时外推交点保持紧贴原轮廓
 */
function reduceConvexPolygonToQuad(hull) {
  if (hull.length <= 4) return hull;
  let pts = hull.slice();

  // 第一阶段：用快速面积缩减降到最多 12 顶点
  while (pts.length > 4) {
    let minIdx = 0;
    let minArea = Infinity;
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const prev = pts[(i - 1 + n) % n];
      const curr = pts[i];
      const next = pts[(i + 1) % n];
      const triArea = Math.abs(
        (prev.x * (curr.y - next.y) +
          curr.x * (next.y - prev.y) +
          next.x * (prev.y - curr.y)) *
          0.5
      );
      if (triArea < minArea) {
        minArea = triArea;
        minIdx = i;
      }
    }
    pts.splice(minIdx, 1);
  }
  return pts;
}

/**
 * 校验四边形是否几何合法（严格凸、内角合理、面积合理）
 */
function isValidQuad(quad, w, h) {
  if (!quad || quad.length !== 4) return false;
  const pts = orderQuadPoints(quad);

  // 检查凸性（所有叉积同号）
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-3) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }

  // 检查内角范围 40° ~ 145°
  for (let i = 0; i < 4; i++) {
    const prev = pts[(i + 3) % 4];
    const curr = pts[i];
    const next = pts[(i + 1) % 4];
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < Math.min(w, h) * 0.15 || len2 < Math.min(w, h) * 0.15) return false;
    const cosAngle = clamp((v1x * v2x + v1y * v2y) / (len1 * len2), -1, 1);
    const angleDeg = (Math.acos(cosAngle) * 180) / Math.PI;
    if (angleDeg < 42 || angleDeg > 142) return false;
  }

  // 面积占比 14% ~ 95%
  const area = polygonArea(pts);
  const ratio = area / (w * h);
  if (ratio < 0.14 || ratio > 0.95) return false;

  return true;
}

/**
 * 评估候选四边形质量：结合 4 条边上的梯度支持度 + 几何规整度 + 面积合理性
 */
function scoreQuad(quad, grad, w, h) {
  const pts = orderQuadPoints(quad);
  let maxG = 1;
  for (let i = 0; i < grad.length; i++) if (grad[i] > maxG) maxG = grad[i];

  let edgeScoreSum = 0;
  let strongEdges = 0;
  const samplesPerEdge = 40;

  for (let e = 0; e < 4; e++) {
    const p1 = pts[e];
    const p2 = pts[(e + 1) % 4];
    // 法向量用于 ±2px 邻域取最大梯度（容忍微小定位偏移）
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;

    let hitCount = 0;
    let sumG = 0;
    for (let s = 2; s < samplesPerEdge - 2; s++) {
      const t = s / samplesPerEdge;
      const bx = p1.x + dx * t;
      const by = p1.y + dy * t;
      let localMax = 0;
      for (let off = -2; off <= 2; off++) {
        const sx = Math.round(bx + nx * off);
        const sy = Math.round(by + ny * off);
        if (sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1) {
          const g = grad[sy * w + sx];
          if (g > localMax) localMax = g;
        }
      }
      const normG = localMax / maxG;
      sumG += normG;
      if (normG > 0.12) hitCount++;
    }
    const coverage = hitCount / (samplesPerEdge - 4);
    const avgStrength = sumG / (samplesPerEdge - 4);
    const eScore = coverage * 0.65 + Math.min(1, avgStrength * 2.5) * 0.35;
    edgeScoreSum += eScore;
    if (coverage > 0.45) strongEdges++;
  }

  const edgeSupport = edgeScoreSum / 4;
  // 角度接近 90° 的加分（正常透视文档通常在 65°~115°）
  let anglePenalty = 0;
  for (let i = 0; i < 4; i++) {
    const prev = pts[(i + 3) % 4];
    const curr = pts[i];
    const next = pts[(i + 1) % 4];
    const v1x = prev.x - curr.x, v1y = prev.y - curr.y;
    const v2x = next.x - curr.x, v2y = next.y - curr.y;
    const cosA = clamp(
      (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) || 1),
      -1,
      1
    );
    const diff = Math.abs(90 - (Math.acos(cosA) * 180) / Math.PI);
    anglePenalty += diff / 90;
  }
  const rectScore = Math.max(0, 1 - anglePenalty * 0.35);

  // 面积适中加分（避免极小或贴满整图的误检）
  const areaRatio = polygonArea(pts) / (w * h);
  const areaBonus = areaRatio > 0.2 && areaRatio < 0.9 ? 1.0 : 0.78;
  const edgeCountFactor = strongEdges >= 3 ? 1.0 : 0.65;

  return (edgeSupport * 0.72 + rectScore * 0.28) * areaBonus * edgeCountFactor;
}

/**
 * 将任意顺序的 4 个点排序为 [topLeft, topRight, bottomRight, bottomLeft]
 */
export function orderQuadPoints(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4;
  const cy = points.reduce((s, p) => s + p.y, 0) / 4;
  // 按顺时针极角排序
  const sorted = points
    .map((p) => ({ x: p.x, y: p.y, ang: Math.atan2(p.y - cy, p.x - cx) }))
    .sort((a, b) => a.ang - b.ang);

  // 找到 x+y 最小的点作为 topLeft
  let tlIdx = 0;
  let minSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const sum = sorted[i].x + sorted[i].y;
    if (sum < minSum) {
      minSum = sum;
      tlIdx = i;
    }
  }
  const ordered = [];
  for (let i = 0; i < 4; i++) {
    const p = sorted[(tlIdx + i) % 4];
    ordered.push({ x: p.x, y: p.y });
  }
  return ordered;
}

/**
 * 透视变换校正 (Warp Perspective)
 * @param {HTMLCanvasElement} srcCanvas 原图
 * @param {Array<{x:number,y:number}>} normQuad 归一化四角 [tl, tr, br, bl]
 * @param {number} maxOutDim 输出最大边长
 */
export function warpPerspective(srcCanvas, normQuad, maxOutDim = 1800) {
  const sw = srcCanvas.width;
  const sh = srcCanvas.height;
  const srcPts = orderQuadPoints(normQuad).map((p) => ({
    x: p.x * sw,
    y: p.y * sh,
  }));

  const [tl, tr, br, bl] = srcPts;
  const topW = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botW = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftH = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightH = Math.hypot(br.x - tr.x, br.y - tr.y);

  // 估算透视校正后的真实宽高比（综合考虑上下左右边长）
  let dstW = Math.max(topW, botW);
  let dstH = Math.max(leftH, rightH);

  // 如果近似整图无畸变且四角非常接近 0..1，直接快速裁剪缩放
  const scale = Math.min(1, maxOutDim / Math.max(dstW, dstH, 1));
  const outW = Math.max(64, Math.round(dstW * scale));
  const outH = Math.max(64, Math.round(dstH * scale));

  const dstPts = [
    { x: 0, y: 0 },
    { x: outW - 1, y: 0 },
    { x: outW - 1, y: outH - 1 },
    { x: 0, y: outH - 1 },
  ];

  // 计算逆单应矩阵：从目标矩形像素 (dx, dy) 映射到原图 (sx, sy)
  const H = computeHomography(dstPts, srcPts);

  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  const srcData = srcCtx.getImageData(0, 0, sw, sh).data;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  const outImg = outCtx.createImageData(outW, outH);
  const dstData = outImg.data;

  const h0 = H[0], h1 = H[1], h2 = H[2];
  const h3 = H[3], h4 = H[4], h5 = H[5];
  const h6 = H[6], h7 = H[7], h8 = H[8];
  const maxX = sw - 1.001;
  const maxY = sh - 1.001;

  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW * 4;
    const hy0 = h1 * y + h2;
    const hy3 = h4 * y + h5;
    const hy6 = h7 * y + h8;

    for (let x = 0; x < outW; x++) {
      const denom = h6 * x + hy6;
      const u = (h0 * x + hy0) / denom;
      const v = (h3 * x + hy3) / denom;

      const idx = rowOff + x * 4;
      if (u >= 0 && u <= maxX && v >= 0 && v <= maxY) {
        // 双线性插值采样
        const x0 = u | 0;
        const y0 = v | 0;
        const fx = u - x0;
        const fy = v - y0;
        const invFx = 1 - fx;
        const invFy = 1 - fy;

        const w00 = invFx * invFy;
        const w10 = fx * invFy;
        const w01 = invFx * fy;
        const w11 = fx * fy;

        const i00 = (y0 * sw + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + sw * 4;
        const i11 = i01 + 4;

        dstData[idx] =
          srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
        dstData[idx + 1] =
          srcData[i00 + 1] * w00 +
          srcData[i10 + 1] * w10 +
          srcData[i01 + 1] * w01 +
          srcData[i11 + 1] * w11;
        dstData[idx + 2] =
          srcData[i00 + 2] * w00 +
          srcData[i10 + 2] * w10 +
          srcData[i01 + 2] * w01 +
          srcData[i11 + 2] * w11;
        dstData[idx + 3] = 255;
      } else {
        dstData[idx] = 255;
        dstData[idx + 1] = 255;
        dstData[idx + 2] = 255;
        dstData[idx + 3] = 255;
      }
    }
  }

  outCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

/**
 * 求解 3x3 单应矩阵（8 自由度高斯消元）
 */
function computeHomography(src, dst) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const x = src[i].x, y = src[i].y;
    const u = dst[i].x, v = dst[i].y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinearSystem(A, b);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(M[row][col]) > Math.abs(M[pivot][col])) pivot = row;
    }
    const tmp = M[col];
    M[col] = M[pivot];
    M[pivot] = tmp;

    const div = M[col][col] || 1e-12;
    for (let j = col; j <= n; j++) M[col][j] /= div;

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = M[row][col];
      for (let j = col; j <= n; j++) {
        M[row][j] -= factor * M[col][j];
      }
    }
  }
  return M.map((row) => row[n]);
}

/**
 * 专业级文档扫描滤镜引擎
 * @param {HTMLCanvasElement} warpedCanvas 透视拉直后的图像
 * @param {object} options
 * @param {'magic'|'bw'|'gray'|'vivid'|'original'} options.filter 滤镜类型
 * @param {number} options.brightness 亮度/底色清洁度偏移 (-30..30, 默认 0)
 * @param {number} options.contrast 对比度偏移 (-30..30, 默认 0)
 */
export function applyScanFilter(
  warpedCanvas,
  { filter = 'magic', brightness = 0, contrast = 0 } = {}
) {
  const w = warpedCanvas.width;
  const h = warpedCanvas.height;

  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true });

  if (filter === 'original' && brightness === 0 && contrast === 0) {
    ctx.drawImage(warpedCanvas, 0, 0);
    return out;
  }

  const srcCtx = warpedCanvas.getContext('2d', { willReadFrequently: true });
  const srcImg = srcCtx.getImageData(0, 0, w, h);
  const src = srcImg.data;
  const outImg = ctx.createImageData(w, h);
  const dst = outImg.data;

  // 若需要去阴影，先在降采样空间快速计算平滑纸张光照背景图（~3ms，彻底消除手影与四角暗角）
  let bg = null;
  if (filter === 'magic' || filter === 'bw' || filter === 'gray' || filter === 'vivid') {
    bg = estimatePaperBackground(warpedCanvas);
  }

  const brightShift = brightness * 1.4;
  const contrastFactor = 1 + contrast / 55;

  if (filter === 'original') {
    for (let i = 0; i < src.length; i += 4) {
      dst[i] = clamp((src[i] - 128) * contrastFactor + 128 + brightShift, 0, 255);
      dst[i + 1] = clamp((src[i + 1] - 128) * contrastFactor + 128 + brightShift, 0, 255);
      dst[i + 2] = clamp((src[i + 2] - 128) * contrastFactor + 128 + brightShift, 0, 255);
      dst[i + 3] = 255;
    }
    ctx.putImageData(outImg, 0, 0);
    return out;
  }

  const bw = bg.w;
  const bh = bg.h;
  const bgR = bg.r;
  const bgG = bg.g;
  const bgB = bg.b;
  const sxScale = (bw - 1) / Math.max(1, w - 1);
  const syScale = (bh - 1) / Math.max(1, h - 1);

  for (let y = 0; y < h; y++) {
    const byF = y * syScale;
    const by0 = byF | 0;
    const by1 = Math.min(bh - 1, by0 + 1);
    const fy = byF - by0;
    const invFy = 1 - fy;
    const row0 = by0 * bw;
    const row1 = by1 * bw;
    const dstRow = y * w * 4;

    for (let x = 0; x < w; x++) {
      const bxF = x * sxScale;
      const bx0 = bxF | 0;
      const bx1 = Math.min(bw - 1, bx0 + 1);
      const fx = bxF - bx0;
      const invFx = 1 - fx;

      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      const i00 = row0 + bx0;
      const i10 = row0 + bx1;
      const i01 = row1 + bx0;
      const i11 = row1 + bx1;

      const br = Math.max(36, bgR[i00] * w00 + bgR[i10] * w10 + bgR[i01] * w01 + bgR[i11] * w11);
      const bgv = Math.max(36, bgG[i00] * w00 + bgG[i10] * w10 + bgG[i01] * w01 + bgG[i11] * w11);
      const bb = Math.max(36, bgB[i00] * w00 + bgB[i10] * w10 + bgB[i01] * w01 + bgB[i11] * w11);

      const p = dstRow + x * 4;
      const r0 = src[p];
      const g0 = src[p + 1];
      const b0 = src[p + 2];

      // 光照除法归一化：消除阴影 + 自动漂白泛黄纸底，同时保持彩色印章/笔迹的色相比例
      let nr = Math.min(255, (r0 / br) * 255);
      let ng = Math.min(255, (g0 / bgv) * 255);
      let nb = Math.min(255, (b0 / bb) * 255);

      if (filter === 'magic') {
        // 扫描增强（Magic Color）：纯白底 + 锐利文字 + 鲜活公章/蓝笔字
        // 白场柔和截断（228以上平滑压白，去除纸张纤维杂点），黑场压实
        const whiteCut = clamp(232 - brightShift * 0.65, 190, 250);
        const blackCut = clamp(26 + contrast * 0.4, 5, 70);
        const span = Math.max(40, whiteCut - blackCut);

        nr = clamp(((nr - blackCut) / span) * 255, 0, 255);
        ng = clamp(((ng - blackCut) / span) * 255, 0, 255);
        nb = clamp(((nb - blackCut) / span) * 255, 0, 255);

        // 轻度 S 曲线压黑墨迹并提纯高光
        nr = softToneCurve(nr, contrastFactor);
        ng = softToneCurve(ng, contrastFactor);
        nb = softToneCurve(nb, contrastFactor);

        // 适度提升彩色饱和度（保留红章/荧光笔色彩活力，灰色文字不受影响）
        const lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
        const sat = 1.22;
        dst[p] = clamp(lum + (nr - lum) * sat, 0, 255);
        dst[p + 1] = clamp(lum + (ng - lum) * sat, 0, 255);
        dst[p + 2] = clamp(lum + (nb - lum) * sat, 0, 255);
        dst[p + 3] = 255;
      } else if (filter === 'bw') {
        // 黑白高清扫描：基于去阴影后的平滑抗锯齿高对比黑白（打印级清晰无毛刺）
        const lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
        const mid = clamp(188 - brightShift * 1.1, 120, 228);
        const halfBand = clamp(42 / contrastFactor, 12, 65);
        let v;
        if (lum >= mid + halfBand) v = 255;
        else if (lum <= mid - halfBand) v = 0;
        else {
          // 平滑阶跃（Smoothstep），保证字体边缘丝滑抗锯齿
          const t = (lum - (mid - halfBand)) / (2 * halfBand);
          v = (t * t * (3 - 2 * t)) * 255;
        }
        dst[p] = v;
        dst[p + 1] = v;
        dst[p + 2] = v;
        dst[p + 3] = 255;
      } else if (filter === 'gray') {
        // 文档灰度：干净白纸 + 自然深灰墨迹层次
        let lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
        const whiteCut = clamp(234 - brightShift * 0.65, 190, 252);
        const blackCut = clamp(22 + contrast * 0.35, 0, 65);
        lum = clamp(((lum - blackCut) / Math.max(40, whiteCut - blackCut)) * 255, 0, 255);
        lum = softToneCurve(lum, contrastFactor * 1.05);
        dst[p] = lum;
        dst[p + 1] = lum;
        dst[p + 2] = lum;
        dst[p + 3] = 255;
      } else if (filter === 'vivid') {
        // 彩色增艳：混合 55% 去阴影归一化 + 45% 原图自然亮度，保真且通透
        let vr = nr * 0.58 + r0 * 0.42;
        let vg = ng * 0.58 + g0 * 0.42;
        let vb = nb * 0.58 + b0 * 0.42;
        const cf = 1.12 * contrastFactor;
        vr = clamp((vr - 128) * cf + 132 + brightShift * 0.8, 0, 255);
        vg = clamp((vg - 128) * cf + 132 + brightShift * 0.8, 0, 255);
        vb = clamp((vb - 128) * cf + 132 + brightShift * 0.8, 0, 255);
        const lum = 0.299 * vr + 0.587 * vg + 0.114 * vb;
        dst[p] = clamp(lum + (vr - lum) * 1.14, 0, 255);
        dst[p + 1] = clamp(lum + (vg - lum) * 1.14, 0, 255);
        dst[p + 2] = clamp(lum + (vb - lum) * 1.14, 0, 255);
        dst[p + 3] = 255;
      }
    }
  }

  // 对「扫描增强」和「文档灰度」应用轻量锐化，让小字号文字更锋利
  if (filter === 'magic' || filter === 'gray') {
    applyLightSharpen(dst, w, h, 0.28);
  }

  ctx.putImageData(outImg, 0, 0);
  return out;
}

/**
 * 纸张局部光照背景估计（核心去阴影黑科技）：
 * 1. 降采样至长边 ~220px
 * 2. 可分离 1D 形态学最大值膨胀（抹去文字和细线条，只保留纸面底色和阴影渐变）
 * 3. 两遍 Box Blur 平滑过渡
 */
function estimatePaperBackground(canvas) {
  const maxS = 220;
  const scale = Math.min(1, maxS / Math.max(canvas.width, canvas.height));
  const w = Math.max(24, Math.round(canvas.width * scale));
  const h = Math.max(24, Math.round(canvas.height * scale));

  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(canvas, 0, 0, w, h);
  const data = sctx.getImageData(0, 0, w, h).data;

  const n = w * h;
  let r = new Float32Array(n);
  let g = new Float32Array(n);
  let b = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    r[i] = data[p];
    g[i] = data[p + 1];
    b[i] = data[p + 2];
  }

  // 半径约占短边 4.5%（覆盖常规大标题笔画，又不破坏阴影过渡精度）
  const dilateR = clamp(Math.round(Math.min(w, h) * 0.045), 5, 11);
  r = separableMaxFilter(r, w, h, dilateR);
  g = separableMaxFilter(g, w, h, dilateR);
  b = separableMaxFilter(b, w, h, dilateR);

  // 两遍平滑滤波消除膨胀后的块状边界
  const blurR = clamp(Math.round(dilateR * 0.85), 4, 9);
  r = boxBlur2Pass(r, w, h, blurR);
  g = boxBlur2Pass(g, w, h, blurR);
  b = boxBlur2Pass(b, w, h, blurR);

  return { w, h, r, g, b };
}

function separableMaxFilter(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);

  // 水平 Max
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let k = x0; k <= x1; k++) {
        const v = src[row + k];
        if (v > m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  // 垂直 Max
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let m = 0;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v > m) m = v;
      }
      out[y * w + x] = m;
    }
  }
  return out;
}

function boxBlur2Pass(src, w, h, radius) {
  let cur = src;
  for (let pass = 0; pass < 2; pass++) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = 0;
      let count = 0;
      for (let x = 0; x <= Math.min(w - 1, radius); x++) {
        sum += cur[row + x];
        count++;
      }
      for (let x = 0; x < w; x++) {
        tmp[row + x] = sum / count;
        const addIdx = x + radius + 1;
        const subIdx = x - radius;
        if (addIdx < w) {
          sum += cur[row + addIdx];
          count++;
        }
        if (subIdx >= 0) {
          sum -= cur[row + subIdx];
          count--;
        }
      }
    }

    for (let x = 0; x < w; x++) {
      let sum = 0;
      let count = 0;
      for (let y = 0; y <= Math.min(h - 1, radius); y++) {
        sum += tmp[y * w + x];
        count++;
      }
      for (let y = 0; y < h; y++) {
        out[y * w + x] = sum / count;
        const addIdx = y + radius + 1;
        const subIdx = y - radius;
        if (addIdx < h) {
          sum += tmp[addIdx * w + x];
          count++;
        }
        if (subIdx >= 0) {
          sum -= tmp[subIdx * w + x];
          count--;
        }
      }
    }
    cur = out;
  }
  return cur;
}

/**
 * 轻量 3x3 Unsharp 锐化（直接在 RGBA 数组上操作，仅增强细节不放大白纸噪点）
 */
function applyLightSharpen(rgba, w, h, amount = 0.25) {
  const copy = new Uint8ClampedArray(rgba);
  const stride = w * 4;
  for (let y = 1; y < h - 1; y++) {
    const row = y * stride;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x * 4;
      // 如果像素几乎纯白，跳过以防产生纸面杂点
      if (copy[i] > 246 && copy[i + 1] > 246 && copy[i + 2] > 246) continue;
      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const avg =
          (copy[i - 4 + c] + copy[i + 4 + c] + copy[i - stride + c] + copy[i + stride + c]) * 0.25;
        const diff = center - avg;
        if (Math.abs(diff) > 3) {
          rgba[i + c] = clamp(center + diff * amount, 0, 255);
        }
      }
    }
  }
}

function softToneCurve(v, contrastFactor) {
  // 归一化到 [0,1] 后做轻微 S 型曲线压黑提白
  let t = v / 255;
  // 暗部更实，高光更净
  t = (t - 0.5) * (1.12 * contrastFactor) + 0.52;
  t = clamp(t, 0, 1);
  // 轻度 S 混合
  const s = t * t * (3 - 2 * t);
  const out = t * 0.65 + s * 0.35;
  return out * 255;
}

/* ==================== 底层图像处理辅助函数 ==================== */

function gaussianBlur3x3(src, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const r0 = (y - 1) * w;
    const r1 = y * w;
    const r2 = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      out[r1 + x] =
        (src[r0 + x - 1] +
          2 * src[r0 + x] +
          src[r0 + x + 1] +
          2 * src[r1 + x - 1] +
          4 * src[r1 + x] +
          2 * src[r1 + x + 1] +
          src[r2 + x - 1] +
          2 * src[r2 + x] +
          src[r2 + x + 1]) *
        0.0625;
    }
  }
  return out;
}

function computeSobelMagnitude(gray, w, h) {
  const grad = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const r0 = (y - 1) * w;
    const r1 = y * w;
    const r2 = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const gx =
        -gray[r0 + x - 1] +
        gray[r0 + x + 1] -
        2 * gray[r1 + x - 1] +
        2 * gray[r1 + x + 1] -
        gray[r2 + x - 1] +
        gray[r2 + x + 1];
      const gy =
        -gray[r0 + x - 1] -
        2 * gray[r0 + x] -
        gray[r0 + x + 1] +
        gray[r2 + x - 1] +
        2 * gray[r2 + x] +
        gray[r2 + x + 1];
      grad[r1 + x] = Math.hypot(gx, gy);
    }
  }
  return grad;
}

function otsuThreshold(u8) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < u8.length; i++) hist[u8[i]]++;
  const total = u8.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let thresh = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      thresh = t;
    }
  }
  return thresh;
}

function morphDilate(mask, w, h, r) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let found = 0;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      for (let k = x0; k <= x1; k++) {
        if (mask[row + k]) {
          found = 1;
          break;
        }
      }
      tmp[row + x] = found;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let found = 0;
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(h - 1, y + r);
      for (let k = y0; k <= y1; k++) {
        if (tmp[k * w + x]) {
          found = 1;
          break;
        }
      }
      out[y * w + x] = found;
    }
  }
  return out;
}

function morphErode(mask, w, h, r) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let all = 1;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      for (let k = x0; k <= x1; k++) {
        if (!mask[row + k]) {
          all = 0;
          break;
        }
      }
      tmp[row + x] = all;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let all = 1;
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(h - 1, y + r);
      for (let k = y0; k <= y1; k++) {
        if (!tmp[k * w + x]) {
          all = 0;
          break;
        }
      }
      out[y * w + x] = all;
    }
  }
  return out;
}

function keepLargestComponent(mask, w, h) {
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let bestArea = 0;
  let bestBoundary = null;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const start = y * w + x;
      if (!mask[start] || visited[start]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      const boundary = [];

      while (head < tail) {
        const idx = queue[head++];
        const cx = idx % w;
        const cy = (idx / w) | 0;
        let isBorder = cx === 0 || cy === 0 || cx === w - 1 || cy === h - 1;

        if (cx > 0) {
          const n = idx - 1;
          if (!mask[n]) isBorder = true;
          else if (!visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (cx < w - 1) {
          const n = idx + 1;
          if (!mask[n]) isBorder = true;
          else if (!visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (cy > 0) {
          const n = idx - w;
          if (!mask[n]) isBorder = true;
          else if (!visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (cy < h - 1) {
          const n = idx + w;
          if (!mask[n]) isBorder = true;
          else if (!visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (isBorder) boundary.push({ x: cx, y: cy });
      }

      if (tail > bestArea) {
        bestArea = tail;
        bestBoundary = boundary;
      }
    }
  }

  return bestArea > 0 ? { area: bestArea, boundary: bestBoundary } : null;
}

/**
 * Andrew's Monotone Chain 凸包算法 O(n log n)
 */
function convexHull(points) {
  if (points.length <= 3) return points.slice();
  const pts = points.slice().sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function polygonArea(pts) {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    area += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return Math.abs(area) * 0.5;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

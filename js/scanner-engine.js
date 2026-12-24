/**
 * SnapScan 核心纯前端文档扫描引擎 (v2 - 工业级防误切 + 自动文字行扶正)
 * 零外部依赖 · 全本地离线计算 · 毫秒级响应
 *
 * 包含：
 * 1. 自动文档边缘检测 (detectDocumentQuad) — 边框色差前置校验 + 抗阴影前景分割 + 四边直线拟合求交 + 防切字保护
 * 2. 高精度透视校正 (warpPerspective) — 单应矩阵求解 + 双线性插值
 * 3. 专业级去阴影扫描滤镜 (applyScanFilter) — 降采样形态学闭运算光照归一化 + 5种专业模式 + 亮度/对比度微调
 * 4. 自动文字行扶正引擎 (detectTextSkewAngle / rotateCanvasDeskew) — 水平投影差分能量粗精双搜，精准校正 ±20° 歪斜文档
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
    el.onerror = () => {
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
 *
 * 严格遵循“宁可交给文字行自动扶正，绝不把内部文字或阴影误切斜”的原则：
 * 只有当照片中确实存在清晰的外部桌面背景与完整的四条纸张直边时，才返回透视四边形；
 * 否则返回完整画幅，交由后续自动扶正引擎将文字精准摆正。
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

  // 1. 灰度图 + 高斯模糊
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  const blurred = gaussianBlur3x3(gray, w, h);
  const grad = computeSobelMagnitude(blurred, w, h);

  // 2. 分层检测策略：
  // 策略 1（优先，完整桌面场景）：若至少 3 条边露出明显桌面，用抗阴影边界泛洪 + 四边直线精修
  const borderStats = analyzeBorderVsCenter(data, blurred, w, h);
  const candidates = [];

  if (borderStats.hasDistinctBorder) {
    const quadA = detectByBorderFloodFill(data, blurred, borderStats, w, h);
    if (quadA) {
      const refinedA = refineQuadEdges(quadA, grad, w, h);
      const scoreA = scoreQuadStrict(refinedA, data, blurred, grad, w, h);
      candidates.push({ quad: refinedA, score: scoreA, source: 'floodfill' });
    }

    const quadB = detectByChromaBackgroundDistance(data, blurred, borderStats, w, h);
    if (quadB) {
      const refinedB = refineQuadEdges(quadB, grad, w, h);
      const scoreB = scoreQuadStrict(refinedB, data, blurred, grad, w, h);
      candidates.push({ quad: refinedB, score: scoreB, source: 'chroma' });
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (best && best.score >= 0.55) {
      const ordered = orderQuadPoints(best.quad);
      return {
        points: ordered.map((pt) => ({
          x: clamp(pt.x / w, 0.004, 0.996),
          y: clamp(pt.y / h, 0.004, 0.996),
        })),
        confidence: best.score,
        detected: true,
      };
    }
  }

  // 策略 2（单边/双边/三边近拍场景）：独立检测每一侧是否存在桌面暗边，RANSAC 拟合直线求交切净黑边并拉直梯形
  const sideQuad = detectByIndependentSides(data, blurred, borderStats.centerLum, w, h);
  if (sideQuad) {
    return {
      points: sideQuad.points.map((pt) => ({
        x: clamp(pt.x / w, 0.002, 0.998),
        y: clamp(pt.y / h, 0.002, 0.998),
      })),
      confidence: sideQuad.confidence,
      detected: true,
    };
  }

  return fullFrameFallback();
}

/**
 * 独立四边桌面暗边检测 + RANSAC 直线拟合（防切阴影加强版）：
 * 仅切除真正极暗、与纸张之间存在陡峭物理边缘阶跃的外部桌面黑条（最大深度 ≤ 14%），
 * 严禁把纸张上的柔和手机阴影或包含文字的区域误切掉！
 */
function detectByIndependentSides(rgba, blurred, centerLum, w, h) {
  const paperLumRef = Math.max(150, centerLum);
  // 严格极暗门槛：必须是明显黑/深色桌面（绝不把灰度 120~160 的纸上阴影当成桌面）
  const darkThresh = Math.min(105, paperLumRef * 0.56);
  const brightThresh = Math.max(darkThresh + 36, paperLumRef * 0.78);

  // 最大只切外圈 14%，防止大块顶部阴影把标题/甲方/乙方裁掉
  const maxDepthX = Math.round(w * 0.14);
  const maxDepthY = Math.round(h * 0.14);

  const scanSide = (side) => {
    const pts = [];
    const totalScans = side === 'left' || side === 'right' ? Math.floor((h * 0.84) / 3) : Math.floor((w * 0.84) / 3);

    if (side === 'left' || side === 'right') {
      const y0 = Math.round(h * 0.08);
      const y1 = Math.round(h * 0.92);
      const dir = side === 'left' ? 1 : -1;
      const startX = side === 'left' ? 1 : w - 2;
      for (let y = y0; y < y1; y += 3) {
        if (blurred[y * w + startX] > darkThresh) continue;
        for (let d = 2; d < maxDepthX; d++) {
          const x = startX + dir * d;
          const lum = blurred[y * w + x];
          if (lum >= brightThresh) {
            // 强制校验 4px 内存在陡峭纸边跃变（区分锐利纸边 vs 柔和阴影渐变）
            const prevX = clamp(x - dir * 4, 0, w - 1);
            const checkX = clamp(x + dir * 5, 0, w - 1);
            if (lum - blurred[y * w + prevX] >= 28 && blurred[y * w + checkX] >= brightThresh - 10) {
              pts.push({ x: x + dir * 2, y });
              break;
            }
          }
        }
      }
    } else {
      const x0 = Math.round(w * 0.08);
      const x1 = Math.round(w * 0.92);
      const dir = side === 'top' ? 1 : -1;
      const startY = side === 'top' ? 1 : h - 2;
      for (let x = x0; x < x1; x += 3) {
        if (blurred[startY * w + x] > darkThresh) continue;
        for (let d = 2; d < maxDepthY; d++) {
          const y = startY + dir * d;
          const lum = blurred[y * w + x];
          if (lum >= brightThresh) {
            const prevY = clamp(y - dir * 4, 0, h - 1);
            const checkY = clamp(y + dir * 5, 0, h - 1);
            if (lum - blurred[prevY * w + x] >= 28 && blurred[checkY * w + x] >= brightThresh - 10) {
              pts.push({ x, y: y + dir * 2 });
              break;
            }
          }
        }
      }
    }

    if (pts.length < Math.max(14, totalScans * 0.42)) return null;
    const fitted = fitLineRansac(pts, 2.8);
    if (!fitted || fitted.inliers < Math.max(12, pts.length * 0.58)) return null;
    return fitted.line;
  };

  const topLine = scanSide('top');
  const rightLine = scanSide('right');
  const bottomLine = scanSide('bottom');
  const leftLine = scanSide('left');

  const detectedCount = [topLine, rightLine, bottomLine, leftLine].filter(Boolean).length;
  if (detectedCount === 0) return null;

  // 未检出暗边的侧直接采用画布外框直线
  const lTop = topLine || lineFromTwoPoints({ x: 0, y: 0 }, { x: w - 1, y: 0 });
  const lRight = rightLine || lineFromTwoPoints({ x: w - 1, y: 0 }, { x: w - 1, y: h - 1 });
  const lBottom = bottomLine || lineFromTwoPoints({ x: w - 1, y: h - 1 }, { x: 0, y: h - 1 });
  const lLeft = leftLine || lineFromTwoPoints({ x: 0, y: h - 1 }, { x: 0, y: 0 });

  const tl = intersectLines(lLeft, lTop);
  const tr = intersectLines(lTop, lRight);
  const br = intersectLines(lRight, lBottom);
  const bl = intersectLines(lBottom, lLeft);

  if (!tl || !tr || !br || !bl) return null;
  const quad = [tl, tr, br, bl].map((p) => ({
    x: clamp(p.x, 0, w - 1),
    y: clamp(p.y, 0, h - 1),
  }));

  if (!isValidQuad(quad, w, h, 0.992)) return null;
  return { points: orderQuadPoints(quad), confidence: 0.72 + detectedCount * 0.06 };
}

/**
 * 轻量确定性 RANSAC 直线拟合（抗孤立噪点与局部阴影缺口）
 */
function fitLineRansac(pts, distThresh = 3.0) {
  const n = pts.length;
  if (n < 6) return null;
  let bestInliers = [];
  const step = Math.max(1, Math.floor(n / 18));

  for (let i = 0; i < n; i += step) {
    for (let j = i + Math.max(2, Math.floor(n / 6)); j < n; j += step) {
      const p1 = pts[i];
      const p2 = pts[j];
      if (Math.hypot(p2.x - p1.x, p2.y - p1.y) < 12) continue;
      const line = lineFromTwoPoints(p1, p2);
      const inliers = [];
      for (let k = 0; k < n; k++) {
        const d = Math.abs(line.a * pts[k].x + line.b * pts[k].y + line.c);
        if (d <= distThresh) inliers.push(pts[k]);
      }
      if (inliers.length > bestInliers.length) {
        bestInliers = inliers;
      }
    }
  }

  if (bestInliers.length < 6) return null;
  const refined = fitWeightedLine(bestInliers.map((p) => ({ x: p.x, y: p.y, w: 1 })));
  return refined ? { line: refined, inliers: bestInliers.length } : null;
}

function fullFrameFallback() {
  return {
    points: [
      { x: 0.005, y: 0.005 },
      { x: 0.995, y: 0.005 },
      { x: 0.995, y: 0.995 },
      { x: 0.005, y: 0.995 },
    ],
    confidence: 0,
    detected: false,
  };
}

/**
 * 判断图像四周是否确实存在可区分的桌面背景，并精确建模桌面的 RGB 与色度分布
 */
function analyzeBorderVsCenter(rgba, blurredGray, w, h) {
  const m = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  const bR = [], bG = [], bB = [], bLum = [];
  const sides = { top: [], bottom: [], left: [], right: [] };

  for (let x = m; x < w - m; x += 2) {
    let idx = (m * w + x) * 4;
    bR.push(rgba[idx]); bG.push(rgba[idx + 1]); bB.push(rgba[idx + 2]);
    let l = blurredGray[m * w + x]; bLum.push(l); sides.top.push(l);

    idx = ((h - 1 - m) * w + x) * 4;
    bR.push(rgba[idx]); bG.push(rgba[idx + 1]); bB.push(rgba[idx + 2]);
    l = blurredGray[(h - 1 - m) * w + x]; bLum.push(l); sides.bottom.push(l);
  }
  for (let y = m; y < h - m; y += 2) {
    let idx = (y * w + m) * 4;
    bR.push(rgba[idx]); bG.push(rgba[idx + 1]); bB.push(rgba[idx + 2]);
    let l = blurredGray[y * w + m]; bLum.push(l); sides.left.push(l);

    idx = (y * w + (w - 1 - m)) * 4;
    bR.push(rgba[idx]); bG.push(rgba[idx + 1]); bB.push(rgba[idx + 2]);
    l = blurredGray[y * w + (w - 1 - m)]; bLum.push(l); sides.right.push(l);
  }

  // 采样画面中心区域的高分位亮度（80%分位代表纸面真实底色，不受黑字拉低）
  const cR = [], cG = [], cB = [], cLum = [];
  const x0 = Math.round(w * 0.25), x1 = Math.round(w * 0.75);
  const y0 = Math.round(h * 0.25), y1 = Math.round(h * 0.75);
  for (let y = y0; y < y1; y += 3) {
    for (let x = x0; x < x1; x += 3) {
      const idx = (y * w + x) * 4;
      cR.push(rgba[idx]); cG.push(rgba[idx + 1]); cB.push(rgba[idx + 2]);
      cLum.push(blurredGray[y * w + x]);
    }
  }

  const bgR = median(bR), bgG = median(bG), bgB = median(bB);
  const borderLum = median(bLum);
  const bgSum = bgR + bgG + bgB + 1;
  const bgCr = bgR / bgSum;
  const bgCg = bgG / bgSum;
  const bgCb = bgB / bgSum;

  // 计算桌面边缘像素自身到桌面中位色的离散度（MAD），用于精准设定“非桌面”阈值
  const bgDists = [];
  for (let i = 0; i < bR.length; i++) {
    const r = bR[i], g = bG[i], b = bB[i];
    const rgbDist = Math.hypot(r - bgR, g - bgG, b - bgB);
    const s = r + g + b + 1;
    const chromaDist = Math.hypot(r / s - bgCr, g / s - bgCg, b / s - bgCb) * 260;
    bgDists.push(rgbDist + chromaDist);
  }
  const bgP85Dist = percentile(bgDists, 0.85);

  const centerR = percentile(cR, 0.8), centerG = percentile(cG, 0.8), centerB = percentile(cB, 0.8);
  const centerLum = percentile(cLum, 0.8);
  const cSum = centerR + centerG + centerB + 1;
  const centerChromaDist = Math.hypot(centerR / cSum - bgCr, centerG / cSum - bgCg, centerB / cSum - bgCb) * 260;
  const colorDiff = Math.hypot(centerR - bgR, centerG - bgG, centerB - bgB) + centerChromaDist * 0.5;
  const lumDiff = centerLum - borderLum;

  // 至少 3 条边明显区别于中心纸底（排除仅一角有桌面的满屏近拍）
  let distinctSides = 0;
  for (const arr of [sides.top, sides.bottom, sides.left, sides.right]) {
    if (centerLum - median(arr) > 22) distinctSides++;
  }

  const hasDistinctBorder =
    (colorDiff > 36 && distinctSides >= 3) || (lumDiff > 32 && distinctSides >= 3);

  return {
    bgR, bgG, bgB, bgCr, bgCg, bgCb, bgP85Dist,
    borderLum, centerLum, colorDiff, distinctSides, hasDistinctBorder,
  };
}

/**
 * 计算像素与桌面背景的综合距离（RGB 距离 + 光照不变色度距离）
 * 纸张即使处于 50% 强阴影下，其色度与相对亮度仍远大于桌面离散度，绝不会被误切！
 */
function pixelBgDistance(r, g, b, stats) {
  const rgbDist = Math.hypot(r - stats.bgR, g - stats.bgG, b - stats.bgB);
  const s = r + g + b + 1;
  const chromaDist =
    Math.hypot(r / s - stats.bgCr, g / s - stats.bgCg, b / s - stats.bgCb) * 260;
  return rgbDist + chromaDist;
}

/**
 * 策略 A：从图像四条外边界向内泛洪标记桌面背景，取反得到完整抗阴影纸张掩码
 */
function detectByBorderFloodFill(rgba, blurredGray, stats, w, h) {
  // 阈值严格锚定在“桌面自身 85% 分布 + 安全缓冲”，绝不使用容易劈开阴影纸的 Otsu
  const bgThresh = clamp(Math.max(stats.bgP85Dist * 1.45 + 18, 42), 42, Math.min(115, stats.colorDiff * 0.62));
  const bgMask = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0, tail = 0;

  const isBgPixel = (idx) => {
    const p = idx * 4;
    const dist = pixelBgDistance(rgba[p], rgba[p + 1], rgba[p + 2], stats);
    if (dist <= bgThresh) return true;
    // 若像素比桌面更暗且色差不大，也属于桌面阴影区
    const lum = blurredGray[idx];
    if (lum <= stats.borderLum + 14 && dist <= bgThresh * 1.3) return true;
    return false;
  };

  const trySeed = (x, y) => {
    const idx = y * w + x;
    if (!bgMask[idx] && isBgPixel(idx)) {
      bgMask[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) {
    trySeed(x, 0);
    trySeed(x, h - 1);
  }
  for (let y = 0; y < h; y++) {
    trySeed(0, y);
    trySeed(w - 1, y);
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % w;
    const y = (idx / w) | 0;
    if (x > 0) {
      const n = idx - 1;
      if (!bgMask[n] && isBgPixel(n)) { bgMask[n] = 1; queue[tail++] = n; }
    }
    if (x < w - 1) {
      const n = idx + 1;
      if (!bgMask[n] && isBgPixel(n)) { bgMask[n] = 1; queue[tail++] = n; }
    }
    if (y > 0) {
      const n = idx - w;
      if (!bgMask[n] && isBgPixel(n)) { bgMask[n] = 1; queue[tail++] = n; }
    }
    if (y < h - 1) {
      const n = idx + w;
      if (!bgMask[n] && isBgPixel(n)) { bgMask[n] = 1; queue[tail++] = n; }
    }
  }

  const paperMask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) paperMask[i] = bgMask[i] ? 0 : 1;
  return extractQuadFromBinaryMask(paperMask, w, h);
}

/**
 * 策略 B：基于色度+亮度相对桌面距离的保守前景掩码（对木纹略花哨的桌面有很好鲁棒性）
 */
function detectByChromaBackgroundDistance(rgba, blurredGray, stats, w, h) {
  const bgThresh = clamp(Math.max(stats.bgP85Dist * 1.65 + 22, 48), 48, Math.min(125, stats.colorDiff * 0.68));
  const mask = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const dist = pixelBgDistance(rgba[p], rgba[p + 1], rgba[p + 2], stats);
    mask[i] = dist > bgThresh ? 1 : 0;
  }
  return extractQuadFromBinaryMask(mask, w, h);
}

function extractQuadFromBinaryMask(rawMask, w, h) {
  let mask = morphDilate(rawMask, w, h, 3);
  mask = morphErode(mask, w, h, 3);
  mask = morphErode(mask, w, h, 2);
  mask = morphDilate(mask, w, h, 2);

  const comp = keepLargestComponent(mask, w, h);
  if (!comp) return null;

  const areaRatio = comp.area / (w * h);
  if (areaRatio < 0.16 || areaRatio > 0.94) return null;

  const hull = convexHull(comp.boundary);
  if (hull.length < 4) return null;

  const quad = reduceConvexPolygonToQuad(hull);
  if (!isValidQuad(quad, w, h)) return null;
  return quad;
}

/**
 * 沿候选四边形 4 条边做梯度加权直线拟合，求 4 条拟合直线的精确交点
 * 解决局部遮挡/凸包折角导致切歪纸角的问题
 */
function refineQuadEdges(quad, grad, w, h) {
  const pts = orderQuadPoints(quad);
  const lines = [];

  for (let e = 0; e < 4; e++) {
    const p1 = pts[e];
    const p2 = pts[(e + 1) % 4];
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;

    const samples = [];
    const steps = 36;
    for (let s = 3; s <= steps - 3; s++) {
      const t = s / steps;
      const bx = p1.x + dx * t;
      const by = p1.y + dy * t;
      let bestG = 0;
      let bestX = bx;
      let bestY = by;
      for (let off = -4; off <= 4; off++) {
        const sx = Math.round(bx + nx * off);
        const sy = Math.round(by + ny * off);
        if (sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1) {
          const g = grad[sy * w + sx];
          if (g > bestG) {
            bestG = g;
            bestX = sx;
            bestY = sy;
          }
        }
      }
      if (bestG > 10) {
        samples.push({ x: bestX, y: bestY, w: bestG });
      }
    }

    const line = fitWeightedLine(samples);
    lines.push(line || lineFromTwoPoints(p1, p2));
  }

  // 4 条边依次求交点：交点 0 = 左边(3) ∩ 上边(0), 1 = 上边(0) ∩ 右边(1), ...
  const refined = [];
  for (let i = 0; i < 4; i++) {
    const lPrev = lines[(i + 3) % 4];
    const lCurr = lines[i];
    const inter = intersectLines(lPrev, lCurr);
    if (
      !inter ||
      inter.x < -w * 0.05 ||
      inter.x > w * 1.05 ||
      inter.y < -h * 0.05 ||
      inter.y > h * 1.05 ||
      Math.hypot(inter.x - pts[i].x, inter.y - pts[i].y) > Math.min(w, h) * 0.12
    ) {
      return pts;
    }
    refined.push({
      x: clamp(inter.x, 1, w - 2),
      y: clamp(inter.y, 1, h - 2),
    });
  }

  return isValidQuad(refined, w, h) ? refined : pts;
}

function fitWeightedLine(samples) {
  if (samples.length < 8) return null;
  let sumW = 0, mx = 0, my = 0;
  for (const s of samples) {
    sumW += s.w;
    mx += s.x * s.w;
    my += s.y * s.w;
  }
  if (sumW < 1e-6) return null;
  mx /= sumW;
  my /= sumW;

  let sxx = 0, syy = 0, sxy = 0;
  for (const s of samples) {
    const dx = s.x - mx;
    const dy = s.y - my;
    sxx += s.w * dx * dx;
    syy += s.w * dy * dy;
    sxy += s.w * dx * dy;
  }
  // 最小特征向量即直线法向量 (a, b)
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const a = -Math.sin(theta);
  const b = Math.cos(theta);
  const c = -(a * mx + b * my);
  return { a, b, c };
}

function lineFromTwoPoints(p1, p2) {
  const a = p2.y - p1.y;
  const b = p1.x - p2.x;
  const norm = Math.hypot(a, b) || 1;
  return { a: a / norm, b: b / norm, c: -(a * p1.x + b * p1.y) / norm };
}

function intersectLines(l1, l2) {
  const det = l1.a * l2.b - l2.a * l1.b;
  if (Math.abs(det) < 1e-6) return null;
  return {
    x: (l1.b * l2.c - l2.b * l1.c) / det,
    y: (l2.a * l1.c - l1.a * l2.c) / det,
  };
}

function reduceConvexPolygonToQuad(hull) {
  if (hull.length <= 4) return hull;
  let pts = hull.slice();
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

function isValidQuad(quad, w, h, maxAreaRatio = 0.95) {
  if (!quad || quad.length !== 4) return false;
  const pts = orderQuadPoints(quad);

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

  for (let i = 0; i < 4; i++) {
    const prev = pts[(i + 3) % 4];
    const curr = pts[i];
    const next = pts[(i + 1) % 4];
    const v1x = prev.x - curr.x, v1y = prev.y - curr.y;
    const v2x = next.x - curr.x, v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < Math.min(w, h) * 0.2 || len2 < Math.min(w, h) * 0.2) return false;
    const cosAngle = clamp((v1x * v2x + v1y * v2y) / (len1 * len2), -1, 1);
    const angleDeg = (Math.acos(cosAngle) * 180) / Math.PI;
    if (angleDeg < 50 || angleDeg > 132) return false;
  }

  const ratio = polygonArea(pts) / (w * h);
  if (ratio < 0.16 || ratio > maxAreaRatio) return false;

  return true;
}

/**
 * 严格评分：
 * 不仅要求 4 条边有高梯度，更强制要求每条边“内侧亮于外侧（纸在桌上）”且 4 条边都达标
 */
function scoreQuadStrict(quad, rgba, blurred, grad, w, h) {
  const pts = orderQuadPoints(quad);
  const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
  const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;

  let maxG = 1;
  for (let i = 0; i < grad.length; i++) if (grad[i] > maxG) maxG = grad[i];

  let edgeScoreSum = 0;
  let contrastEdges = 0;
  const samplesPerEdge = 36;

  for (let e = 0; e < 4; e++) {
    const p1 = pts[e];
    const p2 = pts[(e + 1) % 4];
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy) || 1;
    // 法向量并确保指向纸张外侧
    let nx = -dy / len;
    let ny = dx / len;
    const mx = (p1.x + p2.x) / 2;
    const my = (p1.y + p2.y) / 2;
    if ((mx - cx) * nx + (my - cy) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }

    let gradHits = 0;
    let polarityHits = 0;
    let validSamples = 0;

    for (let s = 3; s < samplesPerEdge - 3; s++) {
      const t = s / samplesPerEdge;
      const bx = p1.x + dx * t;
      const by = p1.y + dy * t;

      // 梯度检查
      let localMax = 0;
      for (let off = -2; off <= 2; off++) {
        const sx = Math.round(bx + nx * off);
        const sy = Math.round(by + ny * off);
        if (sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1) {
          const g = grad[sy * w + sx];
          if (g > localMax) localMax = g;
        }
      }
      if (localMax / maxG > 0.12) gradHits++;

      // 内外亮度/色差极性检查（纸内点 vs 纸外点）
      const inX = Math.round(bx - nx * 6);
      const inY = Math.round(by - ny * 6);
      const outX = Math.round(bx + nx * 6);
      const outY = Math.round(by + ny * 6);
      if (
        inX >= 0 && inX < w && inY >= 0 && inY < h &&
        outX >= 0 && outX < w && outY >= 0 && outY < h
      ) {
        validSamples++;
        const inIdx = (inY * w + inX) * 4;
        const outIdx = (outY * w + outX) * 4;
        const cDist = Math.hypot(
          rgba[inIdx] - rgba[outIdx],
          rgba[inIdx + 1] - rgba[outIdx + 1],
          rgba[inIdx + 2] - rgba[outIdx + 2]
        );
        const inBright = blurred[inY * w + inX];
        const outBright = blurred[outY * w + outX];
        if (cDist > 26 || inBright - outBright > 20) polarityHits++;
      }
    }

    const totalS = samplesPerEdge - 6;
    const gradCov = gradHits / totalS;
    const polCov = validSamples > 0 ? polarityHits / validSamples : 0;
    const eScore = gradCov * 0.45 + polCov * 0.55;
    edgeScoreSum += eScore;
    if (polCov > 0.48 && gradCov > 0.42) contrastEdges++;
  }

  // 如果少于 3 条清晰的外边界，直接大幅降分防止把阴影或文字当纸边
  if (contrastEdges < 3) return (edgeScoreSum / 4) * 0.4;

  // 规整度（越接近直角越好）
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
    anglePenalty += Math.abs(90 - (Math.acos(cosA) * 180) / Math.PI) / 90;
  }
  const rectScore = Math.max(0, 1 - anglePenalty * 0.35);

  return (edgeScoreSum / 4) * 0.78 + rectScore * 0.22;
}

/**
 * 将任意顺序的 4 个点排序为 [topLeft, topRight, bottomRight, bottomLeft]
 */
export function orderQuadPoints(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4;
  const cy = points.reduce((s, p) => s + p.y, 0) / 4;
  const sorted = points
    .map((p) => ({ x: p.x, y: p.y, ang: Math.atan2(p.y - cy, p.x - cx) }))
    .sort((a, b) => a.ang - b.ang);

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
 */
export function warpPerspective(srcCanvas, normQuad, maxOutDim = 1800) {
  const sw = srcCanvas.width;
  const sh = srcCanvas.height;
  const ordered = orderQuadPoints(normQuad);

  // 如果四角几乎就是整图（无需透视畸变），直接高效缩放返回
  const isFullFrame =
    ordered[0].x <= 0.01 &&
    ordered[0].y <= 0.01 &&
    ordered[1].x >= 0.99 &&
    ordered[1].y <= 0.01 &&
    ordered[2].x >= 0.99 &&
    ordered[2].y >= 0.99 &&
    ordered[3].x <= 0.01 &&
    ordered[3].y >= 0.99;

  if (isFullFrame) {
    const scale = Math.min(1, maxOutDim / Math.max(sw, sh, 1));
    const outW = Math.max(64, Math.round(sw * scale));
    const outH = Math.max(64, Math.round(sh * scale));
    const out = document.createElement('canvas');
    out.width = outW;
    out.height = outH;
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(srcCanvas, 0, 0, outW, outH);
    return out;
  }

  const srcPts = ordered.map((p) => ({ x: p.x * sw, y: p.y * sh }));
  const [tl, tr, br, bl] = srcPts;
  const topW = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botW = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftH = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightH = Math.hypot(br.x - tr.x, br.y - tr.y);

  const dstW = Math.max(topW, botW);
  const dstH = Math.max(leftH, rightH);

  const scale = Math.min(1, maxOutDim / Math.max(dstW, dstH, 1));
  const outW = Math.max(64, Math.round(dstW * scale));
  const outH = Math.max(64, Math.round(dstH * scale));

  const dstPts = [
    { x: 0, y: 0 },
    { x: outW - 1, y: 0 },
    { x: outW - 1, y: outH - 1 },
    { x: 0, y: outH - 1 },
  ];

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
 * 双消影点文档文字几何透视反演矫正引擎 (Text-Based Perspective Rectification)
 *
 * 解决“即使看不到纸张四边，手机俯拍/侧拍导致的上下行反向倾斜、左窄右宽/上窄下宽梯形歪斜”：
 * 1. 分别测量上半页与下半页文字行的精确倾斜角 (topAngle, botAngle) -> 锁定水平消影点
 * 2. 沿文字行提取左右对齐边缘包络，拟合左右竖直边界斜率 (kLeft, kRight) -> 锁定竖直消影点
 * 3. 若检测到明显梯形透视畸变或倾斜，直接求 4 边交点通过单应矩阵一次性拉成横平竖直的标准矩形！
 *
 * 返回：{ canvas, rectified, topAngle, botAngle, leftSlopeDeg, rightSlopeDeg, residualAngle }
 */
export function rectifyDocumentPerspectiveByText(srcCanvas, fillColor = '#ffffff') {
  const maxWork = 420;
  const scale = Math.min(1, maxWork / Math.max(srcCanvas.width, srcCanvas.height));
  const w = Math.max(64, Math.round(srcCanvas.width * scale));
  const h = Math.max(64, Math.round(srcCanvas.height * scale));

  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  const ctx = work.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(srcCanvas, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  // 1. 提取文档内部清晰文字墨迹点（排除极外缘 3% 杂点）
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    gray[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) | 0;
  }

  const xPad = Math.max(4, Math.round(w * 0.03));
  const yPad = Math.max(4, Math.round(h * 0.03));
  const inkX = [];
  const inkY = [];
  for (let y = yPad; y < h - yPad; y++) {
    const row = y * w;
    for (let x = xPad; x < w - xPad; x++) {
      const g = gray[row + x];
      if (g > 180) continue;
      const lx = Math.max(0, x - 9);
      const rx = Math.min(w - 1, x + 9);
      const localRef = Math.max(
        gray[row + lx],
        gray[row + rx],
        gray[Math.max(0, y - 6) * w + x],
        gray[Math.min(h - 1, y + 6) * w + x]
      );
      if (localRef - g > 30) {
        inkX.push(x);
        inkY.push(y);
      }
    }
  }

  if (inkX.length < 220) {
    return { canvas: srcCanvas, rectified: false, residualAngle: 0 };
  }

  // 计算文字主体纵向分布范围（3% ~ 97% 分位）
  const yMin = percentile(inkY, 0.03);
  const yMax = percentile(inkY, 0.97);
  const ySpan = yMax - yMin;
  if (ySpan < h * 0.35) {
    return { canvas: srcCanvas, rectified: false, residualAngle: 0 };
  }

  const cx = w * 0.5;
  const topCut = yMin + ySpan * 0.46;
  const botCut = yMin + ySpan * 0.54;

  const topPts = [];
  const botPts = [];
  for (let i = 0; i < inkX.length; i++) {
    const x = inkX[i], y = inkY[i];
    if (y <= topCut) topPts.push(x, y);
    if (y >= botCut) botPts.push(x, y);
  }

  // 2. 分别测量上半区、下半区与全页文字行倾角
  const topRes = measurePtsSkew(topPts, w, h, 16);
  const botRes = measurePtsSkew(botPts, w, h, 16);
  const fullPts = [];
  for (let i = 0; i < inkX.length; i++) fullPts.push(inkX[i], inkY[i]);
  const fullRes = measurePtsSkew(fullPts, w, h, 18);

  if (!topRes.valid || !botRes.valid) {
    // 只有整体有效时退化为纯旋转
    if (fullRes.valid && Math.abs(fullRes.angle) >= 0.6) {
      return {
        canvas: rotateCanvasDeskew(srcCanvas, fullRes.angle, fillColor),
        rectified: true,
        residualAngle: fullRes.angle,
      };
    }
    return { canvas: srcCanvas, rectified: false, residualAngle: 0 };
  }

  // 计算上下半区实际质心纵坐标 yTop, yBot
  let yTopSum = 0, yBotSum = 0;
  for (let i = 1; i < topPts.length; i += 2) yTopSum += topPts[i];
  for (let i = 1; i < botPts.length; i += 2) yBotSum += botPts[i];
  const yTop = yTopSum / (topPts.length / 2);
  const yBot = yBotSum / (botPts.length / 2);

  // 文字行在图像坐标系中的斜率 m = dy/dx = -tan(corrAngle)
  const mTop = -Math.tan((topRes.angle * Math.PI) / 180);
  const mBot = -Math.tan((botRes.angle * Math.PI) / 180);
  const angleSpread = Math.abs(topRes.angle - botRes.angle);

  // 3. 沿文字行方向拟合左右页边距竖直边界斜率 k = dx/dy
  const { kLeft, kRight, leftValid, rightValid, xLeftMid, xRightMid } = estimateTextMarginSlopes(
    inkX,
    inkY,
    yMin,
    yMax,
    yTop,
    yBot,
    mTop,
    mBot,
    w,
    h
  );

  const avgCorrAngle = (topRes.angle + botRes.angle) * 0.5;
  const avgM = (mTop + mBot) * 0.5;
  // 与平均文字行严格垂直的理想竖直斜率 dx/dy = -avgM
  const orthoK = -avgM;

  const finalKLeft = leftValid ? clamp(kLeft, -0.22, 0.22) : orthoK;
  const finalKRight = rightValid ? clamp(kRight, -0.22, 0.22) : (leftValid ? clamp(2 * orthoK - finalKLeft, -0.22, 0.22) : orthoK);

  const vertSpreadDeg = Math.abs((Math.atan(finalKLeft) - Math.atan(finalKRight)) * (180 / Math.PI));
  const leftShearDeg = Math.abs((Math.atan(finalKLeft) - Math.atan(orthoK)) * (180 / Math.PI));
  const rightShearDeg = Math.abs((Math.atan(finalKRight) - Math.atan(orthoK)) * (180 / Math.PI));

  // 判断是否存在值得做透视反演的梯形/剪切/倾斜畸变
  const needsPerspective =
    angleSpread >= 0.9 || vertSpreadDeg >= 1.2 || leftShearDeg >= 1.2 || rightShearDeg >= 1.2;

  if (!needsPerspective) {
    if (Math.abs(avgCorrAngle) >= 0.6) {
      return {
        canvas: rotateCanvasDeskew(srcCanvas, avgCorrAngle, fillColor),
        rectified: true,
        topAngle: topRes.angle,
        botAngle: botRes.angle,
        residualAngle: avgCorrAngle,
      };
    }
    return { canvas: srcCanvas, rectified: false, residualAngle: 0 };
  }

  // 4. 构造双消影点外扩透视源四边形（精确包住整张原图全部文字，绝不切字！）
  const yMid = (yTop + yBot) * 0.5;
  const dySpan = Math.max(20, yBot - yTop);
  const dmDy = (mBot - mTop) / dySpan;

  // 外推顶部线 (y = 0) 与底部线 (y = h - 1) 的斜率（适度限幅保证射影稳定）
  const mAtTop = clamp(mTop + dmDy * (0 - yTop), -0.35, 0.35);
  const mAtBot = clamp(mBot + dmDy * (h - 1 - yBot), -0.35, 0.35);

  // 为确保 4 条直线完整包住原图全部文字内容，取所有墨迹点在 4 条方向上的最外侧偏移再加安全页边距
  const padX = w * 0.04;
  const padY = h * 0.035;

  let minTopOffset = Infinity;
  let maxBotOffset = -Infinity;
  let minLeftOffset = Infinity;
  let maxRightOffset = -Infinity;

  for (let i = 0; i < inkX.length; i++) {
    const x = inkX[i], y = inkY[i];
    // 顶部线形式：y - mAtTop * (x - cx) = cTop
    const cT = y - mAtTop * (x - cx);
    if (cT < minTopOffset) minTopOffset = cT;
    const cB = y - mAtBot * (x - cx);
    if (cB > maxBotOffset) maxBotOffset = cB;
    // 左/右线形式：x - k * (y - yMid) = cX
    const cL = x - finalKLeft * (y - yMid);
    if (cL < minLeftOffset) minLeftOffset = cL;
    const cR = x - finalKRight * (y - yMid);
    if (cR > maxRightOffset) maxRightOffset = cR;
  }

  const cTop = minTopOffset - padY;
  const cBot = maxBotOffset + padY;
  const cLeft = minLeftOffset - padX;
  const cRight = maxRightOffset + padX;

  // 4 条直线标准式 ax + by + c = 0：
  // Top:   -mAtTop * x + y + (mAtTop * cx - cTop) = 0
  // Bot:   -mAtBot * x + y + (mAtBot * cx - cBot) = 0
  // Left:  x - finalKLeft * y + (finalKLeft * yMid - cLeft) = 0
  // Right: x - finalKRight * y + (finalKRight * yMid - cRight) = 0
  const lineTop = { a: -mAtTop, b: 1, c: mAtTop * cx - cTop };
  const lineBot = { a: -mAtBot, b: 1, c: mAtBot * cx - cBot };
  const lineLeft = { a: 1, b: -finalKLeft, c: finalKLeft * yMid - cLeft };
  const lineRight = { a: 1, b: -finalKRight, c: finalKRight * yMid - cRight };

  const tl = intersectLines(lineLeft, lineTop);
  const tr = intersectLines(lineTop, lineRight);
  const br = intersectLines(lineRight, lineBot);
  const bl = intersectLines(lineBot, lineLeft);

  if (!tl || !tr || !br || !bl) {
    return { canvas: srcCanvas, rectified: false, residualAngle: 0 };
  }

  // 安全检查：确保反投影四边形合理凸且未发生过度拉伸
  const quad = [tl, tr, br, bl];
  const area = polygonArea(quad);
  if (area < w * h * 0.25 || area > w * h * 2.2) {
    return { canvas: srcCanvas, rectified: false, residualAngle: 0 };
  }

  // 将工作坐标映射回原图归一化坐标（允许轻微越界，warpPerspective 越界处自动填纯白）
  const normQuad = quad.map((p) => ({ x: p.x / w, y: p.y / h }));
  const rectifiedRaw = warpPerspectiveAllowOutside(srcCanvas, normQuad, Math.max(srcCanvas.width, srcCanvas.height, 1800), fillColor);

  // 温和保留舒适对称白边距（约 4.5% 页边距，对标标准 A4 扫描件排版）
  const finalCanvas = fillColor === '#ffffff' ? trimExcessWhiteMargins(rectifiedRaw, 0.045) : rectifiedRaw;

  return {
    canvas: finalCanvas,
    rectified: true,
    normQuad,
    topAngle: topRes.angle,
    botAngle: botRes.angle,
    leftSlopeDeg: +((Math.atan(finalKLeft) * 180) / Math.PI).toFixed(2),
    rightSlopeDeg: +((Math.atan(finalKRight) * 180) / Math.PI).toFixed(2),
    residualAngle: 0,
  };
}

/**
 * 复用已计算好的文字几何透视反演四边形（切换滤镜/调色时毫秒级保持笔直状态）
 */
export function applyTextRectifyQuad(srcCanvas, normQuad, fillColor = '#ffffff') {
  if (!normQuad) return srcCanvas;
  const rectifiedRaw = warpPerspectiveAllowOutside(
    srcCanvas,
    normQuad,
    Math.max(srcCanvas.width, srcCanvas.height, 1800),
    fillColor
  );
  return fillColor === '#ffffff' ? trimExcessWhiteMargins(rectifiedRaw, 0.045) : rectifiedRaw;
}

/**
 * 辅助：测量给定点集 [x0, y0, x1, y1, ...] 的精确文字行顺时针扶正角
 */
function measurePtsSkew(pts, w, h, maxRangeDeg = 18) {
  const n = pts.length >> 1;
  if (n < 90) return { angle: 0, confidence: 0, valid: false };

  const stride = Math.max(1, Math.floor(n / 3000));
  const cx = w * 0.5;
  const cy = h * 0.5;
  const sx = [];
  const sy = [];
  for (let i = 0; i < n; i += stride) {
    sx.push(pts[i * 2] - cx);
    sy.push(pts[i * 2 + 1] - cy);
  }

  const diag = Math.ceil(Math.hypot(w, h)) + 4;
  const halfDiag = diag >> 1;
  const hist = new Int32Array(diag);

  const evalAngle = (deg) => {
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    hist.fill(0);
    for (let i = 0; i < sx.length; i++) {
      const yr = Math.round(sx[i] * sinA + sy[i] * cosA) + halfDiag;
      if (yr >= 0 && yr < diag) hist[yr]++;
    }
    let sqSum = 0, diffSum = 0, prev = hist[0];
    for (let i = 1; i < diag; i++) {
      const cur = hist[i];
      sqSum += cur * cur;
      const d = cur - prev;
      diffSum += d * d;
      prev = cur;
    }
    return sqSum * 0.45 + diffSum * 0.55;
  };

  const coarse = [];
  let bestDeg = 0, bestSc = -1;
  for (let deg = -maxRangeDeg; deg <= maxRangeDeg; deg += 1.0) {
    const sc = evalAngle(deg);
    coarse.push(sc);
    if (sc > bestSc) { bestSc = sc; bestDeg = deg; }
  }

  const lo = Math.max(-maxRangeDeg, bestDeg - 1.5);
  const hi = Math.min(maxRangeDeg, bestDeg + 1.5);
  for (let deg = lo; deg <= hi + 0.001; deg += 0.15) {
    const sc = evalAngle(deg);
    if (sc > bestSc) { bestSc = sc; bestDeg = deg; }
  }

  const med = median(coarse) || 1;
  const conf = bestSc / med;
  return {
    angle: Math.round(bestDeg * 10) / 10,
    confidence: conf,
    valid: conf >= 1.18,
  };
}

/**
 * 提取文字区域的左右对齐边界点并拟合左右边界斜率 k = dx/dy
 * 采用“外侧包络偏向 RANSAC”，天然忽略首行缩进与短条款行尾！
 */
function estimateTextMarginSlopes(inkX, inkY, yMin, yMax, yTop, yBot, mTop, mBot, w, h) {
  const numStrips = 28;
  const stripH = (yMax - yMin) / numStrips;
  if (stripH < 4) {
    return { kLeft: 0, kRight: 0, leftValid: false, rightValid: false, xLeftMid: 0, xRightMid: w };
  }

  const stripBuckets = Array.from({ length: numStrips }, () => []);
  const cx = w * 0.5;
  const dySpan = Math.max(20, yBot - yTop);

  for (let i = 0; i < inkX.length; i++) {
    const x = inkX[i], y = inkY[i];
    // 按当前行斜率把点投影到中心线纵坐标 yProj，保证同一斜行文字落进同一个水平带！
    const t = clamp((y - yTop) / dySpan, 0, 1);
    const m = mTop + (mBot - mTop) * t;
    const yProj = y - m * (x - cx);
    const idx = Math.floor((yProj - yMin) / stripH);
    if (idx >= 0 && idx < numStrips) {
      stripBuckets[idx].push({ x, y });
    }
  }

  const leftPts = [];
  const rightPts = [];
  for (let s = 0; s < numStrips; s++) {
    const pts = stripBuckets[s];
    if (pts.length < 18) continue;
    pts.sort((a, b) => a.x - b.x);
    // 取 2% 分位和 98% 分位，排除个别孤立黑点干扰
    const lp = pts[Math.floor(pts.length * 0.02)];
    const rp = pts[Math.min(pts.length - 1, Math.floor(pts.length * 0.98))];
    // 只接受有效宽度超过页面 35% 的文本行（过滤居中标题和孤立日期）
    if (rp.x - lp.x > w * 0.35) {
      leftPts.push(lp);
      rightPts.push(rp);
    }
  }

  const fitMargin = (pts, isLeft) => {
    if (pts.length < 6) return { valid: false, k: 0, b: 0 };
    const yMid = (yTop + yBot) * 0.5;
    let bestScore = -1;
    let bestInliers = [];
    const tol = Math.max(3.5, w * 0.014);

    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const dy = pts[j].y - pts[i].y;
        if (Math.abs(dy) < (yMax - yMin) * 0.25) continue;
        const k = (pts[j].x - pts[i].x) / dy;
        if (Math.abs(k) > 0.24) continue;
        const xAtMid = pts[i].x + k * (yMid - pts[i].y);

        let inliers = [];
        let outsideViolations = 0;
        for (let m = 0; m < pts.length; m++) {
          const predX = xAtMid + k * (pts[m].y - yMid);
          const diff = pts[m].x - predX;
          if (Math.abs(diff) <= tol) {
            inliers.push(pts[m]);
          } else if ((isLeft && diff < -tol) || (!isLeft && diff > tol)) {
            // 如果有很多行文字越过了这条边，说明它不是真正的外边界（而是首行缩进线！）
            outsideViolations++;
          }
        }
        const score = inliers.length - outsideViolations * 2.5;
        if (score > bestScore && inliers.length >= 5) {
          bestScore = score;
          bestInliers = inliers;
        }
      }
    }

    if (bestInliers.length < Math.max(5, pts.length * 0.32)) {
      return { valid: false, k: 0, b: 0 };
    }

    // 最小二乘精修 x = k * (y - yMid) + b
    let sy = 0, sx = 0, syy = 0, sxy = 0;
    const n = bestInliers.length;
    for (const p of bestInliers) {
      const dy = p.y - yMid;
      sy += dy; sx += p.x; syy += dy * dy; sxy += dy * p.x;
    }
    const denom = n * syy - sy * sy;
    if (Math.abs(denom) < 1e-4) return { valid: false, k: 0, b: 0 };
    const k = (n * sxy - sy * sx) / denom;
    const b = (sx - k * sy) / n;
    return { valid: true, k, b };
  };

  const L = fitMargin(leftPts, true);
  const R = fitMargin(rightPts, false);
  return {
    kLeft: L.k,
    kRight: R.k,
    leftValid: L.valid,
    rightValid: R.valid,
    xLeftMid: L.b,
    xRightMid: R.b,
  };
}

/**
 * 支持源四边形略微外扩出画布边界的透视反投影（越界处用纯白无缝填补，绝不裁切角落文字）
 */
function warpPerspectiveAllowOutside(srcCanvas, normQuad, maxOutDim = 1800, fillColor = '#ffffff') {
  const sw = srcCanvas.width;
  const sh = srcCanvas.height;
  const srcPts = normQuad.map((p) => ({ x: p.x * sw, y: p.y * sh }));
  const [tl, tr, br, bl] = srcPts;

  const dstW = Math.max(Math.hypot(tr.x - tl.x, tr.y - tl.y), Math.hypot(br.x - bl.x, br.y - bl.y));
  const dstH = Math.max(Math.hypot(bl.x - tl.x, bl.y - tl.y), Math.hypot(br.x - tr.x, br.y - tr.y));

  const scale = Math.min(1, maxOutDim / Math.max(dstW, dstH, 1));
  const outW = Math.max(64, Math.round(dstW * scale));
  const outH = Math.max(64, Math.round(dstH * scale));

  const dstPts = [
    { x: 0, y: 0 },
    { x: outW - 1, y: 0 },
    { x: outW - 1, y: outH - 1 },
    { x: 0, y: outH - 1 },
  ];

  const H = computeHomography(dstPts, srcPts);
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  const srcData = srcCtx.getImageData(0, 0, sw, sh).data;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  const outImg = outCtx.createImageData(outW, outH);
  const dstData = outImg.data;

  const fillR = fillColor === '#ffffff' ? 255 : 248;
  const fillG = fillColor === '#ffffff' ? 255 : 250;
  const fillB = fillColor === '#ffffff' ? 255 : 252;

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
        dstData[idx] = fillR;
        dstData[idx + 1] = fillG;
        dstData[idx + 2] = fillB;
        dstData[idx + 3] = 255;
      }
    }
  }

  outCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

/**
 * 自动文字行倾角检测 (Projection Profile Energy Maximization)
 * 返回需要施加给画布的顺时针校正角度（单位：度，正值=顺时针旋转，负值=逆时针旋转），精确到 0.15°。
 * 例如：文字左低右高歪了 8°，需要顺时针转 +8.0° 扶正，返回 { angle: 8.0, confidence }。
 */
export function detectTextSkewAngle(canvas, maxRangeDeg = 20) {
  const maxWork = 380;
  const scale = Math.min(1, maxWork / Math.max(canvas.width, canvas.height));
  const w = Math.max(48, Math.round(canvas.width * scale));
  const h = Math.max(48, Math.round(canvas.height * scale));

  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  const ctx = work.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  // 1. 灰度图
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    gray[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) | 0;
  }

  // 2. 局部水平抗阴影墨迹提取（仅采样中央 8%~92% 区域，屏蔽四角残留桌面边角）
  const xStart = Math.round(w * 0.08);
  const xEnd = Math.round(w * 0.92);
  const yStart = Math.round(h * 0.08);
  const yEnd = Math.round(h * 0.92);
  const inkPts = [];

  for (let y = yStart; y < yEnd; y++) {
    const row = y * w;
    for (let x = xStart; x < xEnd; x++) {
      const g = gray[row + x];
      if (g > 185) continue;
      // 局部左右邻域最大亮度，避免阴影块被误当成文字墨迹
      const lx = Math.max(0, x - 9);
      const rx = Math.min(w - 1, x + 9);
      const localRef = Math.max(gray[row + lx], gray[row + rx], gray[Math.max(0, y - 6) * w + x], gray[Math.min(h - 1, y + 6) * w + x]);
      const contrast = localRef - g;
      if (contrast > 32) {
        inkPts.push(x, y);
      }
    }
  }

  const numPts = inkPts.length >> 1;
  if (numPts < 120) {
    return { angle: 0, confidence: 0, inkCount: numPts };
  }

  // 均匀抽样至最多 4200 点，保证 < 8ms 毫秒级测角
  const stride = Math.max(1, Math.floor(numPts / 4200));
  const cx = w * 0.5;
  const cy = h * 0.5;
  const sx = [];
  const sy = [];
  for (let i = 0; i < numPts; i += stride) {
    sx.push(inkPts[i * 2] - cx);
    sy.push(inkPts[i * 2 + 1] - cy);
  }

  const diag = Math.ceil(Math.hypot(w, h)) + 4;
  const halfDiag = diag >> 1;
  const hist = new Int32Array(diag);

  // 计算给定顺时针校正角 deg 下的水平文字行投影能量
  // 点 (dx, dy) 顺时针旋转 theta 后：y' = dx * sin(theta) + dy * cos(theta)
  const evalAngle = (deg) => {
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    hist.fill(0);

    for (let i = 0; i < sx.length; i++) {
      const yRot = Math.round(sx[i] * sinA + sy[i] * cosA) + halfDiag;
      if (yRot >= 0 && yRot < diag) hist[yRot]++;
    }

    // 结合投影平方和（行密度集中度）与一阶差分能量（行与行间距锐利度）
    let sqSum = 0;
    let diffSum = 0;
    let prev = hist[0];
    for (let i = 1; i < diag; i++) {
      const cur = hist[i];
      sqSum += cur * cur;
      const d = cur - prev;
      diffSum += d * d;
      prev = cur;
    }
    return sqSum * 0.45 + diffSum * 0.55;
  };

  // 阶段一：粗搜 [-maxRangeDeg, +maxRangeDeg]，步长 1.0°
  const coarseScores = [];
  let bestCoarseAngle = 0;
  let bestCoarseScore = -1;
  for (let deg = -maxRangeDeg; deg <= maxRangeDeg; deg += 1.0) {
    const sc = evalAngle(deg);
    coarseScores.push(sc);
    if (sc > bestCoarseScore) {
      bestCoarseScore = sc;
      bestCoarseAngle = deg;
    }
  }

  // 阶段二：在粗搜最优点附近 ±1.5° 内精搜，步长 0.15°
  let bestAngle = bestCoarseAngle;
  let bestScore = bestCoarseScore;
  const lo = Math.max(-maxRangeDeg, bestCoarseAngle - 1.5);
  const hi = Math.min(maxRangeDeg, bestCoarseAngle + 1.5);
  for (let deg = lo; deg <= hi + 0.001; deg += 0.15) {
    const sc = evalAngle(deg);
    if (sc > bestScore) {
      bestScore = sc;
      bestAngle = deg;
    }
  }

  const medScore = median(coarseScores) || 1;
  const zeroScore = evalAngle(0) || 1;
  const peakRatio = bestScore / medScore;
  const gainOverZero = bestScore / zeroScore;

  // 置信度检验：峰值显著且比 0° 有明显改善、倾角 ≥ 0.6° 才生效
  if (peakRatio < 1.15 || gainOverZero < 1.06 || Math.abs(bestAngle) < 0.6) {
    return { angle: 0, confidence: peakRatio, inkCount: numPts };
  }

  return {
    angle: Math.round(bestAngle * 10) / 10,
    confidence: peakRatio,
    inkCount: numPts,
  };
}

/**
 * 任意小角度扶正旋转（保持文档清晰完整不裁字，空角填充纯净白底）
 * @param {HTMLCanvasElement} srcCanvas 已应用滤镜后的文档图
 * @param {number} angleDeg 顺时针旋转角度（度）
 * @param {string} fillColor 空白边角填充色（默认纯白 #ffffff）
 */
export function rotateCanvasDeskew(srcCanvas, angleDeg, fillColor = '#ffffff') {
  if (!angleDeg || Math.abs(angleDeg) < 0.1) return srcCanvas;

  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const rad = (angleDeg * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));

  // 计算完整外接旋转尺寸（确保角落文字绝不被切掉）
  const outW = Math.round(w * absCos + h * absSin);
  const outH = Math.round(h * absCos + w * absSin);

  const out = document.createElement('canvas');
  out.width = outW;
  out.height = outH;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = fillColor;
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(outW / 2, outH / 2);
  ctx.rotate(rad);
  ctx.drawImage(srcCanvas, -w / 2, -h / 2);

  // 如果是白底扫描件（非原图模式），温和裁剪四周过宽的纯白空边，保留舒适 3.5% 页边距
  if (fillColor === '#ffffff') {
    return trimExcessWhiteMargins(out, 0.035);
  }
  return out;
}

/**
 * 温和裁剪旋转外接框产生的多余纯白外边，保留舒适页边距（绝不贴死文字）
 */
function trimExcessWhiteMargins(canvas, keepPadRatio = 0.035) {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, w, h).data;

  // 步长 3px 快速扫描非纯白内容的真实包围盒（忽略极边缘残留噪点）
  let minX = w, maxX = 0, minY = h, maxY = 0;
  let found = 0;
  const rowCounts = new Uint16Array(h);
  const colCounts = new Uint16Array(w);

  for (let y = 0; y < h; y += 3) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x += 3) {
      const i = rowOff + x * 4;
      // 非纯白像素（文字/表格/印章）
      if (data[i] < 230 || data[i + 1] < 230 || data[i + 2] < 230) {
        rowCounts[y]++;
        colCounts[x]++;
        found++;
      }
    }
  }

  if (found < 40) return canvas;

  for (let y = 0; y < h; y += 3) {
    if (rowCounts[y] >= 2) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  for (let x = 0; x < w; x += 3) {
    if (colCounts[x] >= 2) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }

  if (maxX <= minX + 40 || maxY <= minY + 40) return canvas;

  const pad = Math.round(Math.min(w, h) * keepPadRatio);
  const cx0 = Math.max(0, minX - pad);
  const cy0 = Math.max(0, minY - pad);
  const cx1 = Math.min(w, maxX + pad);
  const cy1 = Math.min(h, maxY + pad);

  const cw = cx1 - cx0;
  const ch = cy1 - cy0;
  // 若裁剪幅度小于 3%，直接返回原图减少拷贝
  if (cw > w * 0.97 && ch > h * 0.97) return canvas;

  const trimmed = document.createElement('canvas');
  trimmed.width = cw;
  trimmed.height = ch;
  const tctx = trimmed.getContext('2d', { willReadFrequently: true });
  tctx.fillStyle = '#ffffff';
  tctx.fillRect(0, 0, cw, ch);
  tctx.drawImage(canvas, cx0, cy0, cw, ch, 0, 0, cw, ch);
  return trimmed;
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

      let nr = Math.min(255, (r0 / br) * 255);
      let ng = Math.min(255, (g0 / bgv) * 255);
      let nb = Math.min(255, (b0 / bb) * 255);

      if (filter === 'magic') {
        // 专业文档扫描增强 (v6 浓黑清晰字体 + 细笔画“一”无损压黑 + 纯白零残斑 + 红章保留)：
        const whiteCut = clamp(232 - brightShift * 0.75, 194, 248);
        const blackCut = clamp(52 + contrast * 0.5, 14, 102);
        const span = Math.max(40, whiteCut - blackCut);

        nr = clamp(((nr - blackCut) / span) * 255, 0, 255);
        ng = clamp(((ng - blackCut) / span) * 255, 0, 255);
        nb = clamp(((nb - blackCut) / span) * 255, 0, 255);

        const maxC = Math.max(nr, ng, nb);
        const minC = Math.min(nr, ng, nb);
        const chroma = maxC - minC;
        const lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;

        if ((lum > 224 && chroma < 58) || (lum > 206 && chroma < 70 && minC > 170)) {
          dst[p] = 255;
          dst[p + 1] = 255;
          dst[p + 2] = 255;
          dst[p + 3] = 255;
        } else if (chroma < 42) {
          // 黑色印刷字与手写签名：分段强墨迹压黑，让细横笔“一”与正文宋体乌黑清晰、同时杜绝灰斑反弹！
          let v = deepInkCurve(lum, contrastFactor);
          if (v > 232) v = 255;
          dst[p] = v;
          dst[p + 1] = v;
          dst[p + 2] = v;
          dst[p + 3] = 255;
        } else {
          // 真正的高饱和彩色内容（红章、蓝笔批注）：鲜明保留
          const colorBlend = clamp((chroma - 42) / 30, 0, 1);
          const cr = softInkCurve(nr, contrastFactor * 1.05);
          const cg = softInkCurve(ng, contrastFactor * 1.05);
          const cb = softInkCurve(nb, contrastFactor * 1.05);
          const clum = 0.299 * cr + 0.587 * cg + 0.114 * cb;
          const sat = 1 + 0.24 * colorBlend;
          dst[p] = clamp(clum + (cr - clum) * sat, 0, 255);
          dst[p + 1] = clamp(clum + (cg - clum) * sat, 0, 255);
          dst[p + 2] = clamp(clum + (cb - clum) * sat, 0, 255);
          dst[p + 3] = 255;
        }
      } else if (filter === 'bw') {
        const lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
        const mid = clamp(182 - brightShift * 1.1, 115, 224);
        const halfBand = clamp(34 / contrastFactor, 10, 58);
        let v;
        if (lum >= mid + halfBand) v = 255;
        else if (lum <= mid - halfBand) v = 0;
        else {
          const t = (lum - (mid - halfBand)) / (2 * halfBand);
          v = t * t * (3 - 2 * t) * 255;
        }
        dst[p] = v;
        dst[p + 1] = v;
        dst[p + 2] = v;
        dst[p + 3] = 255;
      } else if (filter === 'gray') {
        let lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
        const whiteCut = clamp(218 - brightShift * 0.7, 180, 246);
        const blackCut = clamp(28 + contrast * 0.4, 4, 72);
        lum = clamp(((lum - blackCut) / Math.max(40, whiteCut - blackCut)) * 255, 0, 255);
        lum = softToneCurve(lum, contrastFactor * 1.1);
        if (lum > 240) lum = 255;
        dst[p] = lum;
        dst[p + 1] = lum;
        dst[p + 2] = lum;
        dst[p + 3] = 255;
      } else if (filter === 'vivid') {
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

  // 对纯白扫描类滤镜执行：1) 外缘残留黑角清除；2) 孤立浅灰阴影/折痕残斑手术刀级净化
  if (filter === 'magic' || filter === 'bw' || filter === 'gray') {
    cleanEdgeDarkArtifacts(dst, w, h);
  }
  if (filter === 'magic' || filter === 'gray') {
    removeResidualShadowBlobs(dst, w, h);
    enhanceTextInkDarkness(dst, w, h, filter === 'magic', contrastFactor);
    applyDarkEmphasisSharpen(dst, w, h, 0.42);
  }

  ctx.putImageData(outImg, 0, 0);
  return out;
}

/**
 * 净白后独立文字墨迹浓黑增强（彻底解耦去斑与压黑）：
 * 因为上一步已将所有浅灰阴影残斑净化为纯白 255，此处只针对真正残留的文字/细笔画“一”/手写笔迹加深压黑，
 * 既让所有黑色字体乌黑锐利不泛白，又 100% 保证纯白纸底零反弹！
 */
function enhanceTextInkDarkness(rgba, w, h, preserveColor = true, contrastFactor = 1) {
  const n = w * h;
  const inkGamma = clamp(2.15 * Math.pow(contrastFactor, 0.35), 1.4, 2.8);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    if (r >= 248 && g >= 248 && b >= 248) continue;
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const chroma = maxC - minC;
    // 鲜艳公章/蓝笔批注保持色彩通透不压黑
    if (preserveColor && chroma >= 38) continue;

    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum >= 244) continue;
    // 非线性墨迹压黑：197->138, 160->86, 120->46, 80->18，细横笔与小宋体瞬间清晰饱满
    const t = clamp(lum / 244, 0, 1);
    const dark = Math.round(Math.pow(t, inkGamma) * 228);
    rgba[p] = dark;
    rgba[p + 1] = dark;
    rgba[p + 2] = dark;
  }
}

/**
 * 手术刀级残余浅灰阴影斑块清除器（v6 高频细笔画零误伤版）：
 * - 区分“细小文字笔画（如孤立横笔‘一’）”与“平坦浅灰阴影残斑”的本质特征：
 *   1) 深墨核心 (lum < 178) 或 鲜艳彩色 (chroma >= 38) -> 绝对受保护
 *   2) 局部存在锐利细笔画跃变 (3x3 邻域内与周围亮差 >= 28，即极细但锐利的字笔) -> 绝对受保护
 * - 仅清除落在核心保护区 (膨胀 4px) 之外、且本身平坦极浅 (lum >= 192, chroma < 42) 的孤立浅灰阴影斑块！
 */
function removeResidualShadowBlobs(rgba, w, h) {
  const n = w * h;
  const lumArr = new Uint8Array(n);
  const coreMask = new Uint8Array(n);

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) | 0;
    lumArr[i] = lum;
    if (r === 255 && g === 255 && b === 255) continue;
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (lum < 162 || maxC - minC >= 38) {
      coreMask[i] = 1;
    }
  }

  // 高频细笔画保护：哪怕偏浅 (162..224) 但紧邻纯白形成锐利笔画阶跃（如细“一”字），同样保护！
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      if (coreMask[i]) continue;
      const cur = lumArr[i];
      if (cur >= 224) continue;
      const maxNbr = Math.max(
        lumArr[i - w],
        lumArr[i + w],
        lumArr[i - 1],
        lumArr[i + 1]
      );
      if (maxNbr - cur >= 34) {
        coreMask[i] = 1;
      }
    }
  }

  const protectedMask = morphDilate(coreMask, w, h, 4);

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (protectedMask[i]) continue;
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    if (r === 255 && g === 255 && b === 255) continue;
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (lumArr[i] >= 170 && maxC - minC < 42) {
      rgba[p] = 255;
      rgba[p + 1] = 255;
      rgba[p + 2] = 255;
    }
  }
}

/**
 * 清除紧贴画布最外缘残留的微小桌面暗条/边角阴影（仅从 4 条外边缘向内泛洪非纯白连通暗区，且限制深度 ≤ 6% 防误伤文字）
 */
function cleanEdgeDarkArtifacts(rgba, w, h) {
  const maxDepthX = Math.max(8, Math.round(w * 0.06));
  const maxDepthY = Math.max(8, Math.round(h * 0.05));
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(Math.min(w * h, (w * maxDepthY + h * maxDepthX) * 4));

  const isDarkEdgePixel = (idx) => {
    const p = idx * 4;
    return rgba[p] < 235 || rgba[p + 1] < 235 || rgba[p + 2] < 235;
  };
  const inBorderBand = (x, y) =>
    x < maxDepthX || x >= w - maxDepthX || y < maxDepthY || y >= h - maxDepthY;

  let head = 0, tail = 0;
  const seed = (x, y) => {
    const idx = y * w + x;
    if (!visited[idx] && isDarkEdgePixel(idx)) {
      visited[idx] = 1;
      if (tail < queue.length) queue[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) { seed(x, 0); seed(x, h - 1); }
  for (let y = 0; y < h; y++) { seed(0, y); seed(w - 1, y); }

  while (head < tail) {
    const idx = queue[head++];
    const p = idx * 4;
    rgba[p] = 255;
    rgba[p + 1] = 255;
    rgba[p + 2] = 255;

    const x = idx % w;
    const y = (idx / w) | 0;
    const neighbors = [
      [x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1],
    ];
    for (const [nx, ny] of neighbors) {
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
      if (!inBorderBand(nx, ny)) continue;
      const nIdx = ny * w + nx;
      if (!visited[nIdx] && isDarkEdgePixel(nIdx)) {
        visited[nIdx] = 1;
        if (tail < queue.length) queue[tail++] = nIdx;
      }
    }
  }
}

/**
 * 灰度形态学闭运算 (Closing = Dilate -> Erode) 纸张光照背景估计（v7 根除阴影轮廓马蹄黑印！）：
 * - 步骤 1: separableMaxFilter(r) 抹除所有黑字与手写笔画
 * - 步骤 2: separableMinFilter(r) 将被膨胀推进阴影区的亮边 100% 精确退回真实阴影边界（0px 偏移！）
 * - 步骤 3: 仅施加 1 遍极轻平滑 (blurR=1~2)，严密贴合硬边手机/手指投影轮廓，绝不产生边界黑晕！
 */
function estimatePaperBackground(canvas) {
  const maxS = 360;
  const scale = Math.min(1, maxS / Math.max(canvas.width, canvas.height));
  const w = Math.max(32, Math.round(canvas.width * scale));
  const h = Math.max(32, Math.round(canvas.height * scale));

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

  // 闭运算半径刚好跨过标题黑体笔画（~1.9% 短边），随后等半径腐蚀精确还原阴影边界！
  const closeR = clamp(Math.round(Math.min(w, h) * 0.019), 3, 6);
  r = separableMinFilter(separableMaxFilter(r, w, h, closeR), w, h, closeR);
  g = separableMinFilter(separableMaxFilter(g, w, h, closeR), w, h, closeR);
  b = separableMinFilter(separableMaxFilter(b, w, h, closeR), w, h, closeR);

  // 仅 1 遍轻度平滑（避免大半径模糊重新把亮纸混进硬阴影边缘）
  const blurR = 2;
  r = boxBlur1Pass(r, w, h, blurR);
  g = boxBlur1Pass(g, w, h, blurR);
  b = boxBlur1Pass(b, w, h, blurR);

  return { w, h, r, g, b };
}

function separableMinFilter(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 255;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let k = x0; k <= x1; k++) {
        const v = src[row + k];
        if (v < m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let m = 255;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v < m) m = v;
      }
      out[y * w + x] = m;
    }
  }
  return out;
}

function boxBlur1Pass(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    let count = 0;
    for (let x = 0; x <= Math.min(w - 1, radius); x++) {
      sum += src[row + x];
      count++;
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / count;
      const addIdx = x + radius + 1;
      const subIdx = x - radius;
      if (addIdx < w) { sum += src[row + addIdx]; count++; }
      if (subIdx >= 0) { sum -= src[row + subIdx]; count--; }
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
      if (addIdx < h) { sum += tmp[addIdx * w + x]; count++; }
      if (subIdx >= 0) { sum -= tmp[subIdx * w + x]; count--; }
    }
  }
  return out;
}

function separableMaxFilter(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);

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

function applyLightSharpen(rgba, w, h, amount = 0.25) {
  const copy = new Uint8ClampedArray(rgba);
  const stride = w * 4;
  for (let y = 1; y < h - 1; y++) {
    const row = y * stride;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x * 4;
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

/**
 * 暗部优先锐化（专门增强文字黑度与清晰度，不对亮侧过曝产生白晕或断笔）
 */
function applyDarkEmphasisSharpen(rgba, w, h, amount = 0.36) {
  const copy = new Uint8ClampedArray(rgba);
  const stride = w * 4;
  for (let y = 1; y < h - 1; y++) {
    const row = y * stride;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x * 4;
      if (copy[i] > 246 && copy[i + 1] > 246 && copy[i + 2] > 246) continue;
      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const avg =
          (copy[i - 4 + c] + copy[i + 4 + c] + copy[i - stride + c] + copy[i + stride + c]) * 0.25;
        const diff = center - avg;
        if (diff < -2) {
          // 笔画暗心进一步压黑锐化，让小宋体与细横笔更加清晰挺拔
          rgba[i + c] = clamp(center + diff * amount, 0, 255);
        } else if (diff > 5) {
          // 亮侧仅极轻微提亮保持边缘利落不吃笔画
          rgba[i + c] = clamp(center + diff * (amount * 0.25), 0, 255);
        }
      }
    }
  }
}

/**
 * 强墨迹加深曲线（v6 分段压黑）：
 * - 对文字和细笔画 (< 218) 强力压实成乌黑浓墨，彻底告别正文和“一”字泛白
 * - 对高光浅灰 (>= 218) 迅速收敛为纯雪白，杜绝灰斑反弹
 */
function deepInkCurve(v, contrastFactor) {
  const whiteKnee = clamp(218 / Math.pow(contrastFactor, 0.15), 192, 236);
  if (v >= whiteKnee) return 255;
  const t = clamp(v / whiteKnee, 0, 1);
  const gamma = clamp(2.35 * Math.pow(contrastFactor, 0.55), 1.45, 3.2);
  return Math.pow(t, gamma) * 245;
}

function softInkCurve(v, contrastFactor) {
  // 专为文档墨迹设计的非线性加深曲线：暗部和细笔画压实变黑，高光快速趋白
  let t = clamp(v / 255, 0, 1);
  // 轻微加深中暗部（防止细小宋体横笔发虚）
  t = Math.pow(t, 1.24);
  t = clamp((t - 0.56) * (1.18 * contrastFactor) + 0.58, 0, 1);
  const s = t * t * (3 - 2 * t);
  return (t * 0.55 + s * 0.45) * 255;
}

function softToneCurve(v, contrastFactor) {
  let t = v / 255;
  t = (t - 0.5) * (1.12 * contrastFactor) + 0.52;
  t = clamp(t, 0, 1);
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

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const idx = clamp(Math.floor(s.length * p), 0, s.length - 1);
  return s[idx];
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

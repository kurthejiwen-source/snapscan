/**
 * 移动端高精度四角透视裁剪微调器
 * 特性：
 * - 48px 超大触摸热区，手机端单手拖拽轻松精准
 * - 支持拖 4 个角点 + 4 条边中点整体微调
 * - 拖拽角点时自动在避让角落显示 2.4x 高清十字准星放大镜 (Loupe)
 * - 自动防止四边形自相交（强制保持合法凸四边形）
 */

export class CropOverlayController {
  constructor(canvasEl, loupeCanvasEl, loupeWrapEl) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.loupeCanvas = loupeCanvasEl;
    this.loupeCtx = loupeCanvasEl.getContext('2d');
    this.loupeWrap = loupeWrapEl;

    this.srcCanvas = null;
    this.points = [
      { x: 0.08, y: 0.08 },
      { x: 0.92, y: 0.08 },
      { x: 0.92, y: 0.92 },
      { x: 0.08, y: 0.92 },
    ];

    // 显示区域在 canvas 内的实际绘制矩形
    this.imgRect = { x: 0, y: 0, w: 0, h: 0 };
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.dragTarget = null; // { type: 'corner', index } | { type: 'edge', index, startPointer, startPoints }

    this._bindEvents();
  }

  setSource(srcCanvas, normPoints) {
    this.srcCanvas = srcCanvas;
    this.points = normPoints.map((p) => ({ x: p.x, y: p.y }));
    this.resize();
  }

  setPoints(normPoints) {
    this.points = normPoints.map((p) => ({ x: p.x, y: p.y }));
    this.render();
  }

  getPoints() {
    return this.points.map((p) => ({ x: p.x, y: p.y }));
  }

  resize() {
    if (!this.canvas.parentElement || !this.srcCanvas) return;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const cw = Math.max(100, Math.floor(rect.width));
    const ch = Math.max(100, Math.floor(rect.height));

    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.round(cw * this.dpr);
    this.canvas.height = Math.round(ch * this.dpr);
    this.canvas.style.width = `${cw}px`;
    this.canvas.style.height = `${ch}px`;

    const pad = 22;
    const availW = Math.max(40, cw - pad * 2);
    const availH = Math.max(40, ch - pad * 2);
    const scale = Math.min(availW / this.srcCanvas.width, availH / this.srcCanvas.height);
    const drawW = this.srcCanvas.width * scale;
    const drawH = this.srcCanvas.height * scale;

    this.imgRect = {
      x: (cw - drawW) / 2,
      y: (ch - drawH) / 2,
      w: drawW,
      h: drawH,
    };

    this.render();
  }

  _normToView(pt) {
    return {
      x: this.imgRect.x + pt.x * this.imgRect.w,
      y: this.imgRect.y + pt.y * this.imgRect.h,
    };
  }

  _viewToNorm(vx, vy) {
    return {
      x: clamp((vx - this.imgRect.x) / Math.max(1, this.imgRect.w), 0.002, 0.998),
      y: clamp((vy - this.imgRect.y) / Math.max(1, this.imgRect.h), 0.002, 0.998),
    };
  }

  render() {
    if (!this.srcCanvas) return;
    const ctx = this.ctx;
    const cw = this.canvas.width / this.dpr;
    const ch = this.canvas.height / this.dpr;

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, cw, ch);

    const { x, y, w, h } = this.imgRect;
    // 1. 绘制原图
    ctx.drawImage(this.srcCanvas, x, y, w, h);

    // 2. 绘制选区外半透明遮罩（even-odd 规则镂空文档四边形）
    const vp = this.points.map((p) => this._normToView(p));
    ctx.save();
    ctx.fillStyle = 'rgba(10, 14, 24, 0.56)';
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.moveTo(vp[0].x, vp[0].y);
    ctx.lineTo(vp[1].x, vp[1].y);
    ctx.lineTo(vp[2].x, vp[2].y);
    ctx.lineTo(vp[3].x, vp[3].y);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.restore();

    // 3. 绘制九宫格参考辅助线（轻细透明，帮助肉眼看齐横竖字行）
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1;
    for (let t of [1 / 3, 2 / 3]) {
      const top = lerpPt(vp[0], vp[1], t);
      const bot = lerpPt(vp[3], vp[2], t);
      ctx.beginPath();
      ctx.moveTo(top.x, top.y);
      ctx.lineTo(bot.x, bot.y);
      ctx.stroke();

      const left = lerpPt(vp[0], vp[3], t);
      const right = lerpPt(vp[1], vp[2], t);
      ctx.beginPath();
      ctx.moveTo(left.x, left.y);
      ctx.lineTo(right.x, right.y);
      ctx.stroke();
    }
    ctx.restore();

    // 4. 绘制高亮边框线
    ctx.save();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(vp[0].x, vp[0].y);
    ctx.lineTo(vp[1].x, vp[1].y);
    ctx.lineTo(vp[2].x, vp[2].y);
    ctx.lineTo(vp[3].x, vp[3].y);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();

    // 5. 绘制 4 条边中点胶囊手柄
    for (let i = 0; i < 4; i++) {
      const a = vp[i];
      const b = vp[(i + 1) % 4];
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const active = this.dragTarget?.type === 'edge' && this.dragTarget.index === i;

      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(ang);
      ctx.fillStyle = active ? '#38bdf8' : '#ffffff';
      ctx.strokeStyle = '#0284c7';
      ctx.lineWidth = 1.8;
      roundRect(ctx, -11, -4, 22, 8, 4);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 6. 绘制 4 个角点手柄
    vp.forEach((p, idx) => {
      const active = this.dragTarget?.type === 'corner' && this.dragTarget.index === idx;
      ctx.save();
      ctx.beginPath();
      ctx.arc(p.x, p.y, active ? 15 : 12, 0, Math.PI * 2);
      ctx.fillStyle = active ? 'rgba(56, 189, 248, 0.35)' : 'rgba(56, 189, 248, 0.2)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(p.x, p.y, active ? 9 : 7.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = '#0ea5e9';
      ctx.stroke();
      ctx.restore();
    });

    ctx.restore();
  }

  _renderLoupe(normPt) {
    if (!this.srcCanvas || !this.loupeWrap) return;
    this.loupeWrap.classList.add('visible');
    // 自动躲避手指位置：拖左侧点时放大镜靠右显示，拖右侧点时靠左显示
    if (normPt.x < 0.5) {
      this.loupeWrap.classList.add('right');
      this.loupeWrap.classList.remove('left');
    } else {
      this.loupeWrap.classList.add('left');
      this.loupeWrap.classList.remove('right');
    }

    const size = 112;
    const dpr = this.dpr;
    if (this.loupeCanvas.width !== Math.round(size * dpr)) {
      this.loupeCanvas.width = Math.round(size * dpr);
      this.loupeCanvas.height = Math.round(size * dpr);
    }

    const lctx = this.loupeCtx;
    lctx.save();
    lctx.scale(dpr, dpr);
    lctx.clearRect(0, 0, size, size);
    lctx.fillStyle = '#0f172a';
    lctx.fillRect(0, 0, size, size);

    // 放大倍率 2.4x（取原图上围绕角点的小窗口）
    const sw = this.srcCanvas.width;
    const sh = this.srcCanvas.height;
    const srcSpan = Math.min(sw, sh) * 0.14;
    const sx = normPt.x * sw - srcSpan / 2;
    const sy = normPt.y * sh - srcSpan / 2;
    lctx.drawImage(this.srcCanvas, sx, sy, srcSpan, srcSpan, 0, 0, size, size);

    // 绘制十字准星
    const mid = size / 2;
    lctx.strokeStyle = 'rgba(14, 165, 233, 0.9)';
    lctx.lineWidth = 1.5;
    lctx.beginPath();
    lctx.moveTo(mid, 10);
    lctx.lineTo(mid, size - 10);
    lctx.moveTo(10, mid);
    lctx.lineTo(size - 10, mid);
    lctx.stroke();

    lctx.beginPath();
    lctx.arc(mid, mid, 5, 0, Math.PI * 2);
    lctx.strokeStyle = '#ffffff';
    lctx.lineWidth = 2;
    lctx.stroke();

    lctx.restore();
  }

  _hideLoupe() {
    if (this.loupeWrap) this.loupeWrap.classList.remove('visible');
  }

  _bindEvents() {
    const getPos = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      return {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };
    };

    const onDown = (e) => {
      if (!this.srcCanvas) return;
      e.preventDefault();
      this.canvas.setPointerCapture(e.pointerId);
      const pos = getPos(e);
      const vp = this.points.map((p) => this._normToView(p));

      // 优先命中角点（半径 32px 超大容错）
      let bestCorner = -1;
      let bestDist = 34;
      for (let i = 0; i < 4; i++) {
        const d = Math.hypot(pos.x - vp[i].x, pos.y - vp[i].y);
        if (d < bestDist) {
          bestDist = d;
          bestCorner = i;
        }
      }
      if (bestCorner !== -1) {
        this.dragTarget = { type: 'corner', index: bestCorner };
        this.render();
        this._renderLoupe(this.points[bestCorner]);
        return;
      }

      // 其次命中边中点（半径 28px）
      let bestEdge = -1;
      let bestEdgeDist = 28;
      for (let i = 0; i < 4; i++) {
        const a = vp[i];
        const b = vp[(i + 1) % 4];
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const d = Math.hypot(pos.x - mx, pos.y - my);
        if (d < bestEdgeDist) {
          bestEdgeDist = d;
          bestEdge = i;
        }
      }
      if (bestEdge !== -1) {
        this.dragTarget = {
          type: 'edge',
          index: bestEdge,
          startNorm: this._viewToNorm(pos.x, pos.y),
          startPoints: this.points.map((p) => ({ ...p })),
        };
        this.render();
      }
    };

    const onMove = (e) => {
      if (!this.dragTarget) return;
      e.preventDefault();
      const pos = getPos(e);
      const norm = this._viewToNorm(pos.x, pos.y);

      if (this.dragTarget.type === 'corner') {
        const candidate = this.points.map((p) => ({ ...p }));
        candidate[this.dragTarget.index] = norm;
        if (isStrictlyConvexQuad(candidate)) {
          this.points = candidate;
          this.render();
          this._renderLoupe(norm);
        }
      } else if (this.dragTarget.type === 'edge') {
        const i1 = this.dragTarget.index;
        const i2 = (i1 + 1) % 4;
        const dx = norm.x - this.dragTarget.startNorm.x;
        const dy = norm.y - this.dragTarget.startNorm.y;
        const candidate = this.dragTarget.startPoints.map((p) => ({ ...p }));
        candidate[i1] = {
          x: clamp(candidate[i1].x + dx, 0.002, 0.998),
          y: clamp(candidate[i1].y + dy, 0.002, 0.998),
        };
        candidate[i2] = {
          x: clamp(candidate[i2].x + dx, 0.002, 0.998),
          y: clamp(candidate[i2].y + dy, 0.002, 0.998),
        };
        if (isStrictlyConvexQuad(candidate)) {
          this.points = candidate;
          this.render();
        }
      }
    };

    const onUp = (e) => {
      if (!this.dragTarget) return;
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch {}
      this.dragTarget = null;
      this._hideLoupe();
      this.render();
    };

    this.canvas.addEventListener('pointerdown', onDown);
    this.canvas.addEventListener('pointermove', onMove);
    this.canvas.addEventListener('pointerup', onUp);
    this.canvas.addEventListener('pointercancel', onUp);
  }
}

function isStrictlyConvexQuad(pts) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 0.004) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return true;
}

function lerpPt(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

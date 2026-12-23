/**
 * 生成一张极具真实感的“倾斜 + 阴影 + 暖黄灯光 + 红章表格”手机拍摄文档示例照片
 * 用于用户点击「体验示例」时，即时验证自动寻边、透视拉直、强力去阴影与红章保留效果！
 */

export function generateSamplePhotoBlob() {
  return new Promise((resolve) => {
    // 1. 先绘制一张高清正向纸质文档（含标题、正文、表格、手写签名、鲜红公章）
    const docW = 900;
    const docH = 1240;
    const doc = document.createElement('canvas');
    doc.width = docW;
    doc.height = docH;
    const dctx = doc.getContext('2d');

    // 微微偏暖的真实打印纸底色
    dctx.fillStyle = '#f6f1e4';
    dctx.fillRect(0, 0, docW, docH);

    // 纸张细微肌理噪点
    dctx.fillStyle = 'rgba(130, 115, 90, 0.03)';
    for (let i = 0; i < 600; i++) {
      dctx.fillRect((i * 197) % docW, (i * 353) % docH, 3, 2);
    }

    // 顶部红头文件线
    dctx.fillStyle = '#c8232c';
    dctx.font = 'bold 42px "Microsoft YaHei", "PingFang SC", sans-serif';
    dctx.textAlign = 'center';
    dctx.fillText('星辰科技有限公司 · 项目确认单', docW / 2, 110);
    dctx.fillRect(72, 134, docW - 144, 4);
    dctx.fillRect(72, 142, docW - 144, 1.5);

    // 元信息
    dctx.textAlign = 'left';
    dctx.fillStyle = '#22262e';
    dctx.font = '24px "Microsoft YaHei", "PingFang SC", sans-serif';
    dctx.fillText('单据编号：XC-2026-1223-088', 80, 200);
    dctx.fillText('签订日期：2026年12月23日', 520, 200);
    dctx.fillText('甲方单位：未来智能创新实验室', 80, 245);
    dctx.fillText('乙方单位：星辰科技有限公司', 80, 288);

    // 正文说明
    dctx.font = '22px "Microsoft YaHei", "PingFang SC", sans-serif';
    dctx.fillStyle = '#333a45';
    const lines = [
      '经双方友好协商，就移动端智能文档数字化扫描系统的交付验收达成如下确认：',
      '1. 系统支持手机拍照自动识别纸张边界，精准拉直倾斜拍摄视角；',
      '2. 自动消除桌面灯光不均与手机投射阴影，还原纯净白纸与清晰墨迹；',
      '3. 完整保留合同红色公章与蓝色手写批注，并支持一键导出高清 PDF。',
    ];
    lines.forEach((line, idx) => {
      dctx.fillText(line, 80, 355 + idx * 42);
    });

    // 清单表格
    const tx = 80, ty = 545, tw = docW - 160, rowH = 58;
    const cols = [0, 90, 420, 560, tw];
    const rows = [
      ['序号', '交付项目名称', '规格 / 数量', '验收状态'],
      ['01', '自动切边与透视校正引擎', '1 套', '已通过'],
      ['02', '自适应光照去阴影滤镜', '5 种模式', '已通过'],
      ['03', '多页高清 A4 PDF 导出模块', '离线本地', '已通过'],
      ['04', '移动端 PWA 离线轻应用', 'iOS / Android', '已通过'],
    ];

    dctx.strokeStyle = '#3a4250';
    dctx.lineWidth = 2;
    rows.forEach((r, ri) => {
      const ry = ty + ri * rowH;
      if (ri === 0) {
        dctx.fillStyle = '#e7e1d2';
        dctx.fillRect(tx, ry, tw, rowH);
      }
      dctx.strokeRect(tx, ry, tw, rowH);
      for (let c = 1; c < cols.length - 1; c++) {
        dctx.beginPath();
        dctx.moveTo(tx + cols[c], ry);
        dctx.lineTo(tx + cols[c], ry + rowH);
        dctx.stroke();
      }
      dctx.fillStyle = ri === 0 ? '#181c24' : '#2c3340';
      dctx.font = `${ri === 0 ? 'bold ' : ''}22px "Microsoft YaHei", "PingFang SC", sans-serif`;
      r.forEach((cell, ci) => {
        dctx.fillText(cell, tx + cols[ci] + 16, ry + 38);
      });
    });

    // 底部蓝色手写签字区
    dctx.fillStyle = '#22262e';
    dctx.font = '24px "Microsoft YaHei", "PingFang SC", sans-serif';
    dctx.fillText('甲方确认签字：', 90, 960);
    dctx.fillText('乙方盖章确认：', 500, 960);

    // 模拟蓝色签字笔批注
    dctx.strokeStyle = '#1b4ed8';
    dctx.lineWidth = 4;
    dctx.lineCap = 'round';
    dctx.beginPath();
    dctx.moveTo(265, 955);
    dctx.bezierCurveTo(280, 920, 310, 975, 330, 940);
    dctx.bezierCurveTo(350, 915, 365, 968, 405, 946);
    dctx.stroke();
    dctx.fillStyle = '#1b4ed8';
    dctx.font = 'italic 22px "Microsoft YaHei", sans-serif';
    dctx.fillText('同意验收 ✓', 270, 1005);

    // 模拟鲜红圆形公章
    const sx = 675, sy = 985, sr = 76;
    dctx.save();
    dctx.translate(sx, sy);
    dctx.rotate(-0.14);
    dctx.strokeStyle = 'rgba(210, 32, 39, 0.85)';
    dctx.fillStyle = 'rgba(210, 32, 39, 0.85)';
    dctx.lineWidth = 5;
    dctx.beginPath();
    dctx.arc(0, 0, sr, 0, Math.PI * 2);
    dctx.stroke();
    dctx.lineWidth = 1.5;
    dctx.beginPath();
    dctx.arc(0, 0, sr - 7, 0, Math.PI * 2);
    dctx.stroke();
    // 五角星
    dctx.font = 'bold 42px sans-serif';
    dctx.textAlign = 'center';
    dctx.textBaseline = 'middle';
    dctx.fillText('★', 0, -2);
    dctx.font = 'bold 18px "Microsoft YaHei", sans-serif';
    dctx.fillText('星辰科技专用章', 0, 40);
    dctx.restore();

    // 页脚
    dctx.fillStyle = '#6b7280';
    dctx.font = '18px sans-serif';
    dctx.textAlign = 'center';
    dctx.fillText('— 第 1 页 · 共 1 页 —', docW / 2, 1175);

    // 2. 将文档以真实倾斜透视投影到深木色桌面上，并叠加逼真的手机投射阴影
    const outW = 1200;
    const outH = 1560;
    const photo = document.createElement('canvas');
    photo.width = outW;
    photo.height = outH;
    const ctx = photo.getContext('2d');

    // 深胡桃木色桌面背景
    const bgGrad = ctx.createLinearGradient(0, 0, outW, outH);
    bgGrad.addColorStop(0, '#4a3728');
    bgGrad.addColorStop(0.5, '#3b2b1f');
    bgGrad.addColorStop(1, '#2b1e15');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, outW, outH);

    // 木纹线条
    ctx.strokeStyle = 'rgba(255, 225, 190, 0.04)';
    ctx.lineWidth = 3;
    for (let y = 0; y < outH; y += 22) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.bezierCurveTo(outW * 0.3, y + 10, outW * 0.7, y - 10, outW, y + 4);
      ctx.stroke();
    }

    // 目标倾斜四边形（模拟手持手机斜上方拍摄产生的梯形畸变！）
    const quad = [
      { x: 205, y: 155 }, // topLeft
      { x: 1030, y: 225 }, // topRight
      { x: 1095, y: 1385 }, // bottomRight
      { x: 110, y: 1320 }, // bottomLeft
    ];

    // 纸张投影在桌面上的边缘阴影
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 28;
    ctx.shadowOffsetX = 8;
    ctx.shadowOffsetY = 14;
    ctx.fillStyle = '#ddd3c0';
    ctx.beginPath();
    ctx.moveTo(quad[0].x, quad[0].y);
    quad.slice(1).forEach((p) => ctx.lineTo(p.x, p.y));
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // 分条网格仿射近似将正向文档渲染到倾斜四边形内（高质量双三角形网格）
    drawQuadMesh(ctx, doc, quad, 24);

    // 模拟真实拍摄痛点：从右下角斜压过来的大块手机+手臂阴影 + 顶部偏暖台灯不均光
    ctx.save();
    const shadowGrad = ctx.createRadialGradient(920, 1080, 60, 820, 1020, 680);
    shadowGrad.addColorStop(0, 'rgba(18, 22, 34, 0.46)');
    shadowGrad.addColorStop(0.55, 'rgba(24, 28, 38, 0.28)');
    shadowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = shadowGrad;
    ctx.fillRect(0, 0, outW, outH);

    // 左上微暖偏色灯光
    const lightGrad = ctx.createRadialGradient(220, 260, 40, 260, 320, 720);
    lightGrad.addColorStop(0, 'rgba(255, 244, 210, 0.16)');
    lightGrad.addColorStop(1, 'rgba(255, 244, 210, 0)');
    ctx.fillStyle = lightGrad;
    ctx.fillRect(0, 0, outW, outH);
    ctx.restore();

    photo.toBlob((blob) => resolve(blob), 'image/jpeg', 0.92);
  });
}

function drawQuadMesh(ctx, img, quad, steps = 20) {
  const [tl, tr, br, bl] = quad;
  const sw = img.width;
  const sh = img.height;

  const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const bilerp = (u, v) => lerp(lerp(tl, tr, u), lerp(bl, br, u), v);

  for (let iy = 0; iy < steps; iy++) {
    const v0 = iy / steps;
    const v1 = (iy + 1) / steps;
    for (let ix = 0; ix < steps; ix++) {
      const u0 = ix / steps;
      const u1 = (ix + 1) / steps;

      const p00 = bilerp(u0, v0);
      const p10 = bilerp(u1, v0);
      const p11 = bilerp(u1, v1);
      const p01 = bilerp(u0, v1);

      const s00 = { x: u0 * sw, y: v0 * sh };
      const s10 = { x: u1 * sw, y: v0 * sh };
      const s11 = { x: u1 * sw, y: v1 * sh };
      const s01 = { x: u0 * sw, y: v1 * sh };

      drawTexturedTriangle(ctx, img, s00, s10, s11, p00, p10, p11);
      drawTexturedTriangle(ctx, img, s00, s11, s01, p00, p11, p01);
    }
  }
}

function drawTexturedTriangle(ctx, img, s0, s1, s2, d0, d1, d2) {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(d0.x, d0.y);
  ctx.lineTo(d1.x, d1.y);
  ctx.lineTo(d2.x, d2.y);
  ctx.closePath();
  ctx.clip();

  const denom = s0.x * (s1.y - s2.y) + s1.x * (s2.y - s0.y) + s2.x * (s0.y - s1.y);
  if (Math.abs(denom) < 1e-6) {
    ctx.restore();
    return;
  }

  const a = (d0.x * (s1.y - s2.y) + d1.x * (s2.y - s0.y) + d2.x * (s0.y - s1.y)) / denom;
  const b = (d0.y * (s1.y - s2.y) + d1.y * (s2.y - s0.y) + d2.y * (s0.y - s1.y)) / denom;
  const c = (d0.x * (s2.x - s1.x) + d1.x * (s0.x - s2.x) + d2.x * (s1.x - s0.x)) / denom;
  const d = (d0.y * (s2.x - s1.x) + d1.y * (s0.x - s2.x) + d2.y * (s1.x - s0.x)) / denom;
  const e =
    (d0.x * (s1.x * s2.y - s2.x * s1.y) +
      d1.x * (s2.x * s0.y - s0.x * s2.y) +
      d2.x * (s0.x * s1.y - s1.x * s0.y)) /
    denom;
  const f =
    (d0.y * (s1.x * s2.y - s2.x * s1.y) +
      d1.y * (s2.x * s0.y - s0.x * s2.y) +
      d2.y * (s0.x * s1.y - s1.x * s0.y)) /
    denom;

  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

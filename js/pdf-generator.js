/**
 * 零依赖纯前端标准 PDF 1.4 生成器
 * 直接将多页高清 JPEG 字节流无损封装为符合规范的多页 PDF，支持 A4 自动适配（含横向自动判断）或原始比例。
 */

/**
 * 将多个 HTMLCanvasElement 打包为 PDF Blob
 * @param {HTMLCanvasElement[]} canvases 扫描成品画布数组
 * @param {object} options
 * @param {'a4'|'fit'} options.pageMode 'a4' 自动适配 A4 纸张 | 'fit' 按原图比例
 * @param {number} options.quality JPEG 质量 (0.7..0.96)
 */
export async function generatePdfFromCanvases(
  canvases,
  { pageMode = 'a4', quality = 0.88 } = {}
) {
  if (!canvases || canvases.length === 0) {
    throw new Error('没有可导出的页面');
  }

  const encoder = new TextEncoder();
  const chunks = [];
  let byteOffset = 0;

  const pushStr = (str) => {
    const bytes = encoder.encode(str);
    chunks.push(bytes);
    byteOffset += bytes.length;
  };
  const pushBytes = (bytes) => {
    chunks.push(bytes);
    byteOffset += bytes.length;
  };

  // 将所有页面转为 JPEG Uint8Array
  const pages = [];
  for (const canvas of canvases) {
    const jpegBytes = await canvasToJpegBytes(canvas, quality);
    pages.push({
      w: canvas.width,
      h: canvas.height,
      jpeg: jpegBytes,
    });
  }

  // PDF 头部（含二进制标识注释，确保所有阅读器正确识别为二进制 PDF）
  pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

  const offsets = [0]; // index 0 保留给 free object
  const beginObj = (id) => {
    offsets[id] = byteOffset;
    pushStr(`${id} 0 obj\n`);
  };
  const endObj = () => pushStr('\nendobj\n');

  // 对象编号规划：
  // 1 = Catalog
  // 2 = Pages
  // 每页占用 3 个对象：Page (3+3i), Content (4+3i), Image XObject (5+3i)
  const pageIds = pages.map((_, i) => 3 + i * 3);

  beginObj(1);
  pushStr('<< /Type /Catalog /Pages 2 0 R >>');
  endObj();

  beginObj(2);
  pushStr(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  endObj();

  const A4_W = 595.28; // pt (210mm)
  const A4_H = 841.89; // pt (297mm)

  pages.forEach((p, idx) => {
    const pageObjId = 3 + idx * 3;
    const contentObjId = 4 + idx * 3;
    const imgObjId = 5 + idx * 3;
    const imgName = `Im${idx}`;

    let pageW, pageH, drawW, drawH, drawX, drawY;
    if (pageMode === 'a4') {
      const landscape = p.w > p.h * 1.15;
      pageW = landscape ? A4_H : A4_W;
      pageH = landscape ? A4_W : A4_H;
      const margin = 12; // 留极窄打印安全边距 (~4mm)
      const availW = pageW - margin * 2;
      const availH = pageH - margin * 2;
      const scale = Math.min(availW / p.w, availH / p.h);
      drawW = p.w * scale;
      drawH = p.h * scale;
      drawX = (pageW - drawW) / 2;
      drawY = (pageH - drawH) / 2;
    } else {
      // 按 150 DPI 换算为点，保证打印尺寸合理
      const ptScale = 72 / 150;
      pageW = Math.max(100, p.w * ptScale);
      pageH = Math.max(100, p.h * ptScale);
      drawW = pageW;
      drawH = pageH;
      drawX = 0;
      drawY = 0;
    }

    // Page 对象
    beginObj(pageObjId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(
        2
      )}] /Resources << /XObject << /${imgName} ${imgObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>`
    );
    endObj();

    // Content Stream（绘制图片）
    const contentStr = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(
      2
    )} ${drawY.toFixed(2)} cm\n/${imgName} Do\nQ`;
    beginObj(contentObjId);
    pushStr(`<< /Length ${contentStr.length} >>\nstream\n${contentStr}\nendstream`);
    endObj();

    // Image XObject (DCTDecode = 原生 JPEG)
    beginObj(imgObjId);
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`
    );
    pushBytes(p.jpeg);
    pushStr('\nendstream');
    endObj();
  });

  // 交叉引用表 (xref)
  const xrefPos = byteOffset;
  const totalObjs = 3 + pages.length * 3;
  pushStr(`xref\n0 ${totalObjs}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i < totalObjs; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }

  pushStr(`trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);

  return new Blob(chunks, { type: 'application/pdf' });
}

/**
 * 将多页垂直拼接为一张高清长图 Canvas
 */
export function stitchCanvasesVertically(canvases, gap = 24) {
  if (!canvases.length) throw new Error('没有可拼接的页面');
  const targetW = Math.min(1600, Math.max(...canvases.map((c) => c.width)));
  const scaledHeights = canvases.map((c) => Math.round((c.height * targetW) / c.width));
  const totalH =
    scaledHeights.reduce((a, b) => a + b, 0) + gap * Math.max(0, canvases.length - 1);

  const out = document.createElement('canvas');
  out.width = targetW;
  out.height = totalH;
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(0, 0, targetW, totalH);

  let y = 0;
  canvases.forEach((c, idx) => {
    const h = scaledHeights[idx];
    ctx.drawImage(c, 0, y, targetW, h);
    y += h + gap;
  });
  return out;
}

function canvasToJpegBytes(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) return reject(new Error('图片编码失败'));
        const buf = await blob.arrayBuffer();
        resolve(new Uint8Array(buf));
      },
      'image/jpeg',
      quality
    );
  });
}

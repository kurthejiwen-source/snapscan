/**
 * SnapScan 极速扫描 · 主应用控制器
 * 支持极速一键出图、手动四角透视微调、5种专业扫描滤镜、长按原图对比、多页排序与离线导出 PDF/长图/图片
 */

import {
  FILTER_PRESETS,
  loadImageToCanvas,
  rotateCanvas,
  detectDocumentQuad,
  warpPerspective,
  applyScanFilter,
  detectTextSkewAngle,
  rotateCanvasDeskew,
  rectifyDocumentPerspectiveByText,
  applyTextRectifyQuad,
} from './scanner-engine.js';
import { generatePdfFromCanvases, stitchCanvasesVertically } from './pdf-generator.js';
import { CropOverlayController } from './crop-overlay.js';
import { generateSamplePhotoBlob } from './demo-doc.js';
import { renderQrToCanvas } from './qrcode.js';

const state = {
  fastMode: true,
  pages: [], // [{ id, srcCanvas, quad, filter, brightness, contrast, warpedCanvas, resultCanvas, thumbUrl }]
  activeIndex: 0,
  pdfMode: 'a4',
  cropSession: null, // { pageIndex, workingSrcCanvas, originalPageSnapshot }
  lastSaveBlob: null,
  lastSaveFilename: '',
  isComparingOriginal: false,
};

const $ = (id) => document.getElementById(id);

const els = {
  viewHome: $('view-home'),
  viewWorkspace: $('view-workspace'),
  viewCrop: $('view-crop'),
  toggleFastMode: $('toggle-fast-mode'),
  modeDescText: $('mode-desc-text'),
  dropZone: $('drop-zone'),
  inputCamera: $('input-camera'),
  inputAlbum: $('input-album'),
  previewCanvas: $('preview-canvas'),
  previewFrame: $('preview-frame'),
  compareBadge: $('compare-badge'),
  wsPageCounter: $('ws-page-counter'),
  pagesStrip: $('pages-strip'),
  filterBar: $('filter-bar'),
  adjustPanel: $('adjust-panel'),
  btnToggleAdjust: $('btn-toggle-adjust'),
  sliderSkew: $('slider-skew'),
  sliderBrightness: $('slider-brightness'),
  sliderContrast: $('slider-contrast'),
  valSkew: $('val-skew'),
  valBrightness: $('val-brightness'),
  valContrast: $('val-contrast'),
  cropCanvas: $('crop-canvas'),
  cropLoupe: $('crop-loupe'),
  loupeCanvas: $('loupe-canvas'),
  loadingOverlay: $('loading-overlay'),
  loadingText: $('loading-text'),
  toast: $('toast'),
  inputDocName: $('input-doc-name'),
  exportPdfTitle: $('export-pdf-title'),
  btnExportLong: $('btn-export-long'),
  exportLongTitle: $('export-long-title'),
  savePreviewImg: $('save-preview-img'),
  btnNativeShareImg: $('btn-native-share-img'),
  reorderStatus: $('reorder-status'),
  qrCanvas: $('qr-canvas'),
  qrUrlText: $('qr-url-text'),
};

const cropController = new CropOverlayController(
  els.cropCanvas,
  els.loupeCanvas,
  els.cropLoupe
);

let toastTimer = null;
let adjustRenderTimer = null;

function init() {
  buildFilterBar();
  bindEvents();
  registerServiceWorker();
  window.addEventListener('resize', () => {
    if (els.viewCrop.classList.contains('active')) cropController.resize();
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function buildFilterBar() {
  els.filterBar.innerHTML = '';
  for (const preset of FILTER_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'filter-chip';
    btn.dataset.filter = preset.id;
    btn.textContent = preset.name;
    btn.title = preset.desc;
    btn.addEventListener('click', () => onSelectFilter(preset.id));
    els.filterBar.appendChild(btn);
  }
}

function bindEvents() {
  // 极速模式开关
  els.toggleFastMode.addEventListener('change', (e) => {
    state.fastMode = e.target.checked;
    els.modeDescText.textContent = state.fastMode
      ? '放入照片后自动切边拉直 + 去阴影增白，1秒直出扫描件'
      : '放入照片后先进入四角微调界面确认边界，再生成扫描件';
  });

  // 拍照 / 相册按钮
  $('btn-camera').addEventListener('click', () => els.inputCamera.click());
  $('btn-album').addEventListener('click', () => els.inputAlbum.click());
  $('btn-add-camera').addEventListener('click', () => {
    closeModal('modal-add-page');
    els.inputCamera.click();
  });
  $('btn-add-album').addEventListener('click', () => {
    closeModal('modal-add-page');
    els.inputAlbum.click();
  });

  els.inputCamera.addEventListener('change', (e) => handleFilesInput(e.target.files, e.target));
  els.inputAlbum.addEventListener('change', (e) => handleFilesInput(e.target.files, e.target));

  // 桌面端直接拖放照片支持
  ['dragenter', 'dragover'].forEach((evt) => {
    els.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      els.dropZone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    els.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      els.dropZone.classList.remove('drag-over');
    });
  });
  els.dropZone.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files;
    if (files && files.length) handleFilesInput(files, null);
  });

  // 体验示例文档
  $('btn-try-demo').addEventListener('click', async () => {
    showLoading('正在生成倾斜带阴影示例照片...');
    try {
      const blob = await generateSamplePhotoBlob();
      await processIncomingSources([blob], { forceAppend: false });
    } catch (err) {
      showToast('示例加载失败：' + err.message);
    } finally {
      hideLoading();
    }
  });

  // 手机扫码打开弹窗
  $('btn-show-qr').addEventListener('click', openQrModal);
  $('btn-copy-url').addEventListener('click', async () => {
    const url = els.qrUrlText.textContent;
    try {
      await navigator.clipboard.writeText(url);
      showToast('链接已复制，可直接发到手机打开');
    } catch {
      showToast('请手动长按复制地址');
    }
  });

  // 工作台顶部与底部工具
  $('btn-back-home').addEventListener('click', () => {
    if (state.pages.length > 0) {
      const ok = confirm('返回首页将清空当前未导出的扫描页面，确认返回吗？');
      if (!ok) return;
      state.pages = [];
      state.activeIndex = 0;
    }
    switchView('home');
  });

  $('btn-add-page').addEventListener('click', () => openModal('modal-add-page'));
  $('btn-edit-crop').addEventListener('click', () => openCropForPage(state.activeIndex));
  $('btn-rotate-page').addEventListener('click', rotateCurrentPage90);
  $('btn-delete-page').addEventListener('click', deleteCurrentPage);

  $('btn-move-page').addEventListener('click', () => {
    updateReorderModal();
    openModal('modal-reorder');
  });
  $('btn-move-left').addEventListener('click', () => moveCurrentPage(-1));
  $('btn-move-right').addEventListener('click', () => moveCurrentPage(1));

  // 精细调色面板
  els.btnToggleAdjust.addEventListener('click', () => {
    const hidden = els.adjustPanel.classList.toggle('hidden');
    els.btnToggleAdjust.classList.toggle('active', !hidden);
  });

  const onSliderInput = () => {
    const page = getActivePage();
    if (!page) return;
    page.brightness = Number(els.sliderBrightness.value);
    page.contrast = Number(els.sliderContrast.value);
    els.valBrightness.textContent = page.brightness;
    els.valContrast.textContent = page.contrast;

    clearTimeout(adjustRenderTimer);
    adjustRenderTimer = setTimeout(() => {
      reapplyFilterOnPage(page);
      renderWorkspace();
    }, 45);
  };
  els.sliderBrightness.addEventListener('input', onSliderInput);
  els.sliderContrast.addEventListener('input', onSliderInput);

  // 角度微调滑块：直接复用 filteredCanvas 实时丝滑旋转扶正
  els.sliderSkew.addEventListener('input', () => {
    const page = getActivePage();
    if (!page) return;
    page.skewAngle = Number(els.sliderSkew.value);
    els.valSkew.textContent = formatAngle(page.skewAngle);
    clearTimeout(adjustRenderTimer);
    adjustRenderTimer = setTimeout(() => {
      reapplyDeskewOnPage(page);
      renderWorkspace();
    }, 20);
  });

  $('btn-auto-deskew').addEventListener('click', () => {
    const page = getActivePage();
    if (!page) return;
    const baseFiltered = applyScanFilter(page.warpedCanvas, {
      filter: page.filter,
      brightness: page.brightness,
      contrast: page.contrast,
    });
    const fillColor = page.filter === 'original' ? '#f8fafc' : '#ffffff';
    const rect = rectifyDocumentPerspectiveByText(baseFiltered, fillColor);
    page.textRectifyQuad = rect.normQuad || null;
    page.skewAngle = rect.normQuad ? 0 : (rect.residualAngle || 0);
    page.filteredCanvas = rect.normQuad ? rect.canvas : baseFiltered;
    syncAdjustSliders(page);
    reapplyDeskewOnPage(page);
    renderWorkspace();
    showToast(
      rect.rectified
        ? '已自动完成文字透视拉直与水平扶正 ✨'
        : '当前页面文字已横平竖直，无需矫正'
    );
  });

  $('btn-reset-adjust').addEventListener('click', () => {
    const page = getActivePage();
    if (!page) return;
    page.brightness = 0;
    page.contrast = 0;
    page.skewAngle = 0;
    page.textRectifyQuad = null;
    syncAdjustSliders(page);
    reapplyFilterOnPage(page);
    renderWorkspace();
    showToast('已恢复默认调色与原始角度');
  });

  $('btn-apply-all-filter').addEventListener('click', async () => {
    const cur = getActivePage();
    if (!cur || state.pages.length <= 1) {
      showToast('当前仅有 1 页');
      return;
    }
    showLoading('正在将滤镜同步至全部页面...');
    await nextFrame();
    for (const p of state.pages) {
      p.filter = cur.filter;
      p.brightness = cur.brightness;
      p.contrast = cur.contrast;
      reapplyFilterOnPage(p);
    }
    renderWorkspace();
    hideLoading();
    showToast(`已将「${getFilterName(cur.filter)}」应用到全部 ${state.pages.length} 页`);
  });

  // 长按扫描成品对比原图
  const startCompare = (e) => {
    if (e.type === 'mousedown' && e.button !== 0) return;
    const page = getActivePage();
    if (!page) return;
    state.isComparingOriginal = true;
    els.compareBadge.classList.add('visible');
    drawCanvasToPreview(page.srcCanvas);
  };
  const endCompare = () => {
    if (!state.isComparingOriginal) return;
    state.isComparingOriginal = false;
    els.compareBadge.classList.remove('visible');
    const page = getActivePage();
    if (page) drawCanvasToPreview(page.resultCanvas);
  };
  els.previewFrame.addEventListener('pointerdown', startCompare);
  window.addEventListener('pointerup', endCompare);
  window.addEventListener('pointercancel', endCompare);

  // 四角裁剪视图操作
  $('btn-crop-cancel').addEventListener('click', cancelCropSession);
  $('btn-crop-confirm').addEventListener('click', confirmCropSession);
  $('btn-crop-auto').addEventListener('click', () => {
    if (!state.cropSession) return;
    const det = detectDocumentQuad(state.cropSession.workingSrcCanvas);
    cropController.setPoints(det.points);
    showToast(det.detected ? '已重新自动识别纸张边缘' : '未发现明显桌面边界，已选中整图');
  });
  $('btn-crop-full').addEventListener('click', () => {
    cropController.setPoints([
      { x: 0.01, y: 0.01 },
      { x: 0.99, y: 0.01 },
      { x: 0.99, y: 0.99 },
      { x: 0.01, y: 0.99 },
    ]);
  });
  $('btn-crop-rot-left').addEventListener('click', () => rotateCropWorkingImage(270));
  $('btn-crop-rot-right').addEventListener('click', () => rotateCropWorkingImage(90));

  // 导出抽屉
  $('btn-open-export').addEventListener('click', openExportModal);
  $('pdf-mode-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    state.pdfMode = btn.dataset.mode;
    document.querySelectorAll('#pdf-mode-seg .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });

  $('btn-export-pdf').addEventListener('click', exportAsPdf);
  $('btn-export-image').addEventListener('click', exportCurrentPageAsImage);
  $('btn-export-long').addEventListener('click', exportAllAsLongImage);

  $('btn-direct-download-img').addEventListener('click', () => {
    if (state.lastSaveBlob) {
      triggerBlobDownload(state.lastSaveBlob, state.lastSaveFilename);
      showToast('已开始下载图片');
    }
  });
  $('btn-native-share-img').addEventListener('click', async () => {
    if (state.lastSaveBlob) {
      await tryNativeShareFile(state.lastSaveBlob, state.lastSaveFilename, 'image/jpeg');
    }
  });

  // 通用关闭弹窗绑定
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.sheet-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });
}

/* ==================== 核心照片导入与自动扫描流水线 ==================== */

async function handleFilesInput(fileList, inputEl) {
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));
  if (inputEl) inputEl.value = '';
  if (!files.length) return;

  const isAdding = els.viewWorkspace.classList.contains('active') && state.pages.length > 0;
  await processIncomingSources(files, { forceAppend: isAdding });
}

async function processIncomingSources(sources, { forceAppend = false } = {}) {
  const total = sources.length;
  showLoading(total > 1 ? `正在自动扫描第 1 / ${total} 张...` : '正在自动识别边缘并生成扫描件...');

  try {
    const addedIndices = [];
    for (let i = 0; i < total; i++) {
      if (total > 1) {
        els.loadingText.textContent = `正在自动扫描第 ${i + 1} / ${total} 张...`;
        await nextFrame();
      }
      const srcCanvas = await loadImageToCanvas(sources[i], 1900);
      const det = detectDocumentQuad(srcCanvas);
      const page = {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        srcCanvas,
        quad: det.points,
        detected: det.detected,
        filter: 'magic',
        brightness: 0,
        contrast: 0,
        skewAngle: 0,
        textRectifyQuad: null,
        textRectified: false,
        warpedCanvas: null,
        filteredCanvas: null,
        resultCanvas: null,
        thumbUrl: '',
      };

      // 执行透视拉直 + 去阴影滤镜 + 双消影点文字几何透视拉直扶正
      rebuildPageFull(page, { autoDeskew: true });

      if (!forceAppend && i === 0 && state.pages.length === 0) {
        state.pages = [page];
      } else {
        state.pages.push(page);
      }
      addedIndices.push(state.pages.length - 1);
    }

    state.activeIndex = addedIndices[addedIndices.length - 1];
    hideLoading();

    // 若关闭了极速模式且只导入了 1 张照片，先停留在四角微调界面确认边界
    if (!state.fastMode && total === 1) {
      openCropForPage(state.activeIndex, { isInitialReview: true });
    } else {
      switchView('workspace');
      renderWorkspace();
      const cur = getActivePage();
      if (total > 1) {
        showToast(`已自动透视拉直并生成 ${total} 页高清扫描件 ✨`);
      } else if (cur?.textRectified) {
        showToast('已自动完成文字透视拉直与纯白增强 ✨');
      } else if (cur && Math.abs(cur.skewAngle) >= 0.6) {
        showToast(`已自动扶正文字（${formatAngle(cur.skewAngle)}）并去阴影 ✨`);
      } else {
        showToast(
          cur?.detected
            ? '已自动切边拉直并去阴影 ✨'
            : '已自动生成高清扫描件 ✨'
        );
      }
    }
  } catch (err) {
    hideLoading();
    console.error(err);
    showToast('处理失败：' + (err.message || '请重试'));
  }
}

function rebuildPageFull(page, { autoDeskew = true } = {}) {
  page.warpedCanvas = warpPerspective(page.srcCanvas, page.quad, 1800);
  const rawFiltered = applyScanFilter(page.warpedCanvas, {
    filter: page.filter,
    brightness: page.brightness,
    contrast: page.contrast,
  });
  const fillColor = page.filter === 'original' ? '#f8fafc' : '#ffffff';

  if (autoDeskew) {
    // 使用双消影点文字几何透视反演，彻底矫正上下反向斜行与梯形畸变
    const rect = rectifyDocumentPerspectiveByText(rawFiltered, fillColor);
    page.textRectifyQuad = rect.normQuad || null;
    page.textRectified = Boolean(rect.rectified && rect.normQuad);
    if (rect.normQuad) {
      page.filteredCanvas = rect.canvas;
      page.skewAngle = 0;
    } else {
      page.filteredCanvas = rawFiltered;
      page.skewAngle = rect.residualAngle || 0;
    }
  } else {
    page.filteredCanvas = page.textRectifyQuad
      ? applyTextRectifyQuad(rawFiltered, page.textRectifyQuad, fillColor)
      : rawFiltered;
  }

  reapplyDeskewOnPage(page);
}

function reapplyFilterOnPage(page) {
  const rawFiltered = applyScanFilter(page.warpedCanvas, {
    filter: page.filter,
    brightness: page.brightness,
    contrast: page.contrast,
  });
  const fillColor = page.filter === 'original' ? '#f8fafc' : '#ffffff';
  page.filteredCanvas = page.textRectifyQuad
    ? applyTextRectifyQuad(rawFiltered, page.textRectifyQuad, fillColor)
    : rawFiltered;
  reapplyDeskewOnPage(page);
}

function reapplyDeskewOnPage(page) {
  const base = page.filteredCanvas || page.warpedCanvas;
  const fillColor = page.filter === 'original' ? '#f8fafc' : '#ffffff';
  page.resultCanvas =
    page.skewAngle && Math.abs(page.skewAngle) >= 0.1
      ? rotateCanvasDeskew(base, page.skewAngle, fillColor)
      : base;
  page.thumbUrl = makeThumbnail(page.resultCanvas);
}

function makeThumbnail(canvas) {
  const tw = 96;
  const th = Math.max(40, Math.round((canvas.height / canvas.width) * tw));
  const t = document.createElement('canvas');
  t.width = tw;
  t.height = th;
  const ctx = t.getContext('2d');
  ctx.drawImage(canvas, 0, 0, tw, th);
  return t.toDataURL('image/jpeg', 0.72);
}

/* ==================== 工作台渲染与页面操作 ==================== */

function getActivePage() {
  return state.pages[state.activeIndex] || null;
}

function renderWorkspace() {
  const page = getActivePage();
  if (!page) {
    switchView('home');
    return;
  }

  els.wsPageCounter.textContent = `第 ${state.activeIndex + 1} / ${state.pages.length} 页`;
  drawCanvasToPreview(page.resultCanvas);

  // 高亮当前滤镜
  els.filterBar.querySelectorAll('.filter-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.filter === page.filter);
  });

  syncAdjustSliders(page);
  renderPagesStrip();
}

function drawCanvasToPreview(canvas) {
  const p = els.previewCanvas;
  p.width = canvas.width;
  p.height = canvas.height;
  const ctx = p.getContext('2d');
  ctx.drawImage(canvas, 0, 0);
}

function syncAdjustSliders(page) {
  els.sliderSkew.value = page.skewAngle || 0;
  els.sliderBrightness.value = page.brightness;
  els.sliderContrast.value = page.contrast;
  els.valSkew.textContent = formatAngle(page.skewAngle || 0);
  els.valBrightness.textContent = page.brightness;
  els.valContrast.textContent = page.contrast;
}

function formatAngle(deg) {
  const v = Math.round(deg * 10) / 10;
  if (v === 0) return '0°';
  return (v > 0 ? '+' : '') + v + '°';
}

function renderPagesStrip() {
  els.pagesStrip.innerHTML = '';
  state.pages.forEach((p, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'page-thumb' + (idx === state.activeIndex ? ' active' : '');
    btn.innerHTML = `<img src="${p.thumbUrl}" alt="第${idx + 1}页" /><span class="p-num">${idx + 1}</span>`;
    btn.addEventListener('click', () => {
      state.activeIndex = idx;
      renderWorkspace();
    });
    els.pagesStrip.appendChild(btn);
  });

  const activeEl = els.pagesStrip.children[state.activeIndex];
  if (activeEl) activeEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
}

async function onSelectFilter(filterId) {
  const page = getActivePage();
  if (!page || page.filter === filterId) return;
  page.filter = filterId;
  // 切换滤镜时重置手动滑块，保证每种预设效果纯净准确
  page.brightness = 0;
  page.contrast = 0;

  showLoading(`正在应用「${getFilterName(filterId)}」...`);
  await nextFrame();
  reapplyFilterOnPage(page);
  renderWorkspace();
  hideLoading();
}

async function rotateCurrentPage90() {
  const page = getActivePage();
  if (!page) return;
  showLoading('正在旋转页面...');
  await nextFrame();
  // 同时旋转原图和四角坐标，保证再次进裁剪也完全对齐
  page.srcCanvas = rotateCanvas(page.srcCanvas, 90);
  page.quad = rotateNormQuad90CW(page.quad);
  rebuildPageFull(page);
  renderWorkspace();
  hideLoading();
}

function deleteCurrentPage() {
  if (state.pages.length === 0) return;
  if (state.pages.length === 1) {
    if (!confirm('确认删除这一页并返回首页吗？')) return;
    state.pages = [];
    state.activeIndex = 0;
    switchView('home');
    return;
  }
  state.pages.splice(state.activeIndex, 1);
  if (state.activeIndex >= state.pages.length) {
    state.activeIndex = state.pages.length - 1;
  }
  renderWorkspace();
  showToast('已删除该页');
}

function updateReorderModal() {
  els.reorderStatus.textContent = `当前选中第 ${state.activeIndex + 1} 页（共 ${state.pages.length} 页）`;
  $('btn-move-left').disabled = state.activeIndex <= 0;
  $('btn-move-right').disabled = state.activeIndex >= state.pages.length - 1;
}

function moveCurrentPage(delta) {
  const target = state.activeIndex + delta;
  if (target < 0 || target >= state.pages.length) return;
  const tmp = state.pages[state.activeIndex];
  state.pages[state.activeIndex] = state.pages[target];
  state.pages[target] = tmp;
  state.activeIndex = target;
  renderWorkspace();
  updateReorderModal();
}

/* ==================== 四角透视微调模式 ==================== */

function openCropForPage(pageIndex, { isInitialReview = false } = {}) {
  const page = state.pages[pageIndex];
  if (!page) return;

  state.cropSession = {
    pageIndex,
    workingSrcCanvas: page.srcCanvas,
    isInitialReview,
  };

  switchView('crop');
  requestAnimationFrame(() => {
    cropController.setSource(page.srcCanvas, page.quad);
  });
}

function rotateCropWorkingImage(deg) {
  if (!state.cropSession) return;
  state.cropSession.workingSrcCanvas = rotateCanvas(state.cropSession.workingSrcCanvas, deg);
  let pts = cropController.getPoints();
  const steps = ((deg / 90) % 4 + 4) % 4;
  for (let i = 0; i < steps; i++) pts = rotateNormQuad90CW(pts);
  cropController.setSource(state.cropSession.workingSrcCanvas, pts);
}

function cancelCropSession() {
  const session = state.cropSession;
  state.cropSession = null;
  if (session?.isInitialReview && state.pages.length === 1) {
    switchView('workspace');
    renderWorkspace();
  } else {
    switchView('workspace');
  }
}

async function confirmCropSession() {
  const session = state.cropSession;
  if (!session) return;
  const page = state.pages[session.pageIndex];
  if (!page) return;

  showLoading('正在执行高精度透视拉直与增强...');
  await nextFrame();
  try {
    page.srcCanvas = session.workingSrcCanvas;
    page.quad = cropController.getPoints();
    rebuildPageFull(page);
    state.cropSession = null;
    switchView('workspace');
    renderWorkspace();
    showToast('透视拉直与扫描增强已完成 ✓');
  } catch (err) {
    showToast('裁剪失败：' + err.message);
  } finally {
    hideLoading();
  }
}

function rotateNormQuad90CW(pts) {
  // 顺时针旋转 90°: (x, y) -> (1 - y, x)，并且角点循环后移保证 [tl, tr, br, bl] 顺序不变
  const rotated = pts.map((p) => ({ x: 1 - p.y, y: p.x }));
  return [rotated[3], rotated[0], rotated[1], rotated[2]];
}

/* ==================== 导出 PDF / 高清图片 / 长图 ==================== */

function openExportModal() {
  if (!state.pages.length) return;
  const now = new Date();
  const stamp =
    `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_` +
    `${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  if (!els.inputDocName.value.trim()) {
    els.inputDocName.value = `扫描件_${stamp}`;
  }
  const n = state.pages.length;
  els.exportPdfTitle.textContent =
    n > 1 ? `导出全部 ${n} 页为高清 PDF` : '导出高清 PDF 文件';

  if (n > 1) {
    els.btnExportLong.classList.remove('hidden');
    els.exportLongTitle.textContent = `拼接全部 ${n} 页为一张高清长图`;
  } else {
    els.btnExportLong.classList.add('hidden');
  }
  openModal('modal-export');
}

function getSafeDocName() {
  const raw = els.inputDocName.value.trim() || '扫描件';
  return raw.replace(/[\\/:*?"<>|]/g, '_');
}

async function exportAsPdf() {
  closeModal('modal-export');
  showLoading(`正在打包 ${state.pages.length} 页高清 PDF...`);
  await nextFrame();
  try {
    const canvases = state.pages.map((p) => p.resultCanvas);
    const pdfBlob = await generatePdfFromCanvases(canvases, {
      pageMode: state.pdfMode,
      quality: 0.9,
    });
    const filename = `${getSafeDocName()}.pdf`;
    hideLoading();

    // 移动端优先弹出原生分享面板（可直接存文件/发微信），桌面或不支持时直接下载
    const shared = await tryNativeShareFile(pdfBlob, filename, 'application/pdf');
    if (!shared) {
      triggerBlobDownload(pdfBlob, filename);
      showToast(`已生成并下载 ${filename}`);
    }
  } catch (err) {
    hideLoading();
    showToast('PDF 生成失败：' + err.message);
  }
}

async function exportCurrentPageAsImage() {
  const page = getActivePage();
  if (!page) return;
  closeModal('modal-export');
  showLoading('正在导出高清图片...');
  await nextFrame();
  try {
    const blob = await canvasToBlob(page.resultCanvas, 'image/jpeg', 0.94);
    const suffix = state.pages.length > 1 ? `_第${state.activeIndex + 1}页` : '';
    const filename = `${getSafeDocName()}${suffix}.jpg`;
    hideLoading();
    await presentImageExport(blob, filename);
  } catch (err) {
    hideLoading();
    showToast('图片导出失败：' + err.message);
  }
}

async function exportAllAsLongImage() {
  closeModal('modal-export');
  showLoading(`正在拼接 ${state.pages.length} 页为高清长图...`);
  await nextFrame();
  try {
    const stitched = stitchCanvasesVertically(state.pages.map((p) => p.resultCanvas));
    const blob = await canvasToBlob(stitched, 'image/jpeg', 0.92);
    const filename = `${getSafeDocName()}_长图.jpg`;
    hideLoading();
    await presentImageExport(blob, filename);
  } catch (err) {
    hideLoading();
    showToast('长图生成失败：' + err.message);
  }
}

async function presentImageExport(blob, filename) {
  state.lastSaveBlob = blob;
  state.lastSaveFilename = filename;

  // 若在手机端支持长按存相册，弹出预览窗同时支持直接下载 & 原生系统分享
  const url = URL.createObjectURL(blob);
  if (els.savePreviewImg.dataset.objUrl) {
    URL.revokeObjectURL(els.savePreviewImg.dataset.objUrl);
  }
  els.savePreviewImg.src = url;
  els.savePreviewImg.dataset.objUrl = url;

  const canShare = canNativeShareFile(blob, filename, 'image/jpeg');
  els.btnNativeShareImg.classList.toggle('hidden', !canShare);

  // 桌面端顺手触发直接下载，手机端展示长按保存+系统分享弹窗
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  if (!isMobile) {
    triggerBlobDownload(blob, filename);
    showToast(`已下载高清扫描件 ${filename}`);
  }
  openModal('modal-save-preview');
}

function canNativeShareFile(blob, filename, mime) {
  try {
    if (!navigator.share || !navigator.canShare) return false;
    const file = new File([blob], filename, { type: mime });
    return navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

async function tryNativeShareFile(blob, filename, mime) {
  if (!canNativeShareFile(blob, filename, mime)) return false;
  try {
    const file = new File([blob], filename, { type: mime });
    await navigator.share({
      title: filename,
      files: [file],
    });
    return true;
  } catch (err) {
    // 用户主动取消分享不算失败，不再额外强行下载
    if (err && err.name === 'AbortError') return true;
    return false;
  }
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ==================== 局域网二维码弹窗 ==================== */

async function openQrModal() {
  openModal('modal-qr');
  let targetUrl = location.origin + location.pathname;
  const isLocal =
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1' ||
    location.hostname.startsWith('192.168.') ||
    location.hostname.startsWith('10.');

  const tipEl = document.querySelector('#modal-qr .qr-tip');
  if (isLocal) {
    if (tipEl) {
      tipEl.textContent =
        '确保手机与当前电脑连接同一个 Wi-Fi，用手机相机或微信扫一扫即可直接打开使用：';
    }
    try {
      const res = await fetch('/api/lan-info');
      if (res.ok) {
        const info = await res.json();
        if (info.url) targetUrl = info.url;
      }
    } catch {
      // 忽略本地 API 异常
    }
  } else if (tipEl) {
    tipEl.textContent =
      '永久公网链接 · 任意手机用 4G/5G 流量或 Wi-Fi 均可 24 小时随时扫码使用：';
  }

  els.qrUrlText.textContent = targetUrl;
  try {
    renderQrToCanvas(els.qrCanvas, targetUrl, 210);
  } catch (err) {
    console.warn('QR render failed:', err);
  }
}

/* ==================== 视图切换与辅助函数 ==================== */

function switchView(name) {
  els.viewHome.classList.toggle('active', name === 'home');
  els.viewWorkspace.classList.toggle('active', name === 'workspace');
  els.viewCrop.classList.toggle('active', name === 'crop');
}

function openModal(id) {
  $(id)?.classList.remove('hidden');
}

function closeModal(id) {
  $(id)?.classList.add('hidden');
}

function showLoading(msg) {
  els.loadingText.textContent = msg || '处理中...';
  els.loadingOverlay.classList.remove('hidden');
}

function hideLoading() {
  els.loadingOverlay.classList.add('hidden');
}

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, 2600);
}

function getFilterName(id) {
  return FILTER_PRESETS.find((f) => f.id === id)?.name || id;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 16)));
}

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.92) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('画布导出失败'))),
      type,
      quality
    );
  });
}

init();

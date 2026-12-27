import {
  OUTPUT_SIZE,
  DEFAULT_PROXIMITY,
  centerCropRect,
  assignTiles,
  detailWeights,
} from './podro-core.js';

const PODRO_URL = './podro.png';
const SEED = 0x9e3779b9;

const GRID_HINTS = {
  32: 'Груба мозаїка: блоки 32×32 px. Максимально абстрактно, зате видно «мазки».',
  64: 'Великі блоки: силует читається, фактура вхідного фото ще помітна.',
  128: 'Баланс: риси Подро читаються, блоки по 8 px.',
  256: 'Найтонша сітка: блоки 4 px, результат найближчий до фото.',
};

const els = {
  fileInput: document.getElementById('fileInput'),
  dropzone: document.getElementById('dropzone'),
  result: document.getElementById('result'),
  output: document.getElementById('output'),
  resultMeta: document.getElementById('resultMeta'),
  busy: document.getElementById('busy'),
  busyLabel: document.getElementById('busyLabel'),
  gridPicker: document.getElementById('gridPicker'),
  gridHint: document.getElementById('gridHint'),
  proximityRange: document.getElementById('proximityRange'),
  proximityValue: document.getElementById('proximityValue'),
  proximityHint: document.getElementById('proximityHint'),
  status: document.getElementById('status'),
  downloadBtn: document.getElementById('downloadBtn'),
  changeBtn: document.getElementById('changeBtn'),
  thumb: document.getElementById('originalThumb'),
  thumbEmpty: document.getElementById('thumbEmpty'),
};

const outCtx = els.output.getContext('2d');
const thumbCtx = els.thumb.getContext('2d');

const state = {
  grid: 128,
  proximity: DEFAULT_PROXIMITY,
  file: null,
  podro: null,
  ready: false,
  busy: false,
  hasResult: false,
};

const podroCache = new Map();
const weightsCache = new Map();

/* ------------------------------------------------------------------ */
/* Дрібні утиліти                                                      */
/* ------------------------------------------------------------------ */

/**
 * Дає браузеру домалювати кадр (щоб показати статус), але не залипає назавжди,
 * якщо вкладка прихована і requestAnimationFrame не викликається.
 */
function nextFrame() {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    requestAnimationFrame(() => requestAnimationFrame(done));
    setTimeout(done, 150);
  });
}

const formatNumber = (value) => value.toLocaleString('uk-UA');

function setStatus(text) {
  els.status.textContent = text;
}

function setBusy(isBusy, label) {
  state.busy = isBusy;
  els.busy.hidden = !isBusy;
  if (label) els.busyLabel.textContent = label;
  els.changeBtn.disabled = isBusy || !state.ready;
  els.downloadBtn.disabled = isBusy || !state.ready || !state.hasResult;
}

/** RGBA → щільний RGB (3 байти на піксель). */
function extractRgb(rgba, count) {
  const rgb = new Uint8Array(count * 3);
  for (let i = 0; i < count; i++) {
    rgb[i * 3] = rgba[i * 4];
    rgb[i * 3 + 1] = rgba[i * 4 + 1];
    rgb[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return rgb;
}

/** Малює зображення у канвас розміром size×size, повертає сам канвас. */
function makeCanvas(size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

/* ------------------------------------------------------------------ */
/* Завантаження                                                       */
/* ------------------------------------------------------------------ */

function loadPodro() {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('podro.png не знайдено у корені сайту'));
    img.src = PODRO_URL;
  });
}

/**
 * Огортає проміс таймаутом: деякі браузерні операції з зображеннями здатні
 * «зависнути» назавжди (наприклад, createImageBitmap без GPU-процесу), а UI
 * не має через це залипати у стані завантаження.
 */
function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Декодує файл у джерело для canvas.
 * @returns {Promise<{source: CanvasImageSource, width: number, height: number, release: () => void}>}
 */
async function decodeImage(file) {
  // 1. Найшвидший шлях: декодування поза головним потоком.
  if (typeof createImageBitmap === 'function') {
    const attempts = [{ imageOrientation: 'from-image' }, undefined];
    for (const options of attempts) {
      try {
        const bitmap = await withTimeout(
          createImageBitmap(file, options),
          8000,
          'createImageBitmap не відповів',
        );
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          release: () => bitmap.close?.(),
        };
      } catch {
        /* пробуємо наступний варіант */
      }
    }
  }

  // 2. Універсальний шлях через <img> — працює скрізь, включно з EXIF-поворотом.
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.decoding = 'async';

  try {
    const loaded = new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('браузер не зміг прочитати файл як зображення'));
    });
    img.src = url;
    await withTimeout(loaded, 20000, 'декодування зображення триває надто довго');
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Основний конвеєр                                                   */
/* ------------------------------------------------------------------ */

/** Середні кольори тайлів Подро для сітки grid×grid (з кешем). */
function podroTileColors(grid) {
  if (podroCache.has(grid)) return podroCache.get(grid);

  const canvas = makeCanvas(grid);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, grid, grid);
  ctx.drawImage(state.podro, 0, 0, grid, grid);

  const rgb = extractRgb(ctx.getImageData(0, 0, grid, grid).data, grid * grid);
  podroCache.set(grid, rgb);
  return rgb;
}

/**
 * Маска важливості клітинок Подро: очі, ніс, контури обличчя важать більше за
 * плаский фон — туди алгоритм підбирає найкращі кольори (аналог weights.png).
 */
function podroWeights(grid) {
  if (weightsCache.has(grid)) return weightsCache.get(grid);
  const weights = detailWeights(podroTileColors(grid), grid);
  weightsCache.set(grid, weights);
  return weights;
}

/** Малює оригінал (кроп 1:1) у маленький канвас у панелі. */
function paintThumbnail(source, crop) {
  thumbCtx.imageSmoothingEnabled = true;
  thumbCtx.imageSmoothingQuality = 'high';
  thumbCtx.clearRect(0, 0, els.thumb.width, els.thumb.height);
  thumbCtx.drawImage(
    source,
    crop.sx,
    crop.sy,
    crop.size,
    crop.size,
    0,
    0,
    els.thumb.width,
    els.thumb.height,
  );
  els.thumb.hidden = false;
  els.thumbEmpty.hidden = true;
}

/**
 * Головна функція: кроп 1:1 → сітка тайлів → бієктивне зіставлення →
 * перестановка блоків пікселів у канвас результату.
 */
async function podrify(file, grid) {
  const { source, width, height, release } = await decodeImage(file);

  try {
    const crop = centerCropRect(width, height);
    const cell = OUTPUT_SIZE / grid;

    // 1. Вхідне фото у повному розмірі, обрізане по центру до 1:1.
    const work = makeCanvas(OUTPUT_SIZE);
    const workCtx = work.getContext('2d', { willReadFrequently: true });
    workCtx.fillStyle = '#ffffff';
    workCtx.fillRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    workCtx.imageSmoothingEnabled = true;
    workCtx.imageSmoothingQuality = 'high';
    workCtx.drawImage(source, crop.sx, crop.sy, crop.size, crop.size, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);

    // 2. Усереднені кольори тайлів вхідного фото (даунскейл = area average).
    const small = makeCanvas(grid);
    const smallCtx = small.getContext('2d', { willReadFrequently: true });
    smallCtx.imageSmoothingEnabled = true;
    smallCtx.imageSmoothingQuality = 'high';
    smallCtx.drawImage(work, 0, 0, grid, grid);
    const sourceRgb = extractRgb(smallCtx.getImageData(0, 0, grid, grid).data, grid * grid);

    paintThumbnail(source, crop);

    // 3. Бієкція «позиція у Подро → тайл вхідного фото».
    setBusy(true, 'Підбираю відповідники кольорів…');
    await nextFrame();
    const assignment = assignTiles(podroTileColors(grid), sourceRgb, {
      proximity: state.proximity,
      weights: podroWeights(grid),
      seed: SEED,
    });

    // 4. Переставляємо блоки: жодного нового пікселя не зʼявляється.
    setBusy(true, 'Переставляю пікселі…');
    await nextFrame();
    const workData = workCtx.getImageData(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    const src32 = new Uint32Array(workData.data.buffer);
    const out = new ImageData(OUTPUT_SIZE, OUTPUT_SIZE);
    const out32 = new Uint32Array(out.data.buffer);

    for (let cy = 0; cy < grid; cy++) {
      for (let cx = 0; cx < grid; cx++) {
        const tile = assignment[cy * grid + cx];
        const tileX = tile % grid;
        const tileY = (tile - tileX) / grid;
        const srcBase = tileY * cell * OUTPUT_SIZE + tileX * cell;
        const dstBase = cy * cell * OUTPUT_SIZE + cx * cell;
        for (let row = 0; row < cell; row++) {
          const from = srcBase + row * OUTPUT_SIZE;
          out32.set(src32.subarray(from, from + cell), dstBase + row * OUTPUT_SIZE);
        }
      }
    }

    outCtx.putImageData(out, 0, 0);

    return {
      crop,
      grid,
      tiles: grid * grid,
      cell,
      proximity: state.proximity,
      /** Чи був кроп: якщо так, показуємо, скільки відрізали. */
      cropped: crop.size !== width || crop.size !== height,
    };
  } finally {
    release();
  }
}

/* ------------------------------------------------------------------ */
/* Обробка файлу                                                      */
/* ------------------------------------------------------------------ */

async function handleFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    setStatus(`«${file.name || 'файл'}» не схоже на зображення. Обери PNG, JPG або WebP.`);
    return;
  }
  if (state.busy) return;
  if (!state.podro) {
    setStatus('Фото Подро ще не завантажилось — спробуй за секунду.');
    return;
  }

  state.file = file;
  const started = performance.now();

  setBusy(true, 'Готую зображення…');
  await nextFrame();

  try {
    const info = await podrify(file, state.grid);
    const seconds = ((performance.now() - started) / 1000).toFixed(2);

    state.hasResult = true;
    els.result.hidden = false;
    els.dropzone.hidden = true;

    const cropped = info.cropped ? ' · обрізано до 1:1 по центру' : ' · уже 1:1';
    els.resultMeta.textContent =
      `${formatNumber(info.tiles)} блоків по ${info.cell}×${info.cell} px · ` +
      `близькість ${info.proximity}${cropped}`;
    setStatus(
      `Готово за ${seconds} с · сітка ${info.grid}×${info.grid} · ${formatNumber(info.tiles)} блоків.`,
    );
  } catch (error) {
    console.error(error);
    setStatus(`Не вдалося обробити зображення: ${error.message}. Спробуй інший файл.`);
  } finally {
    setBusy(false);
  }
}

/* ------------------------------------------------------------------ */
/* Події                                                              */
/* ------------------------------------------------------------------ */

function selectGrid(grid) {
  if (!Number.isFinite(grid) || grid === state.grid) return;
  state.grid = grid;
  els.gridHint.textContent = GRID_HINTS[grid] ?? '';
  for (const button of els.gridPicker.querySelectorAll('.seg')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.grid) === grid));
  }
  if (state.file) handleFile(state.file);
}

const PROXIMITY_HINTS = {
  zero: 'Пікселі летять куди завгодно: виходить чиста мозаїка з твоєї картинки.',
  gentle: 'Пікселі зсуваються недалеко — фото лишається впізнаваним, але крізь нього проступає Подро.',
  strong: 'Майже нічого не рухається: Подро ледь вгадується, вихідне фото майже не змінилось.',
};

function proximityHint(value) {
  if (value === 0) return PROXIMITY_HINTS.zero;
  if (value < 24) return PROXIMITY_HINTS.gentle;
  return PROXIMITY_HINTS.strong;
}

function showProximity(value) {
  els.proximityValue.textContent = String(value);
  els.proximityHint.textContent = proximityHint(value);
  els.proximityRange?.style.setProperty('--fill', `${(value / 40) * 100}%`);
}

els.proximityRange.addEventListener('input', (event) => {
  showProximity(Number(event.target.value));
});

els.proximityRange.addEventListener('change', (event) => {
  const value = Number(event.target.value);
  if (value === state.proximity) return;
  state.proximity = value;
  if (state.file) handleFile(state.file);
});

els.gridPicker.addEventListener('click', (event) => {
  const button = event.target.closest('.seg');
  if (button) selectGrid(Number(button.dataset.grid));
});

els.fileInput.addEventListener('change', (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  handleFile(file);
});

els.changeBtn.addEventListener('click', () => els.fileInput.click());

els.dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    els.fileInput.click();
  }
});

els.downloadBtn.addEventListener('click', () => {
  if (!state.file || state.busy) return;
  const name = `podrified-${state.grid}x${state.grid}.png`;
  const finish = (url) => {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  if (els.output.toBlob) {
    els.output.toBlob((blob) => {
      if (!blob) {
        setStatus('Браузер не зміг зберегти PNG. Спробуй інший браузер.');
        return;
      }
      finish(URL.createObjectURL(blob));
    }, 'image/png');
  } else {
    finish(els.output.toDataURL('image/png'));
  }
});

// Drag & drop на всю сторінку — щоб файл нікуди не «відкривався».
let dragDepth = 0;
window.addEventListener('dragenter', (event) => {
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  dragDepth += 1;
  els.dropzone.classList.add('is-drag');
});

window.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});

window.addEventListener('dragleave', (event) => {
  if (!event.dataTransfer?.types?.includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropzone.classList.remove('is-drag');
});

window.addEventListener('drop', (event) => {
  if (!event.dataTransfer?.files?.length) return;
  event.preventDefault();
  dragDepth = 0;
  els.dropzone.classList.remove('is-drag');
  handleFile(event.dataTransfer.files[0]);
});

window.addEventListener('paste', (event) => {
  const items = Array.from(event.clipboardData?.items ?? []);
  const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
  if (!imageItem) return;
  event.preventDefault();
  handleFile(imageItem.getAsFile());
});

/* ------------------------------------------------------------------ */
/* Старт                                                              */
/* ------------------------------------------------------------------ */

async function start() {
  els.output.width = OUTPUT_SIZE;
  els.output.height = OUTPUT_SIZE;
  els.gridHint.textContent = GRID_HINTS[state.grid];
  els.thumb.hidden = true;
  showProximity(state.proximity);

  try {
    state.podro = await withTimeout(loadPodro(), 15000, 'podro.png не встиг завантажитись');
    state.ready = true;
    els.changeBtn.disabled = false;
    setStatus('Обери картинку — і вона стане Подро.');
  } catch (error) {
    console.error(error);
    setStatus('Не вдалося завантажити podro.png. Переконайся, що файл лежить у корені сайту.');
  }
}

start();

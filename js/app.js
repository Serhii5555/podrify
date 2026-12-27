import {
  OUTPUT_SIZE,
  DEFAULT_PROXIMITY,
  centerCropRect,
  createSolver,
  detailWeights,
} from './podro-core.js';

const PODRO_URL = './podro.png';
const SEED = 0x9e3779b9;

/**
 * Скільки спроб обміну на піксель і яка стеля — компроміс між якістю та часом.
 * Далі ~1 с пошуку якість уже не помітно росте, а перший кадр показується одразу.
 */
const ATTEMPTS_PER_PIXEL = 1024;
const TOTAL_ATTEMPTS_CAP = 16_000_000;

/** Скільком мілісекундам роботи віддається один кадр уточнення. */
const SLICE_MS = 40;

const GRID_HINTS = {
  32: 'Дуже грубо: 32×32 пікселів. Видно окремі пікселі, зате миттєво.',
  64: 'Грубо: 64×64 пікселів. Силует читається, деталі — ні.',
  128: 'Класика Obamify: 128×128 пікселів, як у їхніх пресетах.',
  256: 'Найтонше: 256×256 пікселів, найбільше деталей обличчя.',
};

const els = {
  fileInput: document.getElementById('fileInput'),
  dropzone: document.getElementById('dropzone'),
  result: document.getElementById('result'),
  output: document.getElementById('output'),
  outputPixels: document.getElementById('outputPixels'),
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

/**
 * У скільки разів збільшувати сітку в канвасі: ціле число, щоб кожен піксель
 * результату ставав рівним квадратом без жодної інтерполяції.
 */
function pixelScale(grid) {
  return Math.max(1, Math.round(OUTPUT_SIZE / grid));
}
const lowCtx = els.outputPixels.getContext('2d', { willReadFrequently: true });
const thumbCtx = els.thumb.getContext('2d');

const state = {
  grid: 128,
  proximity: DEFAULT_PROXIMITY,
  file: null,
  podro: null,
  ready: false,
  busy: false,
  hasResult: false,
  /** Ідентифікатор поточного прогону: старий прогін бачить інший id і зупиняється. */
  runId: 0,
};

const podroPixelsCache = new Map();
const podroWeightsCache = new Map();

/* ------------------------------------------------------------------ */
/* Дрібні утиліти                                                      */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

/** Канвас заданого розміру. */
function makeCanvas(size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas;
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
/* Дані для алгоритму                                                  */
/* ------------------------------------------------------------------ */

/** Кольори пікселів Подро на сітці grid×grid (з кешем). */
function podroPixels(grid) {
  if (podroPixelsCache.has(grid)) return podroPixelsCache.get(grid);

  const canvas = makeCanvas(grid);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, grid, grid);
  ctx.drawImage(state.podro, 0, 0, grid, grid);

  const rgb = extractRgb(ctx.getImageData(0, 0, grid, grid).data, grid * grid);
  podroPixelsCache.set(grid, rgb);
  return rgb;
}

/**
 * Маска важливості клітинок Подро: очі, ніс, контури обличчя важать більше за
 * плаский фон — туди алгоритм підбирає найкращі кольори (аналог weights.png
 * в Obamify, тільки рахується автоматично з локального контрасту).
 */
function podroWeights(grid) {
  if (podroWeightsCache.has(grid)) return podroWeightsCache.get(grid);
  const weights = detailWeights(podroPixels(grid), grid);
  podroWeightsCache.set(grid, weights);
  return weights;
}

/**
 * Пікселі вхідного фото на сітці grid×grid: і RGB для солвера, і спаковані
 * 32-бітні значення для швидкого малювання.
 */
function sourcePixels(source, crop, grid) {
  const canvas = makeCanvas(grid);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, grid, grid);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, crop.sx, crop.sy, crop.size, crop.size, 0, 0, grid, grid);

  const imageData = ctx.getImageData(0, 0, grid, grid);
  return {
    rgb: extractRgb(imageData.data, grid * grid),
    packed: new Uint32Array(imageData.data.buffer.slice(0)),
  };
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

/* ------------------------------------------------------------------ */
/* Малювання результату                                               */
/* ------------------------------------------------------------------ */

/**
 * Переставляє пікселі на сітці (1 клітинка = 1 піксель) і показує результат.
 *
 * Збільшення робиться цілим множником із вимкненим згладжуванням, тому кожен
 * піксель результату стає рівним квадратом: жодних розмитих проміжних кольорів,
 * усе, що видно, — реальні пікселі вхідного фото. Обрізаний до 1024 PNG
 * виходить таким самим, лише більшим.
 */
function makePainter(pixels, grid) {
  const n = grid * grid;
  const scale = pixelScale(grid);

  els.outputPixels.width = grid;
  els.outputPixels.height = grid;
  els.output.width = grid * scale;
  els.output.height = grid * scale;

  const low = new ImageData(grid, grid);
  const low32 = new Uint32Array(low.data.buffer);

  outCtx.imageSmoothingEnabled = false;

  return (assignment) => {
    for (let cell = 0; cell < n; cell++) {
      low32[cell] = pixels.packed[assignment[cell]];
    }
    lowCtx.putImageData(low, 0, 0);

    outCtx.clearRect(0, 0, els.output.width, els.output.height);
    outCtx.drawImage(els.outputPixels, 0, 0, grid, grid, 0, 0, els.output.width, els.output.height);
  };
}

/* ------------------------------------------------------------------ */
/* Основний конвеєр                                                   */
/* ------------------------------------------------------------------ */

/**
 * Повний прогін: кроп 1:1 → пікселі сітки → солвер → прогресивне уточнення
 * з перемальовуванням (як live-превʼю в Obamify).
 */
async function podrify(file, grid) {
  const { source, width, height, release } = await decodeImage(file);

  try {
    const crop = centerCropRect(width, height);
    const pixels = sourcePixels(source, crop, grid);
    paintThumbnail(source, crop);

    const solver = createSolver(podroPixels(grid), pixels.rgb, {
      proximity: state.proximity,
      weights: podroWeights(grid),
      seed: SEED,
      iterations: Math.min(grid * grid * ATTEMPTS_PER_PIXEL, TOTAL_ATTEMPTS_CAP),
    });

    const paint = makePainter(pixels, grid);
    paint(solver.assignment);

    return {
      solver,
      paint,
      grid,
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
  if (!state.podro) {
    setStatus('Фото Подро ще не завантажилось — спробуй за секунду.');
    return;
  }

  state.file = file;
  const runId = (state.runId += 1);
  const started = performance.now();

  setBusy(true, 'Готую зображення…');
  await sleep(0);

  try {
    const { solver, paint, grid, cropped: wasCropped } = await podrify(file, state.grid);
    if (runId !== state.runId) return;

    state.hasResult = true;
    els.result.hidden = false;
    els.dropzone.hidden = true;
    els.downloadBtn.disabled = false;
    setBusy(false);

    const tiles = grid * grid;
    const cropped = wasCropped ? ' · обрізано до 1:1 по центру' : '';
    els.resultMeta.textContent =
      `${formatNumber(tiles)} пікселів (${grid}×${grid}) · близькість ${state.proximity}${cropped}`;

    // Прогресивне уточнення: кадр за кадром, як оновлення превʼю в Obamify.
    let slice = Math.max(5000, Math.round(tiles * 8));
    while (!solver.done) {
      if (runId !== state.runId) return;

      const t0 = performance.now();
      solver.advance(slice);
      if (runId !== state.runId) return;
      paint(solver.assignment);
      setStatus(`Уточнюю… ${Math.round(solver.progress * 100)}%`);
      await sleep(0);
      if (runId !== state.runId) return;

      const spent = performance.now() - t0;
      if (spent < SLICE_MS * 0.6) {
        slice = Math.min(3_000_000, Math.round(slice * 1.6));
      } else if (spent > SLICE_MS * 1.6) {
        slice = Math.max(2000, Math.round(slice * 0.6));
      }
    }

    const seconds = ((performance.now() - started) / 1000).toFixed(2);
    setStatus(`Готово за ${seconds} с · сітка ${grid}×${grid} · ${formatNumber(tiles)} пікселів.`);
  } catch (error) {
    if (runId !== state.runId) return;
    console.error(error);
    setBusy(false);
    setStatus(`Не вдалося обробити зображення: ${error.message}. Спробуй інший файл.`);
  }
}

/* ------------------------------------------------------------------ */
/* Події                                                              */
/* ------------------------------------------------------------------ */

const PROXIMITY_HINTS = {
  zero: 'Пікселі летять куди завгодно: виходить чиста мозаїка з твоєї картинки.',
  gentle:
    'Пікселі зсуваються недалеко — фото лишається впізнаваним, але крізь нього проступає Подро.',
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

function selectGrid(grid) {
  if (!Number.isFinite(grid) || grid === state.grid) return;
  state.grid = grid;
  els.gridHint.textContent = GRID_HINTS[grid] ?? '';
  for (const button of els.gridPicker.querySelectorAll('.seg')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.grid) === grid));
  }
  if (state.file) handleFile(state.file);
}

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
  if (!state.hasResult) return;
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

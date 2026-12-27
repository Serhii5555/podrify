import {
  OUTPUT_SIZE,
  centerCropRect,
  createSolver,
  detailWeights,
} from "./podro-core.js";

const PODRO_URL = "./podro.png";
/** Звук на фінальний спалах. Маленький mp3, тягнеться ліниво. */
const PUK_URL = "./sfx/puk.mp3";
/** Що розлітається від рамки, коли кадр став. */
const BURST_EMOJI = ["🔨", "☕", "💩", "☣️", "💨"];
const SEED = 0x9e3779b9;

/**
 * Скільки спроб обміну на піксель і яка стеля — компроміс між якістю та часом.
 * Далі ~1 с пошуку якість уже не помітно росте, а перший кадр показується одразу.
 */
const ATTEMPTS_PER_PIXEL = 1024;
const TOTAL_ATTEMPTS_CAP = 16_000_000;

/**
 * Скільки триває сама перестановка — не «щойно пораховано», а видима анімація:
 * оригінал → перемішування → Подро. Солвер іде за розкладом, тому картинка
 * змінюється весь цей час, а не за перші 200 мс.
 */
const REVEAL_MS = 4400;
/** Скільки стояти на оригіналі, поки око встигає його прочитати. */
const HOLD_ORIGINAL_MS = 420;
/** Скільком мілісекундам роботи віддається один кадр анімації. */
const FRAME_MS = 10;

/**
 * Єдині параметри застосунку: сітка 128×128 (як пресети Obamify) і близькість 22.
 * Налаштувань в інтерфейсі немає — усе фото перетворюється однаково.
 */
const GRID = 128;
const PROXIMITY = 22;

const els = {
  fileInput: document.getElementById("fileInput"),
  dropzone: document.getElementById("dropzone"),
  result: document.getElementById("result"),
  output: document.getElementById("output"),
  outputPixels: document.getElementById("outputPixels"),
  busy: document.getElementById("busy"),
  busyLabel: document.getElementById("busyLabel"),
  status: document.getElementById("status"),
  ring: document.getElementById("ring"),
  burst: document.getElementById("burst"),
  downloadBtn: document.getElementById("downloadBtn"),
  changeBtn: document.getElementById("changeBtn"),
};

const outCtx = els.output.getContext("2d");
const lowCtx = els.outputPixels.getContext("2d", { willReadFrequently: true });

/**
 * У скільки разів збільшувати сітку в канвасі: ціле число, щоб кожен піксель
 * результату ставав рівним квадратом без жодної інтерполяції.
 */
function pixelScale(grid) {
  return Math.max(1, Math.round(OUTPUT_SIZE / grid));
}

const state = {
  file: null,
  podro: null,
  ready: false,
  busy: false,
  hasResult: false,
  /** true, поки солвер доуточнює результат — тоді кнопка завантаження заблокована. */
  refining: false,
  /** Ідентифікатор поточного прогону: старий прогін бачить інший id і зупиняється. */
  runId: 0,
};

const podroPixelsCache = new Map();
const podroWeightsCache = new Map();

/* ------------------------------------------------------------------ */
/* Дрібні утиліти                                                      */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Різкий старт і довге затухання — як і сам солвер: спершу великі перестановки,
 * потім дрібне доуточнення. Крива тримає картинку в русі всю анімацію.
 */
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

const prefersReducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

let pukAudio = null;

/**
 * Розблокування звуку в межах жесту користувача: частина браузерів (iOS Safari)
 * не дає грати аудіо через кілька секунд після кліку, якщо його не «торкнули».
 */
function unlockPuk() {
  try {
    pukAudio ??= new Audio(PUK_URL);
    pukAudio.muted = true;
    const started = pukAudio.play();
    const settle = () => {
      pukAudio.pause();
      pukAudio.currentTime = 0;
      pukAudio.muted = false;
    };
    if (started && typeof started.then === "function") {
      started.then(settle).catch(() => {
        pukAudio.muted = false;
      });
    } else {
      settle();
    }
  } catch {
    /* без звуку результат той самий */
  }
}

/** Один «пук» на фінал. Без звуку — не помилка: браузер міг заблокувати. */
function playPuk() {
  try {
    pukAudio ??= new Audio(PUK_URL);
    pukAudio.muted = false;
    pukAudio.currentTime = 0;
    pukAudio.volume = 0.7;
    const played = pukAudio.play();
    if (played && typeof played.catch === "function") played.catch(() => {});
  } catch {
    /* немає звуку — не привід ламати результат */
  }
}

/**
 * Фінальний акорд: рамка стартує рівно по краях фото, розходиться до країв
 * екрана і там розчиняється. Всередині рамки порожньо, тож фото не накриває.
 */
function celebrate() {
  playPuk();
  if (els.ring) playRingWave();
  playBurst();
}

/**
 * Смайлики вистрибують з фото вгору, на мить завмирають у верхній точці,
 * а тоді всі падають вниз і зникають за нижнім краєм екрана.
 */
/**
 * Смайлики летять убік від фото: основна маса — вправо й вліво від його
 * країв, кілька падають згори. На самому фото вони не з'являються.
 */
function playBurst() {
  const burst = els.burst;
  const photo = els.outputPixels.getBoundingClientRect();
  if (!burst || !photo.width || prefersReducedMotion()) return;

  const viewW = window.innerWidth;
  const viewH = window.innerHeight;

  burst.textContent = "";

  const add = (emoji, x, y, size, keyframes, timing) => {
    const item = document.createElement("span");
    item.className = "burst__item";
    item.textContent = emoji;
    item.style.left = `${x}px`;
    item.style.top = `${y}px`;
    item.style.fontSize = `${size}px`;
    burst.append(item);
    const animation = item.animate(keyframes, { fill: "forwards", ...timing });
    animation.onfinish = () => item.remove();
  };

  // ---- основна маса: вправо й вліво від фото ----
  const sided = 13;

  for (let i = 0; i < sided; i++) {
    const toRight = i % 2 === 0;
    // старт уже зовні фото, щоб жоден не ліг на картинку
    const startX = toRight ? photo.right + 16 : photo.left - 16;
    const startY = photo.top + photo.height * (0.08 + Math.random() * 0.84);
    const room = toRight ? viewW - startX : startX;
    const fly = Math.min(room + 80, 180 + Math.random() * 320) * (toRight ? 1 : -1);
    const lift = (Math.random() - 0.5) * 110;
    const size = 22 + Math.random() * 22;
    const spin = (Math.random() - 0.5) * 300;

    add(
      BURST_EMOJI[i % BURST_EMOJI.length],
      startX,
      startY,
      size,
      [
        {
          transform: "translate(-50%, -50%) scale(0.5) rotate(0deg)",
          opacity: 0,
          easing: "cubic-bezier(0.16, 0.85, 0.3, 1)",
        },
        {
          transform: `translate(calc(-50% + ${fly * 0.28}px), calc(-50% + ${lift * 0.4}px)) scale(1) rotate(${spin * 0.3}deg)`,
          opacity: 1,
          offset: 0.22,
        },
        {
          transform: `translate(calc(-50% + ${fly * 0.78}px), calc(-50% + ${lift}px)) scale(1.04) rotate(${spin}deg)`,
          opacity: 1,
          offset: 0.74,
        },
        {
          transform: `translate(calc(-50% + ${fly}px), calc(-50% + ${lift * 1.1}px)) scale(0.96) rotate(${spin * 1.2}deg)`,
          opacity: 0,
        },
      ],
      { duration: 760 + Math.random() * 320, delay: Math.random() * 200 },
    );
  }

  // ---- кілька штук падають згори, над фото ----
  const falling = 3;

  for (let i = 0; i < falling; i++) {
    const startX = photo.left + photo.width * (0.16 + Math.random() * 0.68);
    const startY = Math.max(12, photo.top - 18);
    const drop = Math.min(viewH - startY - 20, 380 + Math.random() * 260);
    const sway = (Math.random() - 0.5) * 90;
    const size = 20 + Math.random() * 16;
    const spin = (Math.random() - 0.5) * 260;

    add(
      BURST_EMOJI[(sided + i) % BURST_EMOJI.length],
      startX,
      startY,
      size,
      [
        {
          transform: "translate(-50%, -50%) scale(0.6) rotate(0deg)",
          opacity: 0,
          easing: "cubic-bezier(0.4, 0, 0.9, 0.6)",
        },
        {
          transform: `translate(calc(-50% + ${sway * 0.3}px), calc(-50% + ${drop * 0.25}px)) scale(1) rotate(${spin * 0.3}deg)`,
          opacity: 1,
          offset: 0.2,
        },
        {
          transform: `translate(calc(-50% + ${sway}px), calc(-50% + ${drop}px)) scale(0.95) rotate(${spin}deg)`,
          opacity: 0,
        },
      ],
      { duration: 1100 + Math.random() * 320, delay: 120 + Math.random() * 260 },
    );
  }
}

function playRingWave() {
  const ring = els.ring;
  const photo = els.outputPixels.getBoundingClientRect();
  if (!photo.width) return;

  const reduced = prefersReducedMotion();
  const duration = reduced ? 180 : 640;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const viewW = window.innerWidth;
  const viewH = window.innerHeight;

  ring.width = Math.round(viewW * dpr);
  ring.height = Math.round(viewH * dpr);
  const ctx = ring.getContext("2d");
  if (!ctx) return;

  const from = { x: photo.left, y: photo.top, w: photo.width, h: photo.height };
  const to = { x: 0, y: 0, w: viewW, h: viewH };

  if (ring.__wave) cancelAnimationFrame(ring.__wave);
  const startedAt = performance.now();

  const draw = (now) => {
    const t = Math.min(1, (now - startedAt) / duration);
    // smoothstep: рамка спершу видимо відривається від фото, а не рветься одразу
    const grow = t * t * (3 - 2 * t);
    // Летимо на повній яскравості, а на краях гаснемо разом зі слідом.
    const alpha = t < 0.62 ? 1 : 1 - (t - 0.62) / 0.38;

    const x = (from.x + (to.x - from.x) * grow) * dpr;
    const y = (from.y + (to.y - from.y) * grow) * dpr;
    const w = (from.w + (to.w - from.w) * grow) * dpr;
    const h = (from.h + (to.h - from.h) * grow) * dpr;

    ctx.clearRect(0, 0, ring.width, ring.height);
    ctx.globalAlpha = Math.max(0, alpha);

    // Слід: напівпрозора заливка того, що рамка вже пройшла. Внутрішній
    // прямокутник (саме фото) відрізаний правилом evenodd, тож фото чисте.
    const px = from.x * dpr;
    const py = from.y * dpr;
    const pw = from.w * dpr;
    const ph = from.h * dpr;
    if (x < px || y < py || w > pw || h > ph) {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.rect(px, py, pw, ph);
      ctx.fillStyle = "rgba(255, 200, 44, 0.11)";
      ctx.fill("evenodd");
    }

    ctx.strokeStyle = "#ffc82c";
    ctx.lineWidth = Math.max(2, 2 * dpr);
    ctx.shadowColor = "rgba(255, 200, 44, 0.7)";
    ctx.shadowBlur = 16 * dpr;
    ctx.strokeRect(x, y, w, h);

    if (t < 1) {
      ring.__wave = requestAnimationFrame(draw);
    } else {
      ctx.clearRect(0, 0, ring.width, ring.height);
      ring.__wave = 0;
    }
  };

  ring.__wave = requestAnimationFrame(draw);
}

function setStatus(text) {
  els.status.textContent = text;
}

function setBusy(isBusy, label) {
  state.busy = isBusy;
  els.busy.hidden = !isBusy;
  if (label) els.busyLabel.textContent = label;
  els.changeBtn.disabled = isBusy || !state.ready;
  els.downloadBtn.disabled =
    isBusy || state.refining || !state.ready || !state.hasResult;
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
  const canvas = document.createElement("canvas");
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
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () =>
      reject(new Error("podro.png не знайдено у корені сайту"));
    img.src = PODRO_URL;
  });
}

/**
 * Декодує файл у джерело для canvas.
 * @returns {Promise<{source: CanvasImageSource, width: number, height: number, release: () => void}>}
 */
async function decodeImage(file) {
  // 1. Найшвидший шлях: декодування поза головним потоком.
  if (typeof createImageBitmap === "function") {
    const attempts = [{ imageOrientation: "from-image" }, undefined];
    for (const options of attempts) {
      try {
        const bitmap = await withTimeout(
          createImageBitmap(file, options),
          8000,
          "createImageBitmap не відповів",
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
  img.decoding = "async";

  try {
    const loaded = new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () =>
        reject(new Error("браузер не зміг прочитати файл як зображення"));
    });
    img.src = url;
    await withTimeout(
      loaded,
      20000,
      "декодування зображення триває надто довго",
    );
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
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#000";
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
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, grid, grid);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    source,
    crop.sx,
    crop.sy,
    crop.size,
    crop.size,
    0,
    0,
    grid,
    grid,
  );

  const imageData = ctx.getImageData(0, 0, grid, grid);
  return {
    rgb: extractRgb(imageData.data, grid * grid),
    packed: new Uint32Array(imageData.data.buffer.slice(0)),
  };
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
    outCtx.drawImage(
      els.outputPixels,
      0,
      0,
      grid,
      grid,
      0,
      0,
      els.output.width,
      els.output.height,
    );
  };
}

/* ------------------------------------------------------------------ */
/* Основний конвеєр                                                   */
/* ------------------------------------------------------------------ */

/**
 * Повний прогін: кроп 1:1 → пікселі сітки → солвер → прогресивне уточнення
 * з перемальовуванням (як live-превʼю в Obamify).
 */
async function podrify(file) {
  const grid = GRID;
  const { source, width, height, release } = await decodeImage(file);

  try {
    const crop = centerCropRect(width, height);
    const pixels = sourcePixels(source, crop, grid);

    const solver = createSolver(podroPixels(grid), pixels.rgb, {
      proximity: PROXIMITY,
      weights: podroWeights(grid),
      seed: SEED,
      iterations: Math.min(
        grid * grid * ATTEMPTS_PER_PIXEL,
        TOTAL_ATTEMPTS_CAP,
      ),
    });

    const paint = makePainter(pixels, grid);
    paint(solver.assignment);

    // Той самий кадр без перестановки: клітинка i = піксель i. Це «до».
    const identity = new Int32Array(grid * grid);
    for (let i = 0; i < identity.length; i++) identity[i] = i;

    return {
      solver,
      paint,
      identity,
      grid,
    };
  } finally {
    release();
  }
}

/**
 * Показує перетворення, а не лише результат: спершу оригінал на мить, далі
 * сітка сходиться до Подро за {@link REVEAL_MS}. Солвер не виконує весь бюджет
 * одразу — кожен кадр він доробляє рівно стільки, скільки вимагає крива, тому
 * картинка помітно змінюється всю анімацію, а не за перші 200 мс.
 */
function playReveal(solver, paint, identity, runId) {
  const reduced = prefersReducedMotion();
  const revealMs = reduced ? 500 : REVEAL_MS;
  const holdOriginal = reduced ? 0 : HOLD_ORIGINAL_MS;

  return new Promise((resolve) => {
    const tileCount = identity.length;
    let chunk = Math.max(4000, Math.round(tileCount * 4));

    paint(identity);
    setStatus("Розкладаю сітку 128×128…");

    const run = async () => {
      if (holdOriginal > 0) await sleep(holdOriginal);
      if (runId !== state.runId) return resolve();

      setStatus("Перемішую пікселі…");
      const startedAt = performance.now();
      const frame = () => {
        if (runId !== state.runId) return resolve();

        const elapsed = performance.now() - startedAt;
        const target = easeOutCubic(Math.min(1, elapsed / revealMs));

        const frameStart = performance.now();
        while (
          !solver.done &&
          solver.progress < target &&
          performance.now() - frameStart < FRAME_MS
        ) {
          solver.advance(chunk);
        }

        // Тримаємо розмір порції так, щоб кадр у кадр потрапляти в криву.
        if (solver.progress < target) {
          chunk = Math.min(2_000_000, Math.round(chunk * 1.4));
        } else {
          chunk = Math.max(1000, Math.round(chunk * 0.7));
        }

        paint(solver.assignment);

        if (solver.done) return resolve();
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    };

    run();
  });
}

/* ------------------------------------------------------------------ */
/* Обробка файлу                                                      */
/* ------------------------------------------------------------------ */

async function handleFile(file) {
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    setStatus(
      `«${file.name || "файл"}» не схоже на зображення. Обери PNG, JPG або WebP.`,
    );
    return;
  }
  if (!state.podro) {
    setStatus("Фото Подро ще не завантажилось — спробуй за секунду.");
    return;
  }

  state.file = file;
  const runId = (state.runId += 1);

  unlockPuk();
  setBusy(true, "Готую зображення…");
  await sleep(0);

  try {
    const { solver, paint, identity, grid } = await podrify(file);
    if (runId !== state.runId) return;

    state.hasResult = true;
    state.refining = true;
    els.result.hidden = false;
    els.dropzone.hidden = true;
    document.body.classList.add("has-result");
    paint(solver.assignment);

    setBusy(false);
    els.result.focus({ preventScroll: true });

    await playReveal(solver, paint, identity, runId);
    if (runId !== state.runId) return;

    celebrate();

    state.refining = false;
    els.downloadBtn.disabled = false;
    setStatus("Готово");
  } catch (error) {
    if (runId !== state.runId) return;
    console.error(error);
    state.refining = false;
    setBusy(false);
    setStatus(
      `Не вдалося обробити зображення: ${error.message}. Спробуй інший файл.`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Події                                                              */
/* ------------------------------------------------------------------ */

els.fileInput.addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  handleFile(file);
});

els.changeBtn.addEventListener("click", () => els.fileInput.click());

els.dropzone.addEventListener("click", () => els.fileInput.click());

els.downloadBtn.addEventListener("click", () => {
  if (!state.hasResult) return;
  const name = `podrified-${GRID}x${GRID}.png`;
  const finish = (url) => {
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    if (url.startsWith("blob:"))
      setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  if (els.output.toBlob) {
    els.output.toBlob((blob) => {
      if (!blob) {
        setStatus("Браузер не зміг зберегти PNG. Спробуй інший браузер.");
        return;
      }
      finish(URL.createObjectURL(blob));
    }, "image/png");
  } else {
    finish(els.output.toDataURL("image/png"));
  }
});

// Drag & drop на всю сторінку — щоб файл нікуди не «відкривався».
let dragDepth = 0;
window.addEventListener("dragenter", (event) => {
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  dragDepth += 1;
  els.dropzone.classList.add("is-drag");
});

window.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
});

window.addEventListener("dragleave", (event) => {
  if (!event.dataTransfer?.types?.includes("Files")) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropzone.classList.remove("is-drag");
});

window.addEventListener("drop", (event) => {
  if (!event.dataTransfer?.files?.length) return;
  event.preventDefault();
  dragDepth = 0;
  els.dropzone.classList.remove("is-drag");
  handleFile(event.dataTransfer.files[0]);
});

window.addEventListener("paste", (event) => {
  const items = Array.from(event.clipboardData?.items ?? []);
  const imageItem = items.find(
    (item) => item.kind === "file" && item.type.startsWith("image/"),
  );
  if (!imageItem) return;
  event.preventDefault();
  handleFile(imageItem.getAsFile());
});

/* ------------------------------------------------------------------ */
/* Старт                                                              */
/* ------------------------------------------------------------------ */

async function start() {

  try {
    state.podro = await withTimeout(
      loadPodro(),
      15000,
      "podro.png не встиг завантажитись",
    );
    state.ready = true;
    els.changeBtn.disabled = false;
    setStatus("перетвори на подро");
  } catch (error) {
    console.error(error);
    setStatus(
      "Не вдалося завантажити podro.png. Переконайся, що файл лежить у корені сайту.",
    );
  }
}

start();

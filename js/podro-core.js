/**
 * Podrify core — перетворює будь-яке 1:1 зображення на Подро.
 *
 * Задача та сама, що в Obamify (github.com/Spu7Nix/obamify): знайти перестановку
 * тайлів вхідного фото (кожен тайл використовується рівно один раз), яка
 * мінімізує суму
 *
 *     weight[клітинка] · (Δr² + Δg² + Δb²) + (простір² · proximity)²
 *
 * де `простір²` — квадрат відстані (у клітинках) між початковою позицією тайла та
 * клітинкою, куди він потрапив, а `proximity` — «важливість близькості»: чим вона
 * більша, тим менше алгоритм «розкидує» пікселі й тим ближчим до оригіналу
 * лишається результат. Простір входить у квадраті ще раз через `(…)²`, як в
 * оригіналі, — тому далекі переміщення караються дуже різко.
 *
 * Модуль не залежить від DOM, тому його можна тестувати в Node.
 */

/** Розмір результату в пікселях (квадрат). */
export const OUTPUT_SIZE = 1024;

/** Варіанти щільності сітки. Усі діляться на OUTPUT_SIZE без остачі. */
export const GRID_CHOICES = [32, 64, 128, 256];

/** «Важливість близькості» за замовчуванням — як у Obamify (13). */
export const DEFAULT_PROXIMITY = 13;

/** Максимальна вага важливості клітинки (білий у масці). */
export const MAX_WEIGHT = 255;

/** Скільки біт на канал використовується для побудови ключа сортування. */
const HILBERT_BITS = 6;

/**
 * Прямокутник центрального квадратного кропу зображення розміром w×h.
 * Захоплює максимум контенту, відрізаючи рівні поля з боків.
 *
 * @param {number} width
 * @param {number} height
 * @returns {{sx: number, sy: number, size: number}}
 */
export function centerCropRect(width, height) {
  if (!(width > 0) || !(height > 0)) {
    throw new Error('Розміри зображення мають бути додатними');
  }
  const size = Math.min(width, height);
  return {
    sx: Math.floor((width - size) / 2),
    sy: Math.floor((height - size) / 2),
    size,
  };
}

/** Детермінований ГПВЧ (mulberry32) — щоб результат був повторюваним. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Індекс точки на 3D-кривій Гільберта (алгоритм Джона Скіллінга
 * «Programming the Hilbert curve», 2004).
 *
 * Крива зберігає локальність: близькі індекси — близькі кольори. Використовується
 * для стартової перестановки, коли близькість не важлива (proximity ≈ 0).
 *
 * @param {number} x координата в [0, 2^bits)
 * @param {number} y координата в [0, 2^bits)
 * @param {number} z координата в [0, 2^bits)
 * @param {number} bits кількість біт на вісь
 * @returns {number} індекс у [0, 2^(3*bits))
 */
export function hilbertIndex3d(x, y, z, bits) {
  const c0 = [x, y, z];
  const limit = 1 << bits;

  for (let i = 0; i < 3; i++) {
    if (!(c0[i] >= 0 && c0[i] < limit)) {
      throw new RangeError('Координата поза діапазоном кривої Гільберта');
    }
  }

  // 1. Зворотне розкручування (inverse undo).
  let q = limit >> 1;
  while (q > 1) {
    const mask = q - 1;
    for (let i = 0; i < 3; i++) {
      if (c0[i] & q) {
        c0[0] ^= mask;
      } else {
        const t = (c0[0] ^ c0[i]) & mask;
        c0[0] ^= t;
        c0[i] ^= t;
      }
    }
    q >>= 1;
  }

  // 2. Gray-кодування.
  for (let i = 1; i < 3; i++) c0[i] ^= c0[i - 1];

  let t = 0;
  q = limit >> 1;
  while (q > 1) {
    if (c0[2] & q) t ^= q - 1;
    q >>= 1;
  }
  for (let i = 0; i < 3; i++) c0[i] ^= t;

  // 3. Чергування бітів: молодший біт — остання вісь.
  let h = 0;
  for (let b = bits - 1; b >= 0; b--) {
    h = ((h << 1) | ((c0[0] >> b) & 1)) >>> 0;
    h = ((h << 1) | ((c0[1] >> b) & 1)) >>> 0;
    h = ((h << 1) | ((c0[2] >> b) & 1)) >>> 0;
  }
  return h >>> 0;
}

/**
 * Готує пласкі масиви каналів: швидше й компактніше, ніж працювати з RGB-трійками.
 * @param {Uint8Array|Uint8ClampedArray} rgb
 * @param {number} n
 */
function splitChannels(rgb, n) {
  const r = new Uint8Array(n);
  const g = new Uint8Array(n);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    r[i] = rgb[i * 3];
    g[i] = rgb[i * 3 + 1];
    b[i] = rgb[i * 3 + 2];
  }
  return { r, g, b };
}

/** Стартова перестановка за кольором (крива Гільберта + парні обміни). */
function colorStart(targetRgb, sourceRgb, n) {
  const targetKeys = new Float64Array(n);
  const sourceKeys = new Float64Array(n);
  const levels = (1 << HILBERT_BITS) - 1;
  const key = (rgb, i) => {
    const q = (v) => Math.round((v / 255) * levels);
    return hilbertIndex3d(
      q(rgb[i * 3]),
      q(rgb[i * 3 + 1]),
      q(rgb[i * 3 + 2]),
      HILBERT_BITS,
    );
  };
  for (let i = 0; i < n; i++) {
    targetKeys[i] = key(targetRgb, i);
    sourceKeys[i] = key(sourceRgb, i);
  }

  const targetOrder = new Uint32Array(n);
  const sourceOrder = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    targetOrder[i] = i;
    sourceOrder[i] = i;
  }
  targetOrder.sort((a, b) => targetKeys[a] - targetKeys[b]);
  sourceOrder.sort((a, b) => sourceKeys[a] - sourceKeys[b]);

  const assignment = new Uint32Array(n);
  for (let r = 0; r < n; r++) assignment[targetOrder[r]] = sourceOrder[r];
  return assignment;
}

/**
 * Створює солвер, який шукає перестановку «клітинка Подро → піксель вхідного фото».
 *
 * Одиниця перестановки — один піксель робочої сітки (як у Obamify: результат
 * за розміром дорівнює сітці, напр. 128×128), а не блок пікселів.
 *
 * Солвер інкрементальний: `advance()` доробляє частину обмінів і повертає
 * керування, тому UI може малювати проміжний результат (як live-превʼю).
 *
 * @param {Uint8Array|Uint8ClampedArray} targetRgb середні кольори клітинок Подро (3*n)
 * @param {Uint8Array|Uint8ClampedArray} sourceRgb кольори пікселів вхідного фото (3*n)
 * @param {{
 *   proximity?: number,
 *   weights?: Uint8Array|null,
 *   seed?: number,
 *   iterations?: number,
 *   passes?: number,
 * }} [options]
 */
export function createSolver(targetRgb, sourceRgb, options = {}) {
  const n = Math.floor(targetRgb.length / 3);
  if (n === 0) throw new Error('Порожні вхідні дані');
  if (sourceRgb.length !== targetRgb.length) {
    throw new Error('Кількість пікселів у картинках має збігатися');
  }

  const grid = Math.round(Math.sqrt(n));
  if (grid * grid !== n) {
    throw new Error('Кількість пікселів має бути квадратом цілого числа');
  }

  const proximity = Math.max(0, Math.min(255, Math.round(options.proximity ?? DEFAULT_PROXIMITY)));
  const seed = options.seed ?? 0x9e3779b9;
  const weights = options.weights ?? null;
  if (weights && weights.length !== n) {
    throw new Error('Маска важливості має збігатися за розміром із сіткою');
  }

  const target = splitChannels(targetRgb, n);
  const source = splitChannels(sourceRgb, n);
  const rand = mulberry32(seed);

  /** Цільова функція для конкретної пари «клітинка ← піксель». */
  const cost = (cell, tile) => {
    const dr = target.r[cell] - source.r[tile];
    const dg = target.g[cell] - source.g[tile];
    const db = target.b[cell] - source.b[tile];
    const color = dr * dr + dg * dg + db * db;

    let spatial = 0;
    if (proximity > 0) {
      const dx = (cell % grid) - (tile % grid);
      const dy = ((cell / grid) | 0) - ((tile / grid) | 0);
      spatial = (dx * dx + dy * dy) * proximity;
    }
    return (weights ? weights[cell] : MAX_WEIGHT) * color + spatial * spatial;
  };

  const costOf = (assignment) => {
    let total = 0;
    for (let i = 0; i < n; i++) total += cost(i, assignment[i]);
    return total;
  };

  // Стартова перестановка: дешевша з двох — «кожен піксель на своєму місці»
  // чи «максимально схожий колір».
  const identity = new Uint32Array(n);
  for (let i = 0; i < n; i++) identity[i] = i;
  const ranked = colorStart(targetRgb, sourceRgb, n);
  const assignment =
    costOf(identity) <= costOf(ranked) ? Uint32Array.from(identity) : ranked;

  const errors = new Float64Array(n);
  for (let i = 0; i < n; i++) errors[i] = cost(i, assignment[i]);

  // Бюджет обмінів і розклад радіуса: спочатку великі переміщення, потім
  // дрібне доведення (як max_dist у Obamify, що повзе від розміру сітки до 2).
  const totalAttempts = Math.max(
    1,
    Math.round(options.iterations ?? n * (options.passes ?? 512)),
  );
  const stageCount = Math.max(1, Math.min(12, Math.round(Math.log2(grid))));
  const perStage = Math.max(1, Math.round(totalAttempts / stageCount));
  const radii = [];
  let radius = grid;
  for (let i = 0; i < stageCount; i++) {
    radii.push(radius);
    radius = Math.max(2, Math.floor(radius * 0.62));
  }

  let stageIndex = 0;
  let stageUsed = 0;
  let attemptsDone = 0;

  const trySwap = () => {
    const r = radii[stageIndex];
    const a = (rand() * n) | 0;
    const ax = a % grid;
    const ay = (a / grid) | 0;

    let bx = ax + ((rand() * 2 - 1) * r) | 0;
    let by = ay + ((rand() * 2 - 1) * r) | 0;
    if (bx < 0) bx = 0;
    else if (bx >= grid) bx = grid - 1;
    if (by < 0) by = 0;
    else if (by >= grid) by = grid - 1;

    const b = by * grid + bx;
    if (a === b) return;

    const sa = assignment[a];
    const sb = assignment[b];
    const aOnB = cost(b, sa);
    const bOnA = cost(a, sb);
    if (aOnB + bOnA < errors[a] + errors[b]) {
      assignment[a] = sb;
      assignment[b] = sa;
      errors[a] = bOnA;
      errors[b] = aOnB;
    }
  };

  return {
    grid,
    assignment,

    /** Частка виконаного бюджету обмінів, 0..1. */
    get progress() {
      return Math.min(1, attemptsDone / totalAttempts);
    },

    get done() {
      return stageIndex >= stageCount;
    },

    /** Поточна сумарна вартість (для тестів і діагностики). */
    get cost() {
      let total = 0;
      for (let i = 0; i < n; i++) total += errors[i];
      return total;
    },

    /**
     * Робить до `attempts` спроб обміну.
     * @param {number} [attempts]
     * @returns {boolean} чи солвер завершив роботу
     */
    advance(attempts = Infinity) {
      let left = attempts;
      while (left > 0 && stageIndex < stageCount) {
        const budget = Math.min(left, perStage - stageUsed);
        for (let k = 0; k < budget; k++) {
          trySwap();
          attemptsDone += 1;
        }
        left -= budget;
        stageUsed += budget;
        if (stageUsed >= perStage) {
          stageIndex += 1;
          stageUsed = 0;
        }
      }
      return stageIndex >= stageCount;
    },
  };
}

/**
 * Шукає перестановку «клітинка Подро → піксель вхідного фото» до кінця бюджету.
 * Тонка обгортка над {@link createSolver} для тестів і простого використання.
 *
 * @returns {Uint32Array} assignment[cell] = індекс пікселя вхідного фото
 */
export function assignTiles(targetRgb, sourceRgb, options = {}) {
  const solver = createSolver(targetRgb, sourceRgb, options);
  solver.advance();
  return solver.assignment;
}

/** Сумарна вартість перестановки за тією ж цільовою функцією (для тестів/діагностики). */
export function totalCostOf(targetRgb, sourceRgb, assignment, options = {}) {
  const n = Math.floor(targetRgb.length / 3);
  const grid = Math.round(Math.sqrt(n));
  const proximity = Math.max(0, Math.min(255, Math.round(options.proximity ?? DEFAULT_PROXIMITY)));
  const weights = options.weights ?? null;
  if (assignment.length !== n) throw new Error('Перестановка не відповідає сітці');
  let total = 0;
  for (let cell = 0; cell < n; cell++) {
    const tile = assignment[cell];
    const dr = targetRgb[cell * 3] - sourceRgb[tile * 3];
    const dg = targetRgb[cell * 3 + 1] - sourceRgb[tile * 3 + 1];
    const db = targetRgb[cell * 3 + 2] - sourceRgb[tile * 3 + 2];
    const color = dr * dr + dg * dg + db * db;
    const dx = (cell % grid) - (tile % grid);
    const dy = ((cell / grid) | 0) - ((tile / grid) | 0);
    const spatial = (dx * dx + dy * dy) * proximity;
    total += (weights ? weights[cell] : MAX_WEIGHT) * color + spatial * spatial;
  }
  return total;
}

/**
 * Повна перевірка, що assignment — справжня перестановка (кожен тайл рівно раз).
 * @param {Uint32Array} assignment
 * @returns {boolean}
 */
export function isPermutation(assignment) {
  const seen = new Uint8Array(assignment.length);
  for (let i = 0; i < assignment.length; i++) {
    const v = assignment[i];
    if (v >= assignment.length || seen[v]) return false;
    seen[v] = 1;
  }
  return true;
}

/**
 * Рахує маску важливості клітинок із самого зображення-цілі: клітинки з
 * деталями (очі, контури, рот) отримують більшу вагу, пласкі — меншу.
 * Це аналог weights.png в Obamify, тільки визначається автоматично.
 *
 * @param {Uint8Array|Uint8ClampedArray} rgb середні кольори клітинок (3*n)
 * @param {number} grid довжина сторони сітки
 * @param {number} [strength] наскільки сильно підсилювати деталі (0 — рівномірно)
 * @returns {Uint8Array}
 */
export function detailWeights(rgb, grid, strength = 2.5) {
  const n = grid * grid;
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    lum[i] = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
  }

  const grad = new Float32Array(n);
  let maxGrad = 0;
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) {
      const i = y * grid + x;
      const right = lum[y * grid + Math.min(grid - 1, x + 1)];
      const down = lum[Math.min(grid - 1, y + 1) * grid + x];
      const g = Math.abs(right - lum[i]) + Math.abs(down - lum[i]);
      grad[i] = g;
      if (g > maxGrad) maxGrad = g;
    }
  }

  const weights = new Uint8Array(n);
  if (maxGrad <= 0 || strength <= 0) {
    weights.fill(MAX_WEIGHT);
    return weights;
  }
  for (let i = 0; i < n; i++) {
    const t = Math.min(1, grad[i] / (maxGrad * 0.35));
    const value = (1 + strength * t) / (1 + strength);
    weights[i] = Math.max(8, Math.round(MAX_WEIGHT * value));
  }
  return weights;
}

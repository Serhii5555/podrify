import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OUTPUT_SIZE,
  GRID_CHOICES,
  centerCropRect,
  hilbertIndex3d,
  assignTiles,
  createSolver,
  isPermutation,
  mulberry32,
  totalCostOf,
  detailWeights,
  MAX_WEIGHT,
  DEFAULT_PROXIMITY,
} from '../js/podro-core.js';

test('centerCropRect: квадрат не обрізається', () => {
  assert.deepEqual(centerCropRect(500, 500), { sx: 0, sy: 0, size: 500 });
});

test('centerCropRect: широке фото ріжеться по центру', () => {
  const r = centerCropRect(1920, 1080);
  assert.deepEqual(r, { sx: 420, sy: 0, size: 1080 });
  assert.equal(r.sx * 2 + r.size, 1920);
  assert.equal(r.sy * 2 + r.size, 1080);
});

test('centerCropRect: високе фото ріжеться по центру', () => {
  const r = centerCropRect(1080, 1920);
  assert.deepEqual(r, { sx: 0, sy: 420, size: 1080 });
  assert.equal(r.sx * 2 + r.size, 1080);
  assert.equal(r.sy * 2 + r.size, 1920);
});

test('centerCropRect: непарні розміри обрізаються майже симетрично', () => {
  const r = centerCropRect(101, 50);
  assert.equal(r.size, 50);
  assert.equal(r.sx, 25);
  // Залишок в 1 px іде в один бік — кроп усе одно максимально по центру.
  assert.equal(r.sx * 2 + r.size, 100);
  assert.ok(Math.abs(r.sx - (101 - r.size) / 2) <= 1);
});

test('centerCropRect: відхиляє нульові розміри', () => {
  assert.throws(() => centerCropRect(0, 10));
  assert.throws(() => centerCropRect(10, -1));
});

test('крива Гільберта: бієкція на кубі 8×8×8', () => {
  const bits = 3;
  const limit = 1 << bits;
  const seen = new Set();
  for (let x = 0; x < limit; x++) {
    for (let y = 0; y < limit; y++) {
      for (let z = 0; z < limit; z++) {
        const h = hilbertIndex3d(x, y, z, bits);
        assert.ok(h >= 0 && h < limit ** 3, `індекс поза межами: ${h}`);
        assert.ok(!seen.has(h), `індекс повторюється: ${h}`);
        seen.add(h);
      }
    }
  }
  assert.equal(seen.size, limit ** 3);
});

test('крива Гільберта: сусідні індекси — сусідні точки', () => {
  const bits = 3;
  const limit = 1 << bits;
  const coords = [];
  for (let x = 0; x < limit; x++) {
    for (let y = 0; y < limit; y++) {
      for (let z = 0; z < limit; z++) {
        coords[hilbertIndex3d(x, y, z, bits)] = [x, y, z];
      }
    }
  }
  for (let h = 0; h < coords.length - 1; h++) {
    const a = coords[h];
    const b = coords[h + 1];
    const manhattan =
      Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
    assert.equal(manhattan, 1, `розрив кривої на індексі ${h}`);
  }
});

test('крива Гільберта: крайні точки', () => {
  const bits = 6;
  const max = (1 << bits) - 1;
  assert.equal(hilbertIndex3d(0, 0, 0, bits), 0);
  assert.equal(hilbertIndex3d(max, 0, 0, bits), (max + 1) ** 3 - 1);
  assert.ok(hilbertIndex3d(0, 0, 0, bits) < hilbertIndex3d(1, 0, 0, bits));
});

test('сітки діляться на OUTPUT_SIZE без остачі', () => {
  for (const grid of GRID_CHOICES) {
    assert.equal(OUTPUT_SIZE % grid, 0, `сітка ${grid} не ділить ${OUTPUT_SIZE}`);
  }
  assert.ok(GRID_CHOICES.length >= 3);
});

test('assignTiles: результат — перестановка', () => {
  const n = 64;
  const rand = mulberry32(7);
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (rand() * 256) | 0;
    source[i] = (rand() * 256) | 0;
  }
  const assignment = assignTiles(target, source, { iterations: 2000 });
  assert.equal(assignment.length, n);
  assert.ok(isPermutation(assignment));
});

test('assignTiles: однакові картинки відтворюються точно', () => {
  const n = 256;
  const rand = mulberry32(11);
  const target = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < target.length; i++) target[i] = (rand() * 256) | 0;
  const assignment = assignTiles(target, target, { iterations: 5000, proximity: 0 });
  assert.ok(isPermutation(assignment));
  for (let i = 0; i < n; i++) {
    const src = assignment[i];
    assert.deepEqual(
      [target[i * 3], target[i * 3 + 1], target[i * 3 + 2]],
      [target[src * 3], target[src * 3 + 1], target[src * 3 + 2]],
      `колір клітинки ${i} не збігся`,
    );
  }
});

test('assignTiles: перестановка кольорів відтворюється точно', () => {
  // Ціль — це та ж палітра, лише в іншому порядку: бієкція зобовʼязана її відтворити.
  const n = 100;
  const rand = mulberry32(3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n; i++) {
    source[i * 3] = (rand() * 256) | 0;
    source[i * 3 + 1] = ((i * 2) % 256) | 0;
    source[i * 3 + 2] = ((i * 5 + 40) % 256) | 0;
  }
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = (rand() * (i + 1)) | 0;
    [order[i], order[j]] = [order[j], order[i]];
  }
  const target = new Uint8ClampedArray(n * 3);
  order.forEach((srcIdx, pos) => {
    target[pos * 3] = source[srcIdx * 3];
    target[pos * 3 + 1] = source[srcIdx * 3 + 1];
    target[pos * 3 + 2] = source[srcIdx * 3 + 2];
  });

  const assignment = assignTiles(target, source, { iterations: 20000, proximity: 0 });
  assert.ok(isPermutation(assignment));
  for (let i = 0; i < n; i++) {
    const src = assignment[i];
    assert.deepEqual(
      [target[i * 3], target[i * 3 + 1], target[i * 3 + 2]],
      [source[src * 3], source[src * 3 + 1], source[src * 3 + 2]],
    );
  }
});

test('assignTiles: однокольорова картинка дає однокольоровий результат', () => {
  const n = 100;
  const target = new Uint8ClampedArray(n * 3).fill(0);
  const source = new Uint8ClampedArray(n * 3).fill(0);
  for (let i = 0; i < n; i++) {
    source[i * 3] = 200;
    source[i * 3 + 1] = 30;
    source[i * 3 + 2] = 90;
    target[i * 3] = 200;
    target[i * 3 + 1] = 30;
    target[i * 3 + 2] = 90;
  }
  const assignment = assignTiles(target, source, { iterations: 100 });
  assert.ok(isPermutation(assignment));
});

test('assignTiles: стабільний результат для однакового seed', () => {
  const n = 121;
  const rand = mulberry32(5);
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (rand() * 256) | 0;
    source[i] = (rand() * 256) | 0;
  }
  const a = assignTiles(target, source, { seed: 42, iterations: 3000 });
  const b = assignTiles(target, source, { seed: 42, iterations: 3000 });
  assert.deepEqual(Array.from(a), Array.from(b));
});

test('assignTiles: за замовчуванням proximity як в Obamify', () => {
  assert.equal(DEFAULT_PROXIMITY, 13);
});

test('assignTiles: однакові картинки з великою близькістю лишаються на місці', () => {
  const grid = 8;
  const n = grid * grid;
  const rand = mulberry32(21);
  const target = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < target.length; i++) target[i] = (rand() * 256) | 0;
  const assignment = assignTiles(target, target, { proximity: DEFAULT_PROXIMITY });
  assert.ok(isPermutation(assignment));
  for (let i = 0; i < n; i++) {
    assert.equal(assignment[i], i, `тайл ${i} зсунувся без потреби`);
  }
});

test('assignTiles: чим більша близькість, тим менше зсувів', () => {
  const grid = 16;
  const n = grid * grid;
  const rand = mulberry32(33);
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (rand() * 256) | 0;
    source[i] = (rand() * 256) | 0;
  }
  const meanShift = (assignment) => {
    let sum = 0;
    for (let cell = 0; cell < n; cell++) {
      const dx = (cell % grid) - (assignment[cell] % grid);
      const dy = ((cell / grid) | 0) - ((assignment[cell] / grid) | 0);
      sum += Math.hypot(dx, dy);
    }
    return sum / n;
  };

  const mosaic = assignTiles(target, source, { proximity: 0, seed: 5 });
  const gentle = assignTiles(target, source, { proximity: 6, seed: 5 });
  const strict = assignTiles(target, source, { proximity: 20, seed: 5 });

  assert.ok(isPermutation(mosaic) && isPermutation(gentle) && isPermutation(strict));
  assert.ok(meanShift(mosaic) > meanShift(gentle), 'proximity 6 має бути ближче до оригіналу');
  assert.ok(meanShift(gentle) > meanShift(strict), 'proximity 20 має бути ще ближче');
});

test('assignTiles: оптимізація справді зменшує цільову функцію', () => {
  const grid = 16;
  const n = grid * grid;
  const rand = mulberry32(77);
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (rand() * 256) | 0;
    source[i] = (rand() * 256) | 0;
  }
  const identity = new Uint32Array(n);
  for (let i = 0; i < n; i++) identity[i] = i;

  for (const proximity of [0, 13, 40]) {
    const assignment = assignTiles(target, source, { proximity, seed: 9 });
    const vsIdentity = totalCostOf(target, source, identity, { proximity });
    assert.ok(
      totalCostOf(target, source, assignment, { proximity }) <= vsIdentity,
      `proximity ${proximity}: результат гірший за «нічого не робити»`,
    );
  }
});

test('assignTiles: маска важливості зсуває пріоритети', () => {
  const grid = 8;
  const n = grid * grid;
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (i * 37) % 256;
    source[i] = (i * 11) % 256;
  }
  const weights = new Uint8Array(n).fill(MAX_WEIGHT);
  weights[0] = 255;
  for (let i = 1; i < n; i++) weights[i] = 1;

  const assignment = assignTiles(target, source, { proximity: 4, weights, seed: 3 });
  assert.ok(isPermutation(assignment));

  const weighted = totalCostOf(target, source, assignment, { proximity: 4, weights });
  const identity = new Uint32Array(n);
  for (let i = 0; i < n; i++) identity[i] = i;
  assert.ok(weighted <= totalCostOf(target, source, identity, { proximity: 4, weights }));
});

test('assignTiles: відхиляє маску не того розміру', () => {
  const target = new Uint8ClampedArray(48);
  assert.throws(() => assignTiles(target, target, { weights: new Uint8Array(5) }));
});

test('assignTiles: відхиляє сітку, що не є квадратом', () => {
  assert.throws(() => assignTiles(new Uint8ClampedArray(30), new Uint8ClampedArray(30)));
});

test('detailWeights: плоске зображення — рівномірна маска', () => {
  const grid = 8;
  const n = grid * grid;
  const flat = new Uint8ClampedArray(n * 3).fill(120);
  const weights = detailWeights(flat, grid);
  assert.equal(weights.length, n);
  assert.ok(weights.every((w) => w === MAX_WEIGHT));
});

test('detailWeights: контрастні клітинки важливіші за пласкі', () => {
  const grid = 8;
  const n = grid * grid;
  const rgb = new Uint8ClampedArray(n * 3).fill(120);
  // шахівниця в лівому верхньому куті — там має бути більша вага
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (y * grid + x) * 3;
      const v = (x + y) % 2 === 0 ? 255 : 0;
      rgb[i] = rgb[i + 1] = rgb[i + 2] = v;
    }
  }
  const weights = detailWeights(rgb, grid);
  assert.equal(weights.length, n);
  for (const w of weights) {
    assert.ok(w >= 8 && w <= MAX_WEIGHT, `вага ${w} поза діапазоном`);
  }
  assert.ok(weights[0] > weights[n - 1], 'контрастний кут має важити більше за плаский');
});

test('createSolver: інкрементальний прогін дає той самий результат', () => {
  const grid = 16;
  const n = grid * grid;
  const rand = mulberry32(101);
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (rand() * 256) | 0;
    source[i] = (rand() * 256) | 0;
  }
  const options = { proximity: 13, seed: 4, passes: 64 };
  const once = Array.from(assignTiles(target, source, options));

  const solver = createSolver(target, source, options);
  let slices = 0;
  while (!solver.advance(1234)) slices += 1;
  assert.ok(slices > 1, 'солвер мав завершитись за кілька викликів');
  assert.deepEqual(Array.from(solver.assignment), once);
  assert.equal(solver.progress, 1);
  assert.ok(solver.done);
});

test('createSolver: прогрес росте, вартість не росте', () => {
  const grid = 16;
  const n = grid * grid;
  const rand = mulberry32(202);
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (rand() * 256) | 0;
    source[i] = (rand() * 256) | 0;
  }
  const solver = createSolver(target, source, { proximity: 10, passes: 64 });
  let progress = solver.progress;
  let cost = solver.cost;
  while (!solver.advance(500)) {
    assert.ok(solver.progress >= progress, 'прогрес не має відкочуватись');
    assert.ok(solver.cost <= cost + 1e-6, 'вартість не має зростати');
    progress = solver.progress;
    cost = solver.cost;
  }
  assert.ok(solver.cost < cost + 1e-6);
  assert.ok(isPermutation(solver.assignment), 'перестановка ламається під час уточнення');
});

test('createSolver: невелика сітка — це справжня по-піксельна перестановка', () => {
  // 1 клітинка = 1 піксель: перестановка має збігатися за розміром із сіткою.
  const grid = 8;
  const n = grid * grid;
  const rand = mulberry32(303);
  const target = new Uint8ClampedArray(n * 3);
  const source = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n * 3; i++) {
    target[i] = (rand() * 256) | 0;
    source[i] = (rand() * 256) | 0;
  }
  const solver = createSolver(target, source, { proximity: 13, passes: 32 });
  assert.equal(solver.grid, grid);
  assert.equal(solver.assignment.length, n);
  solver.advance();
  assert.ok(isPermutation(solver.assignment));
});

test('assignTiles: відхиляє неузгоджені розміри', () => {
  assert.throws(() =>
    assignTiles(new Uint8ClampedArray(30), new Uint8ClampedArray(27)),
  );
  assert.throws(() => assignTiles(new Uint8ClampedArray(0), new Uint8ClampedArray(0)));
});

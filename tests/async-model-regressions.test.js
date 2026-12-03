import { describe, expect, test } from 'vitest';
import { Cell } from '../library/index.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Both cases were found by model-checking spec/CellsAsync.tla.
describe('Async regressions found by the TLA+ model', () => {
	test('get() waits for an upstream async run after the reader settled with a stale depth', async () => {
		const src = Cell.source(1);
		const sw = Cell.source(false);
		const bTrigger = Cell.source(0);
		let x = src;
		for (let i = 0; i < 4; i++) {
			const prev = x;
			x = Cell.derived(() => prev.get());
		}
		const deep = x;
		let cDelay = 5;
		const C = Cell.derivedAsync(async (get) => {
			const v = get(sw) ? get(deep) : get(src);
			await delay(cDelay);
			return v;
		});
		const B = Cell.derivedAsync(async (get) => {
			get(bTrigger);
			const c = await get(C);
			await delay(30);
			return c * 10;
		});
		await B.get();
		await delay(50);

		bTrigger.set(1); // B re-runs and reads C while C is shallow
		sw.set(true); // C gets deeper and settles with the same value
		await delay(60);
		cDelay = 50;
		src.set(2); // C re-runs; B must wait for it

		expect(await B.get()).toBe(20);
	});

	test('a reader never keeps a value from a run that was superseded before it settled', async () => {
		const src = Cell.source(0);
		const bt = Cell.source(0);
		const C = Cell.derivedAsync(async (get) => {
			const v = get(src);
			await delay(20);
			return v;
		});
		const B = Cell.derivedAsync(async (get) => {
			const b = get(bt);
			const c = await get(C);
			await delay(10);
			return `bt=${b} C=${c}`;
		});
		await B.get();
		await delay(50);

		let fired = false;
		C.pending.listen((pending) => {
			if (pending || fired) return;
			fired = true;
			bt.set(1); // B reads C between C's run resolving and settling
			queueMicrotask(() => src.set(0)); // C re-runs before that run settles
		});
		src.set(1);
		await delay(200);

		const c = await C.get();
		expect(c).toBe(0);
		expect(await B.get()).toBe(`bt=1 C=${c}`);
	});
});

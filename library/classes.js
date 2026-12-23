/**
 * @import {
 *   InternalAsync,
 *   InternalCell,
 *   InternalDepLink,
 *   InternalDerived,
 * } from '../types/internal.d.ts'
 */

/**
 * @template T
 * @typedef {(track: <T>(cell: Cell<T>) => T) => T} ComputedFn
 */

/**
 * @template {Record<string, Cell<any>>} CellData
 * @typedef Composite
 * An object of barrier-synchronized async derived cells. Each member waits for
 * *all* inputs to settle before yielding.
 * @property {{
 *  [key in keyof CellData]:
 *    CellData[key] extends AsyncCell<infer T>
 *    ? AsyncDerivedCell<T> :
 *    CellData[key] extends Cell<infer X> ? AsyncDerivedCell<X> : never }} values
 * @property {Cell<boolean>} pending
 * @property {Cell<Error | null>} error
 * @property {Cell<boolean>} loaded Whether the composite has completed its initial load.
 */

/**
 * @typedef {object} EffectOptions
 * @property {boolean} [once]
 * Whether the effect should be removed after the first run.
 * @property {AbortSignal} [signal]
 * An AbortSignal to be used to ignore the effect if it is aborted.
 * @property {number} [priority]
 * The priority of the effect. Higher priority effects are executed first. The default priority is 0.
 */

/**
 * @template T
 * @typedef {object} CellOptions
 * @property {(oldValue: T, newValue: T) => boolean} [equals]
 * A function that determines whether two values are equal. If not provided, the default equality function will be used.
 */

// --- Cell Bitflags ---
const FLAG_DERIVED = 1;
const FLAG_ASYNC = 2;
const FLAG_ASYNC_DERIVED = 4;
const FLAG_SCHEDULED = 8;
const FLAG_DISPOSED = 16;
const FLAG_HAS_EFFECTS = 32;
const FLAG_MULTI_EFFECTS = 64;
const FLAG_MAYBE_DIRTY = 128;
const FLAG_DIRTY = 256;
const FLAG_NOTIFY = 512;

const DisposeCell = Symbol();
const DisposeAsyncCell = Symbol();

// --- Global Engine State ---
let BATCH_NESTING_LEVEL = 0;

// Fast single-effect batch slot; spills to Map only when >= 2 distinct effects queue.
/** @type {Function | null} */
let BATCH_FN0 = null;
/** @type {any} */
let BATCH_VAL0 = undefined;
/** @type {Map<Function, any> | null} */
let BATCHED_EFFECTS = null;
/** @type {Map<Function, any> | null} */
let BATCHED_EFFECTS_SPARE = null;
/**
 * What finished batches have yet to call, innermost last. An effect they call can set other cells,
 * which calls later effects with newer values; those must not then get the older ones queued here.
 * @type {Map<Function, any>[]}
 */
const FLUSHING_EFFECTS = [];

/**
 * Drops the value `fn` was still to be called with, because a newer one is on its way to it.
 * @param {Function} fn
 */
function supersedeQueuedEffect(fn) {
  for (let i = 0; i < FLUSHING_EFFECTS.length; i++) FLUSHING_EFFECTS[i].delete(fn);
}

/**
 * Queues an effect callback for batch execution (deduplicated, preserving order).
 * @param {Function} fn
 * @param {any} value
 */
function queueBatchedEffect(fn, value) {
  if (FLUSHING_EFFECTS.length > 0) supersedeQueuedEffect(fn);
  if (BATCHED_EFFECTS !== null) {
    BATCHED_EFFECTS.set(fn, value);
    return;
  }
  if (BATCH_FN0 === null || BATCH_FN0 === fn) {
    BATCH_FN0 = fn;
    BATCH_VAL0 = value;
    return;
  }
  const map = BATCHED_EFFECTS_SPARE !== null ? BATCHED_EFFECTS_SPARE : new Map();
  BATCHED_EFFECTS_SPARE = null;
  map.set(BATCH_FN0, BATCH_VAL0);
  map.set(fn, value);
  BATCH_FN0 = null;
  BATCH_VAL0 = undefined;
  BATCHED_EFFECTS = map;
}

// Scalar tracking state for synchronous DerivedCell evaluation (zero allocation)
/** @type {InternalDerived | null} */
let activeDerived = null;
let activeMaxDepth = 0;
let activeRunVersion = 0;
let trackRunCounter = 0;
/** @type {InternalDepLink | null} */
let activeDepCursor = null;
/** @type {InternalDepLink | null} */
let activeLastMatched = null;

const GlobalTrackingContext = {};
/** @type {object} */
let CurrentTrackingContext = GlobalTrackingContext;
/** @type {object[]} */
const CONTEXT_STACK = [GlobalTrackingContext];

let IS_UPDATING = false;

// --- Active Async Tracking ---
/** @type {Set<InternalAsync>} */
const ACTIVE_ASYNC = new Set();
let MIN_ACTIVE_ASYNC_DEPTH = 0x7fffffff;
let ASYNC_START_EPOCH = 0;

/** @param {InternalAsync} cell */
function markAsyncActive(cell) {
  cell._cleanEpoch = -1;
  if (cell._subsHead !== null) ASYNC_START_EPOCH++;
  ACTIVE_ASYNC.add(cell);
  if (cell._depth < MIN_ACTIVE_ASYNC_DEPTH) {
    MIN_ACTIVE_ASYNC_DEPTH = cell._depth;
  }
}

/** @param {InternalAsync} cell */
function markAsyncInactive(cell) {
  if (!ACTIVE_ASYNC.delete(cell)) return;
  if (ACTIVE_ASYNC.size === 0) {
    MIN_ACTIVE_ASYNC_DEPTH = 0x7fffffff;
  } else if (
    cell._depth <= MIN_ACTIVE_ASYNC_DEPTH &&
    ACTIVE_ASYNC.size <= 16
  ) {
    let min = 0x7fffffff;
    for (const c of ACTIVE_ASYNC) if (c._depth < min) min = c._depth;
    MIN_ACTIVE_ASYNC_DEPTH = min;
  }
}

/** @type {Error[]} */
const cellErrors = [];

// --- Depth-Bucketed Active-Min-Heap Scheduler ---
const DENSE_DEPTH_LIMIT = 65536;
/** @type {Array<InternalCell | null>} */
let BUCKET_HEADS = new Array(64).fill(null);
/** @type {Array<InternalCell | null>} */
let BUCKET_TAILS = new Array(64).fill(null);
let denseBucketCap = 64;

/** @type {Map<number, { head: InternalCell, tail: InternalCell }> | null} */
let SPARSE_BUCKETS = null;

let HEAP = new Int32Array(256);
let heapSize = 0;

/** @type {Array<InternalCell | null>} */
const NOTIFY_BUFFER = [];
let notifyLen = 0;

// Reusable buffers for wave reachability marking (Push-Mark + Pull-on-Dirty)
/** @type {Array<InternalCell | null>} */
const MARKED_CELLS = [];
let markedLen = 0;
/** @type {Array<InternalCell | null>} */
const MARK_STACK = [];

/**
 * @param {number} depth
 */
function heapPush(depth) {
  let idx = heapSize;
  if (idx === HEAP.length) {
    const next = new Int32Array(idx << 1);
    next.set(HEAP);
    HEAP = next;
  }
  heapSize = idx + 1;
  while (idx > 0) {
    const parent = (idx - 1) >>> 1;
    const parentDepth = HEAP[parent];
    if (parentDepth <= depth) break;
    HEAP[idx] = parentDepth;
    idx = parent;
  }
  HEAP[idx] = depth;
}

/**
 * @returns {number}
 */
function heapPop() {
  const min = HEAP[0];
  const lastIdx = --heapSize;
  if (lastIdx > 0) {
    const last = HEAP[lastIdx];
    let idx = 0;
    const half = lastIdx >>> 1;
    while (idx < half) {
      let child = (idx << 1) + 1;
      let childVal = HEAP[child];
      const right = child + 1;
      if (right < lastIdx && HEAP[right] < childVal) {
        child = right;
        childVal = HEAP[right];
      }
      if (last <= childVal) break;
      HEAP[idx] = childVal;
      idx = child;
    }
    HEAP[idx] = last;
  }
  return min;
}

/**
 * @param {InternalCell} cell
 * @param {number} depth
 */
function enqueueCell(cell, depth) {
  cell._qNext = null;
  if (depth < DENSE_DEPTH_LIMIT) {
    if (depth >= denseBucketCap) {
      const oldCap = denseBucketCap;
      let nextCap = oldCap;
      while (nextCap <= depth) nextCap <<= 1;
      if (nextCap > DENSE_DEPTH_LIMIT) nextCap = DENSE_DEPTH_LIMIT;
      BUCKET_HEADS.length = BUCKET_TAILS.length = nextCap;
      BUCKET_HEADS.fill(null, oldCap);
      BUCKET_TAILS.fill(null, oldCap);
      denseBucketCap = nextCap;
    }
    const tail = BUCKET_TAILS[depth];
    if (tail === null) {
      BUCKET_HEADS[depth] = BUCKET_TAILS[depth] = cell;
      heapPush(depth);
    } else {
      tail._qNext = cell;
      BUCKET_TAILS[depth] = cell;
    }
  } else {
    if (SPARSE_BUCKETS === null) SPARSE_BUCKETS = new Map();
    const bucket = SPARSE_BUCKETS.get(depth);
    if (bucket === undefined) {
      SPARSE_BUCKETS.set(depth, { head: cell, tail: cell });
      heapPush(depth);
    } else {
      bucket.tail._qNext = cell;
      bucket.tail = cell;
    }
  }
}

/**
 * @param {number} depth
 * @returns {InternalCell | null}
 */
function takeBucket(depth) {
  if (depth < DENSE_DEPTH_LIMIT) {
    const head = BUCKET_HEADS[depth];
    BUCKET_HEADS[depth] = BUCKET_TAILS[depth] = null;
    return head;
  }
  const bucket = SPARSE_BUCKETS?.get(depth);
  if (bucket === undefined) return null;
  /** @type {Map<number, any>} */ (SPARSE_BUCKETS).delete(depth);
  return bucket.head;
}

/** @type {InternalCell | null} */
let activeBucketNext = null;

function clearMarkedCells() {
  const len = markedLen;
  if (len === 0) return;
  markedLen = 0;
  for (let i = 0; i < len; i++) {
    const cell = MARKED_CELLS[i];
    MARKED_CELLS[i] = null;
    if (cell !== null) cell._flags &= ~(FLAG_MAYBE_DIRTY | FLAG_DIRTY);
  }
}

/** @param {InternalCell} sub */
function markAndSchedule(sub) {
  const flags = sub._flags;
  sub._flags = flags | FLAG_MAYBE_DIRTY | FLAG_DIRTY;
  if ((flags & FLAG_SCHEDULED) === 0) {
    sub._flags |= FLAG_SCHEDULED;
    enqueueCell(sub, sub._depth);
  }
}

/**
 * Marks transitive downstream cells reachable synchronously in this wave
 * with `FLAG_MAYBE_DIRTY` (stopping at `Async -> Async` edges).
 * @param {number} markTop
 */
function markDownstreamFromStack(markTop) {
  while (markTop > 0) {
    const cur = /** @type {InternalCell} */ (MARK_STACK[--markTop]);
    MARK_STACK[markTop] = null;
    const curIsAsync = (cur._flags & FLAG_ASYNC_DERIVED) !== 0;
    for (let link = cur._subsHead; link !== null; link = link.nextSub) {
      const sub = link.sub;
      const subFlags = sub._flags;
      if ((subFlags & FLAG_MAYBE_DIRTY) !== 0) continue;
      if (curIsAsync && (subFlags & FLAG_ASYNC_DERIVED) !== 0) continue;
      sub._flags = subFlags | FLAG_MAYBE_DIRTY;
      MARKED_CELLS[markedLen++] = sub;
      if (sub._subsHead !== null) MARK_STACK[markTop++] = sub;
    }
  }
}

/**
 * Schedules direct subscribers of `source` and marks transitive downstream cells.
 * @param {InternalCell} source
 * @param {boolean} [skipAsync]
 */
function scheduleSubscribers(source, skipAsync = false) {
  let markTop = 0;
  for (let link = source._subsHead; link !== null; link = link.nextSub) {
    const sub = link.sub;
    const subFlags = sub._flags;
    if (skipAsync && (subFlags & FLAG_ASYNC_DERIVED) !== 0) continue;
    if ((subFlags & FLAG_MAYBE_DIRTY) === 0 && sub._subsHead !== null) {
      MARK_STACK[markTop++] = sub;
    }
    markAndSchedule(sub);
  }
  if (markTop > 0) markDownstreamFromStack(markTop);
}

/** @param {InternalCell} cell */
function queueNotify(cell) {
  if ((cell._flags & (FLAG_HAS_EFFECTS | FLAG_NOTIFY)) === FLAG_HAS_EFFECTS) {
    cell._flags |= FLAG_NOTIFY;
    NOTIFY_BUFFER[notifyLen++] = cell;
  }
}

/** @param {InternalCell | null} cell */
function clearBucketChain(cell) {
  while (cell !== null) {
    const next = cell._qNext;
    cell._qNext = null;
    cell._flags &= ~(FLAG_SCHEDULED | FLAG_MAYBE_DIRTY | FLAG_DIRTY);
    cell = next;
  }
}

function resetSchedulerOnError() {
  MARK_STACK.length = 0;
  clearBucketChain(activeBucketNext);
  activeBucketNext = null;
  while (heapSize > 0) clearBucketChain(takeBucket(heapPop()));
  clearMarkedCells();
  for (let i = 0; i < notifyLen; i++) {
    const cell = NOTIFY_BUFFER[i];
    NOTIFY_BUFFER[i] = null;
    if (cell !== null) cell._flags &= ~FLAG_NOTIFY;
  }
  notifyLen = 0;
}

function triggerUpdate() {
  IS_UPDATING = true;
  try {
    runUpdateCycle();
  } catch (e) {
    resetSchedulerOnError();
    cellErrors.push(toError(e));
  } finally {
    IS_UPDATING = false;
  }
  if (cellErrors.length > 0) throwErrorsSince(0);
}

/**
 * Propagates an increased `_depth` downstream via BFS so `sub._depth > dep._depth`
 * always holds along every path, even when a cell's value did not change on a
 * dependency switch.
 * @param {InternalCell} root
 */
function propagateDepthIncrease(root) {
  /** @type {Array<InternalCell | null>} */
  const queue = [root];
  let head = 0;
  while (head < queue.length) {
    const cur = /** @type {InternalCell} */ (queue[head]);
    queue[head++] = null;
    const minChildDepth = cur._depth + 1;
    for (let link = cur._subsHead; link !== null; link = link.nextSub) {
      const sub = link.sub;
      if (sub._depth < minChildDepth) {
        sub._depth = minChildDepth;
        if (sub._subsHead !== null) queue.push(sub);
      }
    }
  }
}

/**
 * Evaluates a sync DerivedCell and updates `wvalue` if changed.
 * @param {InternalDerived} derived
 * @returns {boolean}
 */
function recomputeDerived(derived) {
  derived._flags &= ~(FLAG_MAYBE_DIRTY | FLAG_DIRTY);
  const newValue = derived._evaluate();
  if (valuesEqual(derived.wvalue, newValue)) return false;
  derived.wvalue = newValue;
  return true;
}

/**
 * Evaluates a single synchronous DerivedCell during an active update wave.
 * @param {InternalDerived} derived
 * @returns {boolean}
 */
function evaluateDerivedInWave(derived) {
  if (!recomputeDerived(derived)) return false;
  queueNotify(derived);
  for (let link = derived._subsHead; link !== null; link = link.nextSub) {
    markAndSchedule(link.sub);
  }
  return true;
}

/**
 * Evaluates a dirty AsyncDerivedCell during an active update wave, isolating
 * synchronous tracking state, then schedules direct non-async subscribers.
 * @param {InternalDerived} asyncCell
 */
function evaluateAsyncDerivedInWave(asyncCell) {
  asyncCell._flags &= ~(FLAG_MAYBE_DIRTY | FLAG_DIRTY);
  const prevDerived = activeDerived;
  activeDerived = null;
  try {
    asyncCell.computedFn();
  } finally {
    activeDerived = prevDerived;
  }
  if (asyncCell._subsHead !== null) scheduleSubscribers(asyncCell, true);
}

/**
 * Iteratively resolves a `FLAG_MAYBE_DIRTY` DerivedCell (or AsyncDerivedCell)
 * and its dirty upstream ancestors on demand without call-stack recursion.
 * @param {InternalCell} target
 */
function pullDirty(target) {
  const tf = target._flags;
  if (
    (tf & (FLAG_MAYBE_DIRTY | FLAG_DERIVED)) !== (FLAG_MAYBE_DIRTY | FLAG_DERIVED) ||
    (tf & (FLAG_ASYNC | FLAG_ASYNC_DERIVED)) === FLAG_ASYNC
  ) {
    return;
  }

  const root = /** @type {InternalDerived} */ (target);
  /** @type {InternalDerived[]} */
  const nodeStack = [root];
  /** @type {Array<InternalDepLink | null>} */
  const edgeStack = [root._depsHead];

  while (nodeStack.length > 0) {
    const top = nodeStack.length - 1;
    let link = edgeStack[top];
    let pushed = false;
    while (link !== null) {
      const dep = link.dep;
      link = link.nextDep;
      const df = dep._flags;
      if (
        (df & (FLAG_MAYBE_DIRTY | FLAG_DERIVED)) === (FLAG_MAYBE_DIRTY | FLAG_DERIVED) &&
        (df & (FLAG_ASYNC | FLAG_ASYNC_DERIVED)) !== FLAG_ASYNC
      ) {
        edgeStack[top] = link;
        const d = /** @type {InternalDerived} */ (dep);
        nodeStack.push(d);
        edgeStack.push(d._depsHead);
        pushed = true;
        break;
      }
    }
    if (!pushed) {
      const node = /** @type {InternalDerived} */ (nodeStack.pop());
      edgeStack.pop();
      const flags = node._flags;
      if ((flags & FLAG_MAYBE_DIRTY) === 0) continue;
      if ((flags & FLAG_DIRTY) === 0) node._flags = flags & ~FLAG_MAYBE_DIRTY;
      else if ((flags & FLAG_ASYNC_DERIVED) !== 0) evaluateAsyncDerivedInWave(node);
      else evaluateDerivedInWave(node);
    }
  }
}

function runUpdateCycle() {
  while (heapSize > 0 || notifyLen > 0) {
    while (heapSize > 0) {
      let depth = heapPop();
      let cell = takeBucket(depth);
      while (cell !== null) {
        const next = cell._qNext;
        cell._qNext = null;
        activeBucketNext = next;
        const flags = cell._flags & ~FLAG_SCHEDULED;
        cell._flags = flags;

        if ((flags & FLAG_DERIVED) !== 0) {
          if (cell._depth > depth) {
            if ((flags & FLAG_DIRTY) !== 0) {
              cell._flags = flags | FLAG_SCHEDULED;
              enqueueCell(cell, cell._depth);
            }
            cell = next;
            continue;
          }
          if ((flags & FLAG_DIRTY) === 0) {
            cell = next;
            continue;
          }
          if ((flags & FLAG_ASYNC_DERIVED) !== 0) {
            evaluateAsyncDerivedInWave(/** @type {InternalDerived} */ (cell));
            cell = next;
            continue;
          }

          const derived = /** @type {InternalDerived} */ (cell);
          if (!recomputeDerived(derived)) {
            cell = next;
            continue;
          }
          queueNotify(derived);

          const firstLink = derived._subsHead;
          if (firstLink !== null) {
            // Tail-loop direct handoff for linear chains (zero heap/bucket ops)
            if (
              next === null &&
              heapSize === 0 &&
              firstLink.nextSub === null &&
              (firstLink.sub._flags & FLAG_SCHEDULED) === 0
            ) {
              const sub = firstLink.sub;
              sub._flags |= FLAG_MAYBE_DIRTY | FLAG_DIRTY;
              cell = sub;
              depth = sub._depth;
              continue;
            }
            /** @type {InternalDepLink | null} */
            let link = firstLink;
            for (; link !== null; link = link.nextSub) {
              markAndSchedule(link.sub);
            }
          }
        } else {
          queueNotify(cell);
          if (cell._subsHead !== null) scheduleSubscribers(cell);
        }

        cell = next;
      }
    }

    clearMarkedCells();

    const count = notifyLen;
    notifyLen = 0;
    for (let i = 0; i < count; i++) {
      const cell = NOTIFY_BUFFER[i];
      NOTIFY_BUFFER[i] = null;
      if (cell !== null) {
        cell._flags &= ~FLAG_NOTIFY;
        cell.update();
      }
    }
  }
}

// --- Intrusive Doubly-Linked Dependency Graph ---

class DepLink {
  /**
   * @param {Cell<any>} dep
   * @param {DerivedCell<any>} sub
   * @param {DepLink | null} prevDep
   * @param {DepLink | null} nextDep
   */
  constructor(dep, sub, prevDep, nextDep) {
    this.dep = dep;
    this.sub = sub;
    this.prevDep = prevDep;
    this.nextDep = nextDep;
    /** @type {DepLink | null} */
    this.prevSub = null;
    /** @type {DepLink | null} */
    this.nextSub = null;
  }
}

/** @param {InternalDepLink} link */
function unlinkSub(link) {
  const prevSub = link.prevSub;
  const nextSub = link.nextSub;
  if (prevSub !== null) prevSub.nextSub = nextSub;
  else if (link.dep._subsHead === link) link.dep._subsHead = nextSub;
  if (nextSub !== null) nextSub.prevSub = prevSub;
  else if (link.dep._subsTail === link) link.dep._subsTail = prevSub;
  link.prevSub = link.nextSub = null;
}

/** @param {InternalDepLink} link */
function unlinkDep(link) {
  const prevDep = link.prevDep;
  const nextDep = link.nextDep;
  if (prevDep !== null) prevDep.nextDep = nextDep;
  else if (link.sub._depsHead === link) link.sub._depsHead = nextDep;
  if (nextDep !== null) nextDep.prevDep = prevDep;
  else if (link.sub._depsTail === link) link.sub._depsTail = prevDep;
  link.prevDep = link.nextDep = null;
}

/** @param {InternalDepLink} link */
function unlinkBoth(link) {
  unlinkSub(link);
  unlinkDep(link);
}

/**
 * @param {InternalCell} dep
 * @param {InternalDepLink} link
 */
function appendSub(dep, link) {
  const tail = dep._subsTail;
  link.prevSub = tail;
  link.nextSub = null;
  if (tail !== null) tail.nextSub = link;
  else dep._subsHead = link;
  dep._subsTail = link;
}

/**
 * Tracks a dependency read inside a synchronous DerivedCell evaluation.
 * Checks positional cursor FIRST: O(1) with zero allocation in steady state.
 * @param {InternalCell} dep
 */
function trackDependency(dep) {
  if ((dep._flags & FLAG_MAYBE_DIRTY) !== 0) pullDirty(dep);

  const cursor = activeDepCursor;
  if (cursor !== null && cursor.dep === dep) {
    dep._trackRun = activeRunVersion;
    if (dep._depth > activeMaxDepth) activeMaxDepth = dep._depth;
    activeLastMatched = cursor;
    activeDepCursor = cursor.nextDep;
    return;
  }

  const sub = /** @type {InternalDerived} */ (activeDerived);
  if (((dep._flags | sub._flags) & FLAG_DISPOSED) !== 0) return;

  const runVer = activeRunVersion;
  const prevTrack = dep._trackRun;
  if (prevTrack >= runVer) {
    if (prevTrack === runVer) return;
    for (let l = sub._depsHead; l !== cursor && l !== null; l = l.nextDep) {
      if (l.dep === dep) return;
    }
  }
  dep._trackRun = runVer;
  if (dep._depth > activeMaxDepth) activeMaxDepth = dep._depth;

  if (cursor !== null) {
    const nextCursor = cursor.nextDep;
    if (nextCursor !== null && nextCursor.dep === dep) {
      unlinkBoth(cursor);
      activeLastMatched = nextCursor;
      activeDepCursor = nextCursor.nextDep;
      return;
    }
  }

  const prevDep = activeLastMatched;
  const link = /** @type {InternalDepLink} */ (
    /** @type {any} */ (
      new DepLink(
        /** @type {any} */ (dep),
        /** @type {any} */ (sub),
        /** @type {any} */ (prevDep),
        /** @type {any} */ (cursor),
      )
    )
  );
  if (prevDep !== null) prevDep.nextDep = link;
  else sub._depsHead = link;
  if (cursor !== null) cursor.prevDep = link;
  else sub._depsTail = link;
  appendSub(dep, link);
  activeLastMatched = link;
}

/**
 * @param {unknown} value
 * @returns {Error}
 */
function toError(value) {
  if (value instanceof Error) return value;
  let description;
  try {
    description = String(value);
  } catch {
    description = Object.prototype.toString.call(value);
  }
  return new Error(`Non-Error value thrown: ${description}`, { cause: value });
}

/**
 * Throws errors accumulated since `startIndex`, preserving any errors
 * belonging to an enclosing update cycle.
 * @param {number} startIndex
 */
function throwErrorsSince(startIndex) {
  if (cellErrors.length > startIndex) {
    const errors = cellErrors.splice(startIndex);
    for (let i = 0; i < errors.length; i++) console.warn(errors[i]);
    throw new CellUpdateError(errors);
  }
}

/** @template {*} out T */
class Effect {
  /**
   * @param {(newValue: T) => void} callback
   * @param {EffectOptions} [options]
   */
  constructor(callback, options) {
    /** @readonly */
    this.callback = callback;
    this.options = options;
    this.priority = options?.priority ?? 0;
    this.once = options?.once === true;
    this.active = true;
  }
}

/**
 * Multi-listener container allocated lazily only when a Cell has >= 2 listeners.
 * Uses a Map for O(1) lookup/insert/delete and caches an immutable callback snapshot.
 * @template {*} out T
 */
class EffectList {
  /** @type {Map<Function, Effect<T>>} */
  map = new Map();
  onceCount = 0;
  /** @type {Array<(newValue: T) => void> | null} */
  cachedCallbacks = null;
  /** @type {number} */
  #minPriority;
  #sorted = true;

  /** @param {Effect<T>} first */
  constructor(first) {
    this.map.set(first.callback, first);
    if (first.once) this.onceCount = 1;
    this.#minPriority = first.priority;
  }

  /** @param {Effect<T>} node */
  insert(node) {
    this.cachedCallbacks = null;
    if (node.once) this.onceCount++;
    if (node.priority > this.#minPriority) this.#sorted = false;
    else this.#minPriority = node.priority;
    this.map.set(node.callback, node);
  }

  /** @param {Effect<T>} node */
  remove(node) {
    this.cachedCallbacks = null;
    if (node.once) this.onceCount--;
    this.map.delete(node.callback);
  }

  /** @returns {Effect<T>[]} */
  getOrderedEffects() {
    const arr = Array.from(this.map.values());
    if (!this.#sorted) arr.sort((a, b) => b.priority - a.priority);
    return arr;
  }

  /** @returns {Array<(newValue: T) => void>} */
  getCallbacks() {
    if (this.cachedCallbacks !== null) return this.cachedCallbacks;
    const len = this.map.size;
    const cbs = new Array(len);
    if (this.#sorted) {
      let i = 0;
      for (const node of this.map.values()) cbs[i++] = node.callback;
    } else {
      const effects = this.getOrderedEffects();
      for (let i = 0; i < len; i++) cbs[i] = effects[i].callback;
    }
    this.cachedCallbacks = cbs;
    return cbs;
  }
}

export class LocalContext {
  /** @type {Set<DerivedCell<any>>} */
  derivations = new Set();
  /** @type {Map<Cell<any>, Set<Effect<any>>>} */
  effects = new Map();

  destroy() {
    if (CONTEXT_STACK.includes(this)) {
      throw new Error('Cannot destroy a context inside its callback.');
    }

    for (const derivation of this.derivations) {
      derivation[DisposeCell]();
      if ((derivation._flags & FLAG_ASYNC) !== 0) {
        /** @type {AsyncCell<any>} */ (derivation)[DisposeAsyncCell]();
      }
    }

    for (const [cell, effects] of this.effects) {
      const internal = /** @type {InternalCell} */ (/** @type {any} */ (cell));
      for (const effect of effects) internal._removeEffect(effect);
    }

    this.derivations.clear();
    this.effects.clear();
  }
}

/**
 * @template T
 * @param {Cell<T>} cell
 * @param {Effect<T>} effectContainer
 */
function addEffectToCurrentContext(cell, effectContainer) {
  if (CurrentTrackingContext === GlobalTrackingContext) return;
  const ctx = /** @type {LocalContext} */ (CurrentTrackingContext);
  let effectStore = ctx.effects.get(cell);
  if (effectStore === undefined) {
    effectStore = new Set();
    ctx.effects.set(cell, effectStore);
  }
  effectStore.add(effectContainer);
}

/**
 * @param {LocalContext} context
 */
function pushLocalContext(context) {
  CONTEXT_STACK.push(context);
  CurrentTrackingContext = context;
}

function popLocalContext() {
  CONTEXT_STACK.pop();
  CurrentTrackingContext = CONTEXT_STACK[CONTEXT_STACK.length - 1];
}

/**
 * @template {*} out T The type of value stored in the cell
 *
 * Base class for reactive cells.
 * This class should not be instantiated directly - use `Cell.source` or
 * `Cell.derived` instead.
 *
 * @example
 * ```typescript
 * // Create a source cell
 * const count = Cell.source(0);
 *
 * // Listen to changes
 * count.listen(value => console.log('Count changed:', value));
 *
 * // Update the value
 * count.set(1); // Logs: Count changed: 1
 * ```
 */
export class Cell {
  /** @protected @type {number} */
  _flags = 0;
  /** @protected @type {number} */
  _depth = 0;
  /** @protected @type {number} */
  _trackRun = 0;
  /** @protected @type {DepLink | null} */
  _subsHead = null;
  /** @protected @type {DepLink | null} */
  _subsTail = null;
  /** @protected @type {Cell<any> | null} */
  _qNext = null;
  /** @private @type {Effect<T> | EffectList<T> | null} */
  _effects = null;

  /**
   * @protected @type T
   */
  wvalue = /** @type {T} */ (null);

  constructor() {
    if (new.target === Cell) {
      throw new Error(
        'Cell should not be instantiated directly. Use `Cell.source` or `Cell.derived` instead.',
      );
    }
  }

  /**
   * Returns a Set of all DerivedCells currently depending on this cell.
   * Built lazily on demand so normal reactive operations allocate zero Sets.
   * @returns {Set<DerivedCell<any>>}
   */
  get derivations() {
    /** @type {Set<DerivedCell<any>>} */
    const set = new Set();
    for (let link = this._subsHead; link !== null; link = link.nextSub) {
      set.add(link.sub);
    }
    return set;
  }

  /**
   * Overrides `Object.prototype.valueOf()` to return the value stored in the Cell.
   * @returns {T} The value of the Cell.
   */
  valueOf() {
    return this.wvalue;
  }

  /**
   * Gets the current value of the cell and registers it as a dependency if called within a derived cell computation.
   * @returns {T} The value of the Cell.
   */
  get() {
    if (activeDerived !== null) trackDependency(/** @type {any} */ (this));
    return this.wvalue;
  }

  /**
   * Stringifies the value of the Cell.
   * @returns {string}
   */
  toString() {
    return String(this.wvalue);
  }

  /**
   * The value stored in the Cell.
   * @protected @type {T}
   */
  get revalued() {
    if (activeDerived !== null) trackDependency(/** @type {any} */ (this));
    return this.wvalue;
  }

  /**
   * Adds the provided effect callback to the list of effects for this cell, and returns a function that can be called to remove the effect.
   * @param {(newValue: T) => void} callback - The effect callback to add.
   * @param {EffectOptions} [options] - The options for the effect.
   * @returns {() => void} A function that can be called to remove the effect.
   */
  listen(callback, options) {
    if (options?.signal?.aborted) {
      return () => {};
    }
    return this.#subscribe(callback, options);
  }

  /**
   * @param {(newValue: T) => void} callback
   * @param {EffectOptions} [options]
   * @returns {() => void}
   */
  #subscribe(callback, options) {
    /** @type {Effect<T> | undefined} */
    let container;
    const current = this._effects;
    if (current !== null) {
      if ((this._flags & FLAG_MULTI_EFFECTS) !== 0) {
        container = /** @type {EffectList<T>} */ (current).map.get(callback);
      } else if (/** @type {Effect<T>} */ (current).callback === callback) {
        container = /** @type {Effect<T>} */ (current);
      }
    }

    if (container === undefined) {
      container = new Effect(callback, options);
      if (current === null) {
        this._effects = container;
        this._flags |= FLAG_HAS_EFFECTS;
      } else if ((this._flags & FLAG_MULTI_EFFECTS) !== 0) {
        /** @type {EffectList<T>} */ (current).insert(container);
        this._flags |= FLAG_HAS_EFFECTS;
      } else {
        const list = new EffectList(/** @type {Effect<T>} */ (current));
        list.insert(container);
        this._effects = list;
        this._flags |= FLAG_HAS_EFFECTS | FLAG_MULTI_EFFECTS;
      }
      addEffectToCurrentContext(this, container);
    }

    const effect = container;
    const remove = () => this._removeEffect(effect);
    options?.signal?.addEventListener('abort', remove, { once: true });
    return remove;
  }

  /**
   * Removes an effect node in O(1) time.
   * @protected
   * @param {Effect<T>} node
   */
  _removeEffect(node) {
    if (!node.active) return;
    node.active = false;

    const current = this._effects;
    if (current === null) return;

    if ((this._flags & FLAG_MULTI_EFFECTS) === 0) {
      if (current === node) {
        this._effects = null;
        this._flags &= ~FLAG_HAS_EFFECTS;
      }
      return;
    }

    const list = /** @type {EffectList<T>} */ (current);
    list.remove(node);
    if (list.map.size === 0) {
      this._flags &= ~FLAG_HAS_EFFECTS;
    }
  }

  /**
   * Creates an effect that is immediately executed with the current value of the cell, and then added to the list of effects for the cell.
   * @param {(newValue: T) => void} callback - The effect callback to add.
   * @param {Partial<EffectOptions>} [options] - The options for the effect.
   * @returns {() => void} A function that can be called to remove the effect.
   */
  runAndListen(callback, options) {
    const errorStart = cellErrors.length;
    try {
      callback(this.wvalue);
    } catch (e) {
      cellErrors.push(toError(e));
    }

    if (options?.signal?.aborted || options?.once) {
      if (cellErrors.length > errorStart) throwErrorsSince(errorStart);
      return () => {};
    }

    const remove = this.#subscribe(callback, options);
    if (cellErrors.length > errorStart) throwErrorsSince(errorStart);
    return remove;
  }

  /**
   * Removes the specified effect callback from the list of effects for this cell.
   * @param {(newValue: T) => void} callback - The effect callback to remove.
   */
  ignore(callback) {
    const current = this._effects;
    if (current === null) return;
    if ((this._flags & FLAG_MULTI_EFFECTS) === 0) {
      const single = /** @type {Effect<T>} */ (current);
      if (single.callback === callback) this._removeEffect(single);
      return;
    }
    const node = /** @type {EffectList<T>} */ (current).map.get(callback);
    if (node !== undefined) this._removeEffect(node);
  }

  /**
   * @param {Effect<T>} effect
   * @param {T} wvalue
   */
  #invokeSingleEffect(effect, wvalue) {
    const watcher = effect.callback;
    if (effect.once) this._removeEffect(effect);
    if (BATCH_NESTING_LEVEL > 0) {
      queueBatchedEffect(watcher, wvalue);
    } else {
      if (FLUSHING_EFFECTS.length > 0) supersedeQueuedEffect(watcher);
      try {
        watcher(wvalue);
      } catch (e) {
        cellErrors.push(toError(e));
      }
    }
  }

  /**
   * @protected
   * Updates the root object and notifies any registered watchers and computed dependents.
   * This method is called whenever the root object's value changes.
   */
  update() {
    const current = this._effects;
    if (current === null) return;
    const wvalue = this.wvalue;

    // Fast path: single listener stored directly on `_effects`
    if ((this._flags & FLAG_MULTI_EFFECTS) === 0) {
      this.#invokeSingleEffect(/** @type {Effect<T>} */ (current), wvalue);
      return;
    }

    const list = /** @type {EffectList<T>} */ (current);
    if (list.map.size === 0) return;

    if (list.onceCount === 0) {
      const cbs = list.getCallbacks();
      if (BATCH_NESTING_LEVEL > 0) {
        for (let i = 0, len = cbs.length; i < len; i++) {
          queueBatchedEffect(cbs[i], wvalue);
        }
      } else {
        for (let i = 0, len = cbs.length; i < len; i++) {
          if (FLUSHING_EFFECTS.length > 0) supersedeQueuedEffect(cbs[i]);
          try {
            cbs[i](wvalue);
          } catch (e) {
            cellErrors.push(toError(e));
          }
        }
      }
      return;
    }

    const effects = list.getOrderedEffects();
    for (let i = 0, len = effects.length; i < len; i++) {
      this.#invokeSingleEffect(effects[i], wvalue);
    }
  }

  /**
   * Returns the current value of the cell without registering dependencies.
   * @returns {T} - The current value of the cell.
   */
  peek() {
    return this.wvalue;
  }

  /**
   * @template U
   * Creates a new Cell instance with the provided value.
   * @param {U} value - The value to be stored in the Cell.
   * @param {Partial<CellOptions<U>>} [options] - The options for the cell.
   * @returns {SourceCell<U>} A new Cell instance.
   * @type <U>(value: U, options?: Partial<CellOptions<U>>) => SourceCell<U>
   * ```
   * import { Cell } from '@adbl/cells';
   *
   * const cell = Cell.source('Hello world');
   * console.log(cell.get()); // Hello world.
   *
   * cell.set('Greetings!');
   * console.log(cell.get()) // Greetings!
   * ```
   */
  static source = (value, options) => new SourceCell(value, options);

  /**
   * @template U
   * Creates a new Derived instance with the provided callback function.
   * @param {() => U} callback - The callback function to be used by the Derived instance.
   * @returns {DerivedCell<U>} A new Derived instance.
   * @type <U>(callback: () => U) => DerivedCell<U>
   * ```
   * import { Cell } from '@adbl/cells';
   *
   * const cell = Cell.source(2);
   * const derived = Cell.derived(() => cell.get() * 2);
   *
   * console.log(derived.get()); // 4
   *
   * cell.set(3);
   * console.log(derived.get()); // 6
   * ```
   */
  static derived = (callback) => new DerivedCell(callback);

  /**
   * Creates a new LocalContext container.
   * This context can be used to track effects and derived cells created within a specific scope
   * and dispose of them synchronously using `context.destroy()`.
   *
   * @returns {LocalContext} A new LocalContext instance.
   */
  static context = () => new LocalContext();

  /**
   * Creates a new AsyncDerivedCell that computes its value asynchronously.
   * The cell automatically re-computes when any of its dependencies change,
   * with built-in support for cancellation, loading state, and error handling.
   *
   * @template U
   * @param {(get: <T>(cell: Cell<T>) => T, signal: AbortSignal) => U} callback - A function that computes the derived value.
   *   - `get`: A function to read cell values while tracking them as dependencies.
   *   - `signal`: An AbortSignal that is aborted when a new computation starts,
   *     useful for cancelling in-flight requests.
   * @returns {AsyncDerivedCell<Awaited<U>>} A new AsyncDerivedCell instance.
   * @type <U>(callback: (get: <T>(cell: Cell<T>) => T, signal: AbortSignal) => U) => AsyncDerivedCell<Awaited<U>>
   *
   * @example
   * ```javascript
   * import { Cell } from '@adbl/cells';
   *
   * const userId = Cell.source(1);
   *
   * const userData = Cell.derivedAsync(async (get, signal) => {
   *   const id = get(userId); // Tracks userId as a dependency
   *   const response = await fetch(`/api/users/${id}`, { signal });
   *   return response.json();
   * });
   *
   * // Access loading and error states
   * userData.pending.listen((loading) => console.log('Loading:', loading));
   * userData.error.listen((err) => err && console.error(err));
   *
   * // Get the async value
   * const data = await userData.get();
   * ```
   */
  static derivedAsync = (callback) =>
    /** @type {AsyncDerivedCell<Awaited<U>>} */ (new AsyncDerivedCell(callback));

  /**
   * Creates a new AsyncTaskCell that represents a one-time asynchronous computation.
   * Unlike derivedAsync which re-computes automatically when dependencies change,
   * a task only executes when explicitly called via `runWith(input)`.
   *
   * Tasks are ideal for:
   * - Form submissions
   * - One-time API calls
   * - User-triggered actions
   * - Operations that should not auto-execute
   *
   * @template Input, Output
   * @param {(input: Input, signal: AbortSignal) => Promise<Output>} fn - An async function that performs the task.
   *   - `input`: The input value passed when calling `runWith(input)`.
   *   - `signal`: An AbortSignal that is aborted when a new execution starts,
   *     useful for cancelling in-flight requests.
   * @returns {AsyncTaskCell<Input, Output>} A new AsyncTaskCell instance.
   * @type <Input, Output>(fn: (input: Input, signal: AbortSignal) => Promise<Output>) => AsyncTaskCell<Input, Output>
   *
   * @example
   * ```javascript
   * // Create a task for submitting form data
   * const submitTask = Cell.task(async (formData, signal) => {
   *   const response = await fetch('/api/submit', {
   *     method: 'POST',
   *     body: formData,
   *     signal
   *   });
   *   return response.json();
   * });
   *
   * // Execute the task
   * const result = await submitTask.runWith({ name: 'John' });
   *
   * // Access loading and error states
   * submitTask.pending.listen((isPending) => {
   *   console.log('Submitting:', isPending);
   * });
   *
   * submitTask.error.listen((err) => {
   *   if (err) console.error('Submission failed:', err);
   * });
   * ```
   *
   * @example
   * ```javascript
   * // Tasks can be used with Cell.composite for managing multiple operations
   * const uploadTask = Cell.task(async (file) => {
   *   // Upload logic
   * });
   *
   * const deleteTask = Cell.task(async (id) => {
   *   // Delete logic
   * });
   *
   * const operations = Cell.composite({ upload: uploadTask, delete: deleteTask });
   *
   * // Track overall pending state
   * operations.pending.listen((isPending) => {
   *   console.log('Operations in progress:', isPending);
   * });
   * ```
   */
  static task = (fn) => new AsyncTaskCell(fn);

  /**
   * Joins multiple cells into a single “all-or-nothing” async unit.
   *
   * Each returned property only produces a new value after **every** input cell
   * has settled for the current round, so reads like:
   *
   * ```js
   * const u = await group.values.user.get();
   * const n = await group.values.notifications.get();
   * ```
   *
   * won’t observe partial updates.
   *
   * @template {Record<string, Cell<any>>} CellData
   * @param {CellData} input Cells to join (may include async and sync cells).
   * @returns {Composite<CellData>}
   * @type <CellData extends Record<string, Cell<any>>>(input: CellData) => Composite<CellData>
   *
   * @example
   * const user = Cell.derivedAsync(async (get) => fetchUser(get(id)));
   * const notifications = Cell.derivedAsync(async (get) => fetchNotifs(get(id)));
   *
   * const group = Cell.composite({ user, notifications });
   *
   * group.pending.listen(showSpinner);
   * group.error.listen(showError);
   * group.loaded.listen((isLoaded) => isLoaded && hideInitialSkeleton());
   *
   * const u = await group.values.user.get();
   * const n = await group.values.notifications.get();
   */
  static composite = (input) => {
    const keys = Object.keys(input);
    const len = keys.length;
    /** @type {Cell<any>[]} */
    const allCells = new Array(len);
    /** @type {AsyncCell<any>[]} */
    const asyncCells = [];
    for (let i = 0; i < len; i++) {
      const cell = input[keys[i]];
      allCells[i] = cell;
      if ((cell._flags & FLAG_ASYNC) !== 0) {
        asyncCells.push(/** @type {AsyncCell<any>} */ (cell));
      }
    }

    const error = Cell.derived(() => {
      /** @type {Error | null} */
      let firstError = null;
      for (let i = 0; i < asyncCells.length; i++) {
        const err = asyncCells[i].error.get();
        if (firstError === null && err) firstError = err;
      }
      return firstError;
    });

    const pending = Cell.derived(() => {
      let anyPending = false;
      for (let i = 0; i < asyncCells.length; i++) {
        if (asyncCells[i].pending.get()) anyPending = true;
      }
      return anyPending;
    });

    const loaded = Cell.source(!pending.peek());
    pending.listen((isPending) => {
      if (!isPending && !loaded.peek()) {
        loaded.set(true);
      }
    });

    const barrier = Cell.derivedAsync((get) => {
      const promises = new Array(len);
      for (let i = 0; i < len; i++) {
        promises[i] = get(allCells[i]);
      }
      return Promise.all(promises);
    });

    const output = /** @type {Composite<CellData>['values']} */ ({});
    for (let i = 0; i < len; i++) {
      const key = keys[i];
      const targetCell = allCells[i];
      const value = Cell.derivedAsync(async (get) => {
        await get(barrier);
        const err = error.peek();
        if (err) throw err;
        const nextValue = await get(targetCell);
        await get(barrier);
        return nextValue;
      });
      Reflect.set(output, key, value);
    }

    return { values: output, pending, error, loaded };
  };

  /**
   * Executes a function within a specific LocalContext.
   * Any effects (`.listen`) or derived cells (`Cell.derived`) created synchronously
   * within the callback will be attached to the provided context.
   *
   * @template T
   * @param {LocalContext} context - The context to bind resources to.
   * @param {() => T} callback - The function to execute.
   * @returns {T} The return value of the callback.
   * @type <T>(context: LocalContext, callback: () => T) => T
   */
  static runWithContext = (context, callback) => {
    pushLocalContext(context);
    try {
      return callback();
    } finally {
      popLocalContext();
    }
  };

  /**
   * @template X
   * Batches all the effects created to run only once.
   * @param {() => X} callback - The function to be executed in a batched manner.
   * @returns {X} The return value of the callback.
   * @type <X>(callback: () => X) => X
   */
  static batch = (callback) => {
    const wasUpdating = IS_UPDATING;
    const isOutermost = BATCH_NESTING_LEVEL === 0;
    const errorStart = cellErrors.length;

    IS_UPDATING = true;
    BATCH_NESTING_LEVEL++;
    /** @type {X | undefined} */
    let value;
    try {
      try {
        value = callback();
      } catch (e) {
        cellErrors.push(toError(e));
      }
      if (isOutermost && !wasUpdating && (heapSize > 0 || notifyLen > 0)) {
        triggerUpdate();
      }
    } catch (e) {
      cellErrors.push(toError(e));
    } finally {
      BATCH_NESTING_LEVEL--;
      IS_UPDATING = wasUpdating;

      if (isOutermost) {
        if (BATCH_FN0 !== null) {
          const fn = BATCH_FN0;
          const val = BATCH_VAL0;
          BATCH_FN0 = null;
          BATCH_VAL0 = undefined;
          try {
            fn(val);
          } catch (e) {
            cellErrors.push(toError(e));
          }
        } else if (BATCHED_EFFECTS !== null) {
          const effects = BATCHED_EFFECTS;
          BATCHED_EFFECTS = null;
          FLUSHING_EFFECTS.push(effects);
          effects.forEach((effectValue, effect) => {
            effects.delete(effect);
            try {
              effect(effectValue);
            } catch (e) {
              cellErrors.push(toError(e));
            }
          });
          FLUSHING_EFFECTS.pop();
          if (BATCHED_EFFECTS_SPARE === null) {
            BATCHED_EFFECTS_SPARE = effects;
          }
        }
      }
    }
    if (cellErrors.length > errorStart) throwErrorsSince(errorStart);
    return /** @type {X} */ (value);
  };

  /**
   * Checks if the provided value is an instance of the Cell class.
   * @template [T=any]
   * @template [U=any]
   * @param {Cell<T> | U} value - The value to check.
   * @returns {value is Cell<T>} True if the value is an instance of Cell, false otherwise.
   * @type <T = any, U = any>(value: Cell<T> | U) => value is Cell<T>
   */
  static isCell = (value) => value instanceof Cell;
}

/**
 * A class that represents a computed value that depends on other reactive values.
 * The computed value is automatically updated when any of its dependencies change.
 * @template {*} out T
 * @extends {Cell<T>}
 */
export class DerivedCell extends Cell {
  /** @protected @type {DepLink | null} */
  _depsHead = null;
  /** @protected @type {DepLink | null} */
  _depsTail = null;
  /** @private @type {() => T} */
  _fn;

  /**
   * @param {() => T} computedFn - A function that generates the value of the computed.
   */
  constructor(computedFn) {
    super();
    this._flags = FLAG_DERIVED;
    this._fn = computedFn;

    if (CurrentTrackingContext !== GlobalTrackingContext) {
      /** @type {LocalContext} */ (CurrentTrackingContext).derivations.add(this);
    }

    const errorStart = cellErrors.length;
    /** @protected @type {T} */
    this.wvalue = this._evaluate();
    if (cellErrors.length > errorStart) throwErrorsSince(errorStart);
  }

  /**
   * Returns a Set of all Cells this derived cell currently depends on.
   * @returns {Set<Cell<any>>}
   */
  get sources() {
    /** @type {Set<Cell<any>>} */
    const set = new Set();
    for (let link = this._depsHead; link !== null; link = link.nextDep) {
      set.add(link.dep);
    }
    return set;
  }

  /**
   * Re-evaluates this derived cell and reconciles dependencies in O(1) steady state.
   * @protected
   * @returns {T}
   */
  _evaluate() {
    if ((this._flags & FLAG_DISPOSED) !== 0) return this.wvalue;

    const prevDerived = activeDerived;
    const prevMaxDepth = activeMaxDepth;
    const prevRunVersion = activeRunVersion;
    const prevDepCursor = activeDepCursor;
    const prevLastMatched = activeLastMatched;

    const self = /** @type {InternalDerived} */ (/** @type {any} */ (this));
    activeDerived = self;
    activeMaxDepth = 0;
    activeRunVersion = ++trackRunCounter;
    activeDepCursor = self._depsHead;
    activeLastMatched = null;

    try {
      return this._fn();
    } catch (e) {
      cellErrors.push(toError(e));
      return this.wvalue;
    } finally {
      /** @type {InternalDepLink | null} */
      let stale = activeDepCursor;
      if (stale !== null) {
        const lastMatched = /** @type {InternalDepLink | null} */ (
          activeLastMatched
        );
        if (lastMatched !== null) {
          lastMatched.nextDep = null;
          self._depsTail = lastMatched;
        } else {
          self._depsHead = self._depsTail = null;
        }
        while (stale !== null) {
          /** @type {InternalDepLink | null} */
          const next = stale.nextDep;
          unlinkSub(stale);
          stale.prevDep = stale.nextDep = null;
          stale = next;
        }
      }
      const nextDepth = activeMaxDepth + 1;
      if (nextDepth > this._depth) {
        this._depth = nextDepth;
        if (this._subsHead !== null) propagateDepthIncrease(self);
      } else {
        this._depth = nextDepth;
      }

      activeDerived = prevDerived;
      activeMaxDepth = prevMaxDepth;
      activeRunVersion = prevRunVersion;
      activeDepCursor = prevDepCursor;
      activeLastMatched = prevLastMatched;
    }
  }

  /**
   * Evaluates the derivation function.
   * @returns {T}
   */
  computedFn() {
    return this._evaluate();
  }

  [DisposeCell]() {
    if ((this._flags & FLAG_DISPOSED) !== 0) return;
    this._flags |= FLAG_DISPOSED;

    const self = /** @type {InternalDerived} */ (/** @type {any} */ (this));
    let depLink = self._depsHead;
    self._depsHead = self._depsTail = null;
    while (depLink !== null) {
      const next = depLink.nextDep;
      unlinkSub(depLink);
      depLink.prevDep = depLink.nextDep = null;
      depLink = next;
    }

    let subLink = self._subsHead;
    self._subsHead = self._subsTail = null;
    const isAsync = (this._flags & FLAG_ASYNC) !== 0;
    while (subLink !== null) {
      const next = subLink.nextSub;
      const sub = subLink.sub;
      unlinkDep(subLink);
      if ((sub._flags & FLAG_ASYNC) !== 0) {
        const asyncSub = /** @type {InternalAsync} */ (sub);
        if (asyncSub._depMap.delete(this) && isAsync) {
          asyncSub._asyncSourceCount--;
        }
      }
      subLink.prevSub = subLink.nextSub = null;
      subLink = next;
    }
  }
}

/**
 * Out-of-line dispatcher so `SourceCell.prototype.set` stays tiny and inlinable in V8.
 * @param {InternalCell} cell
 */
function dispatchSourceChange(cell) {
  if (IS_UPDATING) {
    if ((cell._flags & FLAG_SCHEDULED) === 0) {
      cell._flags |= FLAG_SCHEDULED;
      enqueueCell(cell, 0);
    }
    return;
  }

  const firstLink = cell._subsHead;
  IS_UPDATING = true;
  try {
    if (firstLink === null) {
      cell.update();
      if (heapSize > 0 || notifyLen > 0) runUpdateCycle();
    } else if (
      firstLink.nextSub === null &&
      (cell._flags & FLAG_HAS_EFFECTS) === 0 &&
      (firstLink.sub._flags & FLAG_ASYNC_DERIVED) === 0 &&
      firstLink.sub._subsHead === null
    ) {
      const sub = firstLink.sub;
      if (recomputeDerived(sub) && (sub._flags & FLAG_HAS_EFFECTS) !== 0) {
        sub.update();
      }
      if (heapSize > 0 || notifyLen > 0) runUpdateCycle();
    } else {
      queueNotify(cell);
      scheduleSubscribers(cell);
      runUpdateCycle();
    }
  } catch (e) {
    resetSchedulerOnError();
    cellErrors.push(toError(e));
  } finally {
    IS_UPDATING = false;
  }
  if (cellErrors.length > 0) throwErrorsSince(0);
}

/**
 * @template {*} out T
 * @extends {Cell<T>}
 * A cell whose value can be directly modified.
 * Source cells are the primary way to introduce reactivity.
 *
 * @example
 * ```typescript
 * const count = Cell.source(0);
 * ```
 */
export class SourceCell extends Cell {
  /**
   * Creates a new Cell with the provided value.
   * @param {T} value
   * @param {Partial<CellOptions<T>>} [options]
   */
  constructor(value, options) {
    super();

    /** @protected */
    this.wvalue = value;
    this.options = options;
  }

  /**
   * Sets the value stored in the Cell and triggers an update.
   * @param {T} value
   */
  set(value) {
    const oldValue = this.wvalue;
    const opts = this.options;
    if (opts !== undefined && opts.equals !== undefined) {
      if (opts.equals(oldValue, value)) return;
    } else if (oldValue === value) {
      return;
    } else if (
      typeof oldValue === 'object' &&
      oldValue !== null &&
      typeof value === 'object' &&
      value !== null
    ) {
      if (compareObjects(oldValue, value, 0, undefined, null)) return;
    } else if (oldValue !== oldValue && value !== value) {
      return;
    }

    this.wvalue = value;
    if (this._subsHead === null && (this._flags & FLAG_HAS_EFFECTS) === 0) {
      return;
    }
    dispatchSourceChange(/** @type {any} */ (this));
  }
}

/**
 * Iteratively collects upstream AsyncCells in topological order (ancestors first).
 * Returns null if none are in flight, stamping `_cleanEpoch` on visited nodes.
 * @param {InternalAsync} root
 * @returns {InternalAsync[] | null}
 */
function collectPendingUpstreamOrder(root) {
  const epoch = ASYNC_START_EPOCH;
  /** @type {InternalAsync[]} */
  const order = [];
  const visited = new Set([root]);
  const nodeStack = [root];
  /** @type {Array<InternalDepLink | null>} */
  const edgeStack = [root._depsHead];
  let foundPending = false;

  while (nodeStack.length > 0) {
    const top = nodeStack.length - 1;
    let link = edgeStack[top];
    let pushed = false;
    while (link !== null) {
      const dep = link.dep;
      link = link.nextDep;
      if ((dep._flags & FLAG_ASYNC) === 0) continue;
      const asyncDep = /** @type {InternalAsync} */ (dep);
      if (asyncDep._inFlight === null && asyncDep._cleanEpoch === epoch) continue;
      if (!visited.has(asyncDep)) {
        visited.add(asyncDep);
        edgeStack[top] = link;
        if (asyncDep._inFlight !== null) foundPending = true;
        nodeStack.push(asyncDep);
        edgeStack.push(asyncDep._depsHead);
        pushed = true;
        break;
      }
    }
    if (!pushed) {
      const finished = /** @type {InternalAsync} */ (nodeStack.pop());
      edgeStack.pop();
      if (finished !== root) order.push(finished);
    }
  }

  if (!foundPending) {
    for (let i = 0; i < order.length; i++) order[i]._cleanEpoch = epoch;
    if (root._inFlight === null) root._cleanEpoch = epoch;
    return null;
  }
  return order;
}

/**
 * @template {*} out T - The type of the resolved async value.
 * @extends {DerivedCell<Promise<T>>}
 */
export class AsyncCell extends DerivedCell {
  /** @type {Set<AsyncCell<any>>} */
  #consumed = new Set();
  /** @type {undefined | (() => void)} */
  #abandonLastComputation;
  /** @type {AbortController | undefined} */
  #controller;
  /** @type {Promise<void>} */
  #pendingPromise;
  /** @type {undefined | (() => void)} */
  #resolvePending;

  /** @private @type {Map<Cell<any>, DepLink>} */
  _depMap = new Map();
  /** @private @type {number} */
  _asyncSourceCount = 0;
  /** @private @type {Promise<void> | null} */
  _inFlight = null;
  /** @protected @type {number} */
  _cleanEpoch = -1;

  /**
   * @protected
   * Aborts the current computation if one is running.
   * @returns {void}
   */
  abort() {
    this.#controller?.abort();
  }

  /**
   * Gets the AbortSignal for the current computation.
   * @protected
   * @returns {AbortSignal}
   */
  get _signal() {
    if (!this.#controller) {
      this.#controller = new AbortController();
    }
    return this.#controller.signal;
  }

  /**
   * A cell that indicates whether the async computation is currently running.
   * @type {SourceCell<boolean>}
   */
  pending = Cell.source(true);

  /**
   * A cell that holds any error thrown during the async computation.
   * Resets to `null` when a new computation starts.
   * @type {SourceCell<Error | null>}
   */
  error = Cell.source(null);

  /**
   * @param {(get: <T>(cell: Cell<T>) => T, signal: AbortSignal) => T | Promise<T>} fn
   * @param {boolean} [initialRunIsPlaceholder] When true, the first run is a
   *   placeholder (as with tasks) and is treated as already settled, so the
   *   next run notifies listeners and children like any later change.
   */
  constructor(fn, initialRunIsPlaceholder = false) {
    const initialState = /** @type {Promise<T>} */ (Promise.resolve(null));
    super(() => initialState);
    this._flags |= FLAG_ASYNC;
    if (this instanceof AsyncDerivedCell) {
      this._flags |= FLAG_ASYNC_DERIVED;
    }

    this.#pendingPromise = new Promise((resolve) => {
      this.#resolvePending = resolve;
    });
    let lastStablePromise = initialState;
    let lastStableValue = /** @type {T | null} */ (null);
    let runId = 0;

    const self = /** @type {InternalAsync} */ (/** @type {any} */ (this));

    this.computedFn = () => {
      if ((this._flags & FLAG_DISPOSED) !== 0) return this.wvalue;

      const currentRunId = ++runId;
      this.#consumed.clear();
      /** @type {Set<Cell<any>>} */
      const nextSources = new Set();
      let maxDepth = 0;

      /**
       * @template X
       * @param {Cell<X>} cell
       * @returns {X}
       */
      const get = (cell) => {
        if (currentRunId !== runId || (this._flags & FLAG_DISPOSED) !== 0) {
          return cell.peek();
        }

        const dep = /** @type {InternalCell} */ (/** @type {any} */ (cell));
        if ((dep._flags & FLAG_MAYBE_DIRTY) !== 0) pullDirty(dep);
        if ((dep._flags & FLAG_DISPOSED) === 0) {
          const depDepth = dep._depth;
          if (depDepth > maxDepth) maxDepth = depDepth;
          if (depDepth >= this._depth) {
            this._depth = depDepth + 1;
            if (this._subsHead !== null) propagateDepthIncrease(self);
          }
          if (!nextSources.has(cell)) {
            nextSources.add(cell);
            if (!this._depMap.has(cell)) {
              const tail = this._depsTail;
              const link = new DepLink(cell, this, tail, null);
              if (tail !== null) tail.nextDep = link;
              else this._depsHead = link;
              this._depsTail = link;
              appendSub(dep, /** @type {any} */ (link));
              this._depMap.set(cell, link);
              if ((dep._flags & FLAG_ASYNC) !== 0) {
                this._asyncSourceCount++;
                this._cleanEpoch = -1;
                if (this._subsHead !== null) ASYNC_START_EPOCH++;
              }
            }
          }
        }

        const value = cell.peek();
        if ((dep._flags & FLAG_ASYNC) !== 0 && value instanceof Promise) {
          value.then(() => {
            if (runId === currentRunId) {
              this.#consumed.add(/** @type {any} */ (cell));
            }
          });
        }
        return value;
      };

      const wasPending = this.pending.peek();
      const hadError = this.error.peek() !== null;
      if (!wasPending) {
        this.#pendingPromise = new Promise((resolve) => {
          this.#resolvePending = resolve;
        });
      }
      if (!wasPending && hadError) {
        Cell.batch(() => {
          this.pending.set(true);
          this.error.set(null);
        });
      } else if (!wasPending) {
        this.pending.set(true);
      } else if (hadError) {
        this.error.set(null);
      }
      if (currentRunId !== runId) return this.wvalue;

      this.#controller?.abort();
      this.#controller = new AbortController();
      markAsyncActive(self);

      let changed = false;
      let settled = false;
      /** @type {() => void} */
      let abandonComputation = () => {};
      const wasInitial = lastStablePromise === initialState;

      /** @param {any} [err] */
      const finishPending = (err) => {
        const resolvePending = this.#resolvePending;
        this.#resolvePending = undefined;
        try {
          if (err !== undefined) {
            Cell.batch(() => {
              this.pending.set(false);
              this.error.set(err);
            });
          } else {
            this.pending.set(false);
          }
        } finally {
          resolvePending?.();
        }
      };

      // A listener of `pending` or `error` can throw. Its error is still reported, but whoever
      // awaits this run must not be left waiting for it.
      /** @type {Promise<T>} */
      const current = new Promise((resolve) => {
        abandonComputation = () => {
          if (settled) return;
          settled = true;
          try {
            if (currentRunId === runId) finishPending();
          } finally {
            resolve(lastStablePromise);
          }
        };

        /** @param {T} value */
        const onFulfilled = (value) => {
          if (settled) return;
          settled = true;
          try {
            if (currentRunId === runId) {
              changed = !valuesEqual(lastStableValue, value);
              finishPending();
            }
          } finally {
            resolve(value);
          }
        };

        /** @param {any} error */
        const onRejected = (error) => {
          if (settled) return;
          settled = true;
          try {
            if (currentRunId === runId) finishPending(error);
          } finally {
            resolve(lastStablePromise);
          }
        };

        try {
          Promise.resolve(fn(get, this._signal)).then(onFulfilled, onRejected);
        } catch (error) {
          Promise.resolve().then(() => onRejected(error));
        }
      });

      this.wvalue = current;

      const inFlight = current.then((value) => {
        if (currentRunId !== runId || (this._flags & FLAG_DISPOSED) !== 0) {
          return;
        }

        try {
          for (const [source, link] of this._depMap) {
            if (!nextSources.has(source)) {
              unlinkBoth(/** @type {any} */ (link));
              this._depMap.delete(source);
              if ((/** @type {any} */ (source)._flags & FLAG_ASYNC) !== 0) {
                this._asyncSourceCount--;
              }
            }
          }
          // Derive depth from the live dependency list: depths recorded at
          // read time may be stale if a dependency got deeper mid-flight.
          let nextDepth = 1;
          for (let l = self._depsHead; l !== null; l = l.nextDep) {
            if (l.dep._depth >= nextDepth) nextDepth = l.dep._depth + 1;
          }
          if (nextDepth > this._depth) {
            this._depth = nextDepth;
            if (this._subsHead !== null) propagateDepthIncrease(self);
          } else {
            this._depth = nextDepth;
          }
          lastStableValue = value;
          lastStablePromise = current;

          if (!wasInitial && changed) {
            let scheduledAny = false;
            let markTop = 0;
            for (let link = self._subsHead; link !== null; link = link.nextSub) {
              const child = link.sub;
              if ((child._flags & FLAG_ASYNC_DERIVED) === 0) continue;
              if ((child._flags & FLAG_DISPOSED) !== 0) continue;
              const asyncChild = /** @type {InternalAsync} */ (child);
              if (asyncChild.pending.peek() && !asyncChild._hasConsumed(this)) {
                continue;
              }
              if (
                (asyncChild._flags & FLAG_MAYBE_DIRTY) === 0 &&
                asyncChild._subsHead !== null
              ) {
                MARK_STACK[markTop++] = asyncChild;
              }
              asyncChild._flags |= FLAG_MAYBE_DIRTY | FLAG_DIRTY;
              if ((asyncChild._flags & FLAG_SCHEDULED) === 0) {
                asyncChild._flags |= FLAG_SCHEDULED;
                enqueueCell(asyncChild, asyncChild._depth);
                scheduledAny = true;
              }
            }
            if (markTop > 0) markDownstreamFromStack(markTop);
            if (scheduledAny && !IS_UPDATING) {
              try {
                triggerUpdate();
              } catch (e) {
                console.error(e);
              }
            }
            const errorStart = cellErrors.length;
            this.update();
            if (cellErrors.length > errorStart) {
              console.error(new CellUpdateError(cellErrors.splice(errorStart)));
            }
          }
        } finally {
          if (this._inFlight === inFlight) {
            this._inFlight = null;
            markAsyncInactive(self);
          }
        }
      });

      this._inFlight = inFlight;
      this.#abandonLastComputation?.();
      this.#abandonLastComputation = abandonComputation;
      return this.wvalue;
    };

    if (initialRunIsPlaceholder) {
      const placeholder = /** @type {Promise<T>} */ (Promise.resolve(null));
      this.wvalue = placeholder;
      lastStablePromise = placeholder;
      // @ts-expect-error: wvalue is protected.
      this.pending.wvalue = false;
      this.#resolvePending?.();
      this.#resolvePending = undefined;
    } else {
      this.computedFn();
    }
  }

  /**
   * @protected
   * @param {AsyncCell<any>} parent
   * @returns {boolean}
   */
  _hasConsumed(parent) {
    return this.#consumed.has(parent);
  }

  /**
   * @param {InternalAsync[] | null} initialOrder
   * @returns {Promise<T>}
   */
  async #waitForReady(initialOrder) {
    const self = /** @type {InternalAsync} */ (/** @type {any} */ (this));
    let order = initialOrder;
    while (true) {
      let waited = false;
      if (order !== null) {
        for (let i = 0; i < order.length; i++) {
          const flight = order[i]._inFlight;
          if (flight !== null) {
            waited = true;
            try {
              await flight;
            } catch {}
          }
        }
        order = null;
      }
      if (this.pending.peek()) {
        waited = true;
        await this.#pendingPromise;
      }
      const ownFlight = this._inFlight;
      if (ownFlight !== null) {
        waited = true;
        try {
          await ownFlight;
        } catch {}
        continue;
      }
      if (
        (ACTIVE_ASYNC.size === 0 ||
          this._asyncSourceCount === 0 ||
          this._cleanEpoch === ASYNC_START_EPOCH ||
          this._depth <= MIN_ACTIVE_ASYNC_DEPTH) &&
        !this.pending.peek()
      ) {
        return this.wvalue;
      }
      if (ACTIVE_ASYNC.size > 0 && this._asyncSourceCount > 0) {
        order = collectPendingUpstreamOrder(self);
        if (order !== null) continue;
      }
      if (!this.pending.peek() || !waited) return this.wvalue;
    }
  }

  /**
   * Returns the current value of the async cell.
   * @returns {Promise<T>}
   */
  get() {
    if (activeDerived !== null) trackDependency(/** @type {any} */ (this));
    return this.peek();
  }

  [DisposeAsyncCell]() {
    this.#controller?.abort();
    this.#abandonLastComputation?.();
    if (this._inFlight !== null) {
      this._inFlight = null;
      markAsyncInactive(/** @type {any} */ (this));
    }
    this._depMap.clear();
    this._asyncSourceCount = 0;
  }

  /**
   * Returns the current value of the async cell without registering dependencies.
   * Like get(), this waits for upstream promises and pending state to resolve,
   * but it does not register this cell as a dependency of the calling context.
   * @returns {Promise<T>} A promise that resolves to the current value.
   */
  peek() {
    // A run that has resolved but not yet settled (_inFlight !== null) has
    // not become the cell's settled value; wait for its settle handler so
    // readers never see a value the cell may later discard.
    if (this.pending.peek() || this._inFlight !== null) {
      return this.#waitForReady(null);
    }
    if (
      ACTIVE_ASYNC.size === 0 ||
      this._asyncSourceCount === 0 ||
      this._cleanEpoch === ASYNC_START_EPOCH ||
      this._depth <= MIN_ACTIVE_ASYNC_DEPTH
    ) {
      return this.wvalue;
    }
    const order = collectPendingUpstreamOrder(/** @type {any} */ (this));
    return order === null ? this.wvalue : this.#waitForReady(order);
  }
}

/**
 * A derived cell that computes its value asynchronously.
 *
 * AsyncDerivedCell extends the reactive paradigm to asynchronous operations,
 * automatically re-running the async computation when dependencies change.
 * It provides built-in state management for loading and error states.
 *
 * Key features:
 * - Automatic dependency tracking via the `get` function
 * - Automatic cancellation of in-flight operations when dependencies change
 * - Built-in `pending` cell for loading state
 * - Built-in `error` cell for error handling
 * - Race condition prevention through AbortSignal
 *
 * @template {*} out T - The type of the resolved async value.
 * @extends {AsyncCell<T>}
 *
 * @example
 * ```javascript
 * const searchQuery = Cell.source('');
 *
 * const searchResults = Cell.derivedAsync(async (get, signal) => {
 *   const query = get(searchQuery);
 *   if (!query) return [];
 *
 *   const response = await fetch(`/api/search?q=${query}`, { signal });
 *   return response.json();
 * });
 *
 * // React to state changes
 * searchResults.pending.listen((loading) => {
 *   showSpinner(loading);
 * });
 *
 * searchResults.error.listen((error) => {
 *   if (error) showError(error.message);
 * });
 * ```
 */
export class AsyncDerivedCell extends AsyncCell {
  /**
   * Revalidates the async cell by recomputing its value.
   * This will abort any in-flight computation and start a new one.
   * @returns {void}
   */
  revalidate() {
    this.computedFn();
  }
}

/**
 * @template I, O
 * @typedef {(input: I, signal: AbortSignal) => Promise<O>} MutatorFn
 */

/**
 * A task cell that performs one-time asynchronous computations.
 *
 * AsyncTaskCell is designed for operations that should only execute when explicitly
 * triggered, unlike AsyncDerivedCell which re-computes automatically. This makes it
 * ideal for form submissions, button actions, or any user-triggered operations.
 *
 * Key features:
 * - Only executes when `runWith(input)` is called
 * - Does not deduplicate concurrent `runWith(input)` calls; each call creates
 *   an independent execution with no caching
 * - Built-in `pending` cell for loading state (false until first execution)
 * - Built-in `error` cell for error handling
 * - Supports cancellation via AbortSignal (concurrent cancellations must be
 *   handled in the task function)
 * - Can be used with Cell.composite for grouping multiple tasks
 *
 * @template {*} out I - The input type of the task function.
 * @template {*} out T - The type of the resolved async value.
 * @extends {AsyncCell<T>}
 *
 * @example
 * ```javascript
 * import { Cell } from '@adbl/cells';
 *
 * // Create a task for user login
 * const loginTask = Cell.task(async (credentials, signal) => {
 *   const response = await fetch('/api/login', {
 *     method: 'POST',
 *     headers: { 'Content-Type': 'application/json' },
 *     body: JSON.stringify(credentials),
 *     signal
 *   });
 *
 *   if (!response.ok) {
 *     throw new Error('Login failed');
 *   }
 *
 *   return response.json();
 * });
 *
 * // Execute the task
 * loginTask.runWith({ username: 'john', password: 'secret' });
 *
 * // Monitor states
 * loginTask.pending.listen((isPending) => {
 *   submitButton.disabled = isPending;
 *   submitButton.textContent = isPending ? 'Logging in...' : 'Login';
 * });
 *
 * loginTask.error.listen((error) => {
 *   if (error) {
 *     errorMessage.textContent = error.message;
 *   }
 * });
 *
 * loginTask.listen(async (promise) => {
 *   const user = await promise;
 *   console.log('Logged in as:', user.name);
 * });
 * ```
 *
 * @example
 * ```javascript
 * const fetchTask = Cell.task(async (id) => {
 *   console.log('Fetching user', id);
 *   await delay(1000);
 *   return { id, name: 'User ' + id };
 * });
 *
 * // Execute the task
 * const user = await fetchTask.runWith(1);
 * console.log(user.name);
 *
 * // Execute again - each call creates a new execution
 * const anotherUser = await fetchTask.runWith(2);
 * ```
 */
export class AsyncTaskCell extends AsyncCell {
  /** @param {MutatorFn<I, T>} fn */
  constructor(fn) {
    let currentInput = /** @type {I} */ (null);
    /** @type {boolean} */
    let hasInput = false;

    const computedFn = () => {
      if (!hasInput) return Promise.resolve(/** @type {T} */ (null));
      const capturedInput = currentInput;
      return fn(capturedInput, this._signal);
    };

    super(computedFn, true);

    this.update = this.update.bind(this);

    /**
     * Executes the task with the provided input.
     *
     * Each call to runWith creates a new execution of the task function.
     * Concurrent calls are not deduplicated or cached. If you need to cancel
     * work in progress, use the provided AbortSignal and handle it inside the
     * task function.
     *
     * @param {I extends undefined ? never : I} input - The input value to pass to the task function.
     * @returns {Promise<T | null>} A promise that resolves with the task result,
     *   or null if the task hasn't been executed yet.
     *
     * @example
     * ```javascript
     * const task = Cell.task(async (userId) => {
     *   const response = await fetch(`/api/users/${userId}`);
     *   return response.json();
     * });
     *
     * // Execute the task
     * const user = await task.runWith(123);
     * console.log(user.name);
     *
     * // Execute again with different input
     * const anotherUser = await task.runWith(456);
     * ```
     */
    this.runWith = (input) => {
      currentInput = input;
      hasInput = true;
      return this.computedFn();
    };
  }
}

/**
 * An error class that aggregates multiple errors thrown during a cell update cycle.
 *
 * This error is thrown when one or more errors are encountered while updating cells,
 * such as when running effect callbacks or computed updates. The `errors` property
 * contains an array of all the errors that occurred during the update cycle.
 *
 * @example
 * try {
 *   // Some cell update logic that may throw
 * } catch (e) {
 *   if (e instanceof CellUpdateError) {
 *     console.error('Multiple errors occurred:', e.errors);
 *   }
 * }
 */
export class CellUpdateError extends Error {
  /** @param {Error[]} errors */
  constructor(errors) {
    super('Errors occurred during cell update cycle');
    this.errors = errors;
  }
}

// --- High-Performance, Stack-Safe Deep Equality ---

const hasOwn = Object.prototype.hasOwnProperty;

/**
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
function valuesEqual(a, b) {
  if (a === b) return true;
  if (
    typeof a === 'object' &&
    a !== null &&
    typeof b === 'object' &&
    b !== null
  ) {
    return compareObjects(a, b, 0, undefined, null);
  }
  return a !== a && b !== b;
}

/**
 * @param {object} a
 * @param {object} b
 * @param {Map<object, Set<object>>} seen
 * @returns {boolean}
 */
function markSeen(a, b, seen) {
  const partners = seen.get(a);
  if (partners === undefined) {
    seen.set(a, new Set([b]));
    return false;
  }
  if (partners.has(b)) return true;
  partners.add(b);
  return false;
}

/**
 * @param {any} va
 * @param {any} vb
 * @param {number} nextDepth
 * @param {Map<object, Set<object>> | undefined} seen
 * @param {any[] | null} stack
 * @returns {boolean}
 */
function equalEntry(va, vb, nextDepth, seen, stack) {
  if (va === vb) return true;
  if (
    typeof va === 'object' &&
    va !== null &&
    typeof vb === 'object' &&
    vb !== null
  ) {
    if (stack !== null) {
      stack.push(va, vb);
      return true;
    }
    return compareObjects(va, vb, nextDepth, seen, null);
  }
  return va !== va && vb !== vb;
}

/**
 * @param {any} a
 * @param {any} b
 * @param {number} depth
 * @param {Map<object, Set<object>> | undefined} seen
 * @param {any[] | null} stack
 * @returns {boolean}
 */
function compareObjects(a, b, depth, seen, stack) {
  const ctor = a.constructor;
  if (ctor !== b.constructor) return false;

  if (ctor === Object) {
    if (depth >= 2) {
      if (seen === undefined) seen = new Map();
      if (markSeen(a, b, seen)) return true;
      if (stack === null && depth >= 64) {
        return runIterative(a, b, 0, seen);
      }
    }
    return comparePlainObject(a, b, depth + 1, seen, stack);
  }
  if (ctor === Array) return compareNonPlain(a, b, 1, depth, seen, stack);
  if (ctor === Date) return a.getTime() === b.getTime();
  if (ctor === RegExp) return a.source === b.source && a.flags === b.flags;
  if (ctor === Map) return compareNonPlain(a, b, 2, depth, seen, stack);
  if (ctor === Set) {
    if (a.size !== b.size) return false;
    for (const value of a) if (!b.has(value)) return false;
    return true;
  }

  if (typeof ctor !== 'function') return false;
  const proto = ctor.prototype;
  if (
    proto !== undefined &&
    Object.getPrototypeOf(proto) === Object.prototype
  ) {
    return false;
  }
  if (a instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof RegExp) return a.source === b.source && a.flags === b.flags;
  if (Array.isArray(a)) return compareNonPlain(a, b, 1, depth, seen, stack);
  if (a instanceof Map) return compareNonPlain(a, b, 2, depth, seen, stack);
  if (a instanceof Set) {
    if (a.size !== b.size) return false;
    for (const value of a) if (!b.has(value)) return false;
    return true;
  }
  return false;
}

/**
 * @param {any} a
 * @param {any} b
 * @param {number} kind 0 = plain object, 1 = array, 2 = map
 * @param {Map<object, Set<object>>} seen
 * @returns {boolean}
 */
function runIterative(a, b, kind, seen) {
  /** @type {any[]} */
  const work = [];
  const ok =
    kind === 0
      ? comparePlainObject(a, b, 64, seen, work)
      : compareContainer(a, b, kind, 64, seen, work);
  if (!ok) return false;
  while (work.length > 0) {
    const y = work.pop();
    const x = work.pop();
    if (!compareObjects(x, y, 64, seen, work)) return false;
  }
  return true;
}

/**
 * @param {any} a
 * @param {any} b
 * @param {number} kind 1 = array, 2 = map
 * @param {number} depth
 * @param {Map<object, Set<object>> | undefined} seen
 * @param {any[] | null} stack
 * @returns {boolean}
 */
function compareNonPlain(a, b, kind, depth, seen, stack) {
  if (depth >= 2) {
    if (seen === undefined) seen = new Map();
    if (markSeen(a, b, seen)) return true;
    if (stack === null && depth >= 64) return runIterative(a, b, kind, seen);
  }
  return compareContainer(a, b, kind, depth + 1, seen, stack);
}

/**
 * @param {any} a
 * @param {any} b
 * @param {number} nextDepth
 * @param {Map<object, Set<object>> | undefined} seen
 * @param {any[] | null} stack
 * @returns {boolean}
 */
function comparePlainObject(a, b, nextDepth, seen, stack) {
  let countA = 0;
  for (const key in a) {
    if (!hasOwn.call(a, key)) continue;
    countA++;
    if (!hasOwn.call(b, key)) return false;
    const va = a[key];
    const vb = b[key];
    if (va === vb) continue;
    if (
      typeof va === 'object' &&
      va !== null &&
      typeof vb === 'object' &&
      vb !== null
    ) {
      if (stack !== null) stack.push(va, vb);
      else if (!compareObjects(va, vb, nextDepth, seen, null)) return false;
    } else if (!(va !== va && vb !== vb)) {
      return false;
    }
  }
  let countB = 0;
  for (const key in b) if (hasOwn.call(b, key)) countB++;
  return countA === countB;
}

/**
 * @param {any} a
 * @param {any} b
 * @param {number} kind 1 = array, 2 = map
 * @param {number} nextDepth
 * @param {Map<object, Set<object>> | undefined} seen
 * @param {any[] | null} stack
 * @returns {boolean}
 */
function compareContainer(a, b, kind, nextDepth, seen, stack) {
  if (kind === 1) {
    const len = a.length;
    if (len !== b.length) return false;
    for (let i = 0; i < len; i++) {
      if (!equalEntry(a[i], b[i], nextDepth, seen, stack)) return false;
    }
    return true;
  }
  if (a.size !== b.size) return false;
  for (const [key, va] of a) {
    if (!b.has(key) || !equalEntry(va, b.get(key), nextDepth, seen, stack)) {
      return false;
    }
  }
  return true;
}

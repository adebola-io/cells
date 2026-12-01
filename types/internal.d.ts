import type { Cell, DerivedCell, AsyncCell, SourceCell } from '../library/classes.js';

export interface InternalDepLink {
  dep: InternalCell;
  sub: InternalDerived;
  prevDep: InternalDepLink | null;
  nextDep: InternalDepLink | null;
  prevSub: InternalDepLink | null;
  nextSub: InternalDepLink | null;
}

export interface InternalCell {
  _flags: number;
  _depth: number;
  _trackRun: number;
  _subsHead: InternalDepLink | null;
  _subsTail: InternalDepLink | null;
  _qNext: InternalCell | null;
  wvalue: any;
  update(): void;
  _removeEffect(node: any): void;
}

export interface InternalDerived extends InternalCell {
  _depsHead: InternalDepLink | null;
  _depsTail: InternalDepLink | null;
  _fn: () => any;
  _evaluate(): any;
  computedFn(): any;
}

export interface InternalAsync extends InternalDerived {
  _depMap: Map<Cell<any>, InternalDepLink>;
  _asyncSourceCount: number;
  _inFlight: Promise<void> | null;
  _activeDepth: number;
  _cleanEpoch: number;
  pending: SourceCell<boolean>;
  _hasConsumed(parent: AsyncCell<any>): boolean;
}

export type PublicCell = Cell<any>;
export type PublicDerived = DerivedCell<any>;

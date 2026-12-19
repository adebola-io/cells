export interface ReferenceItem {
  name: string;
  note: string;
}

export interface ReferenceGroup {
  title: string;
  items: ReferenceItem[];
}

export const REFERENCE_GROUPS: ReferenceGroup[] = [
  {
    title: 'Cell',
    items: [
      {
        name: 'source(value, options?)',
        note: 'Creates a mutable source cell. Pass options.equals to customize change detection.',
      },
      {
        name: 'derived(fn)',
        note: 'Creates a read-only cell computed from cells read inside fn.',
      },
      {
        name: 'derivedAsync(fn)',
        note: 'Creates an async derived cell. Passes (get, signal) to track dependencies and abort stale runs.',
      },
      {
        name: 'task(fn)',
        note: 'Creates a triggerable async task that runs on runWith(input) with cancellation support.',
      },
      {
        name: 'composite({ a, b })',
        note: 'Synchronizes multiple cells into one unit that waits for all inputs to settle.',
      },
      {
        name: 'batch(fn)',
        note: 'Defers downstream notifications until fn exits, preventing redundant runs.',
      },
      {
        name: 'context()',
        note: 'Creates a LocalContext for scoping and disposing dynamic cells and listeners.',
      },
      {
        name: 'runWithContext(context, fn)',
        note: 'Executes fn within context, binding any created derivations and listeners to it.',
      },
      {
        name: 'isCell(value)',
        note: 'Type guard that returns true if value is a Cell instance.',
      },
    ],
  },
  {
    title: 'Cell instance',
    items: [
      {
        name: 'get()',
        note: 'Returns the current value and tracks this cell as a dependency inside derivations.',
      },
      {
        name: 'peek()',
        note: 'Returns the current value without registering a dependency.',
      },
      {
        name: 'listen(fn, options?)',
        note: 'Subscribes to future changes and returns an unsubscribe function. Options: once, signal, priority.',
      },
      {
        name: 'runAndListen(fn, options?)',
        note: 'Runs fn immediately with the current value, then subscribes to future changes.',
      },
      {
        name: 'ignore(fn)',
        note: 'Removes a previously registered listener.',
      },
    ],
  },
  {
    title: 'SourceCell',
    items: [
      {
        name: 'set(value)',
        note: 'Updates the stored value and notifies dependents if it changed.',
      },
    ],
  },
  {
    title: 'AsyncCell',
    items: [
      {
        name: 'get()',
        note: 'Returns a Promise that resolves to the latest value.',
      },
      {
        name: 'pending',
        note: 'Boolean cell that is true while an async run is in flight.',
      },
      {
        name: 'error',
        note: 'Cell holding the latest Error from a failed run, or null.',
      },
      {
        name: 'revalidate()',
        note: 'Forces a derivedAsync cell to re-run and refresh its value.',
      },
      {
        name: 'runWith(input)',
        note: 'Triggers an AsyncTaskCell with input and returns a Promise for the result.',
      },
    ],
  },
  {
    title: 'Composite',
    items: [
      {
        name: 'values',
        note: 'Synchronized async cells matching each input key.',
      },
      {
        name: 'pending',
        note: 'Boolean cell that is true while any input cell is pending.',
      },
      {
        name: 'error',
        note: 'Cell holding the first error across all inputs, or null.',
      },
      {
        name: 'loaded',
        note: 'Boolean cell that becomes true once the initial load completes.',
      },
    ],
  },
];

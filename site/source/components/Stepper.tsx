import { Cell, type SourceCell } from 'retend';
import { MinusIcon, PlusIcon } from '@/components/Icons';

interface StepperProps {
  value: SourceCell<number>;
  min?: number;
  label?: string;
  onChange?: (next: number, prev: number) => void;
}

export function Stepper({
  value,
  min = 1,
  label = 'people',
  onChange,
}: StepperProps) {
  const atMin = Cell.derived(() => value.get() <= min);

  const decrement = () => {
    const prev = value.get();
    if (prev <= min) return;
    const next = prev - 1;
    onChange?.(next, prev);
    value.set(next);
  };

  const increment = () => {
    const prev = value.get();
    const next = prev + 1;
    onChange?.(next, prev);
    value.set(next);
  };

  return (
    <span class="st" role="group" aria-label={label}>
      <button
        type="button"
        class="m"
        aria-label="One fewer"
        disabled={atMin}
        onClick={decrement}
      >
        <MinusIcon />
      </button>
      <b class="n">{value}</b>
      <button
        type="button"
        class="p"
        aria-label="One more"
        onClick={increment}
      >
        <PlusIcon />
      </button>
    </span>
  );
}

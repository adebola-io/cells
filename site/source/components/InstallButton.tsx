import { Cell, onSetup } from 'retend';
import { CheckIcon, CopyIcon } from '@/components/Icons';

interface InstallButtonProps {
  command?: string;
}

export function InstallButton({
  command = 'npm install @adbl/cells',
}: InstallButtonProps) {
  const copied = Cell.source(false);
  let resetTimer: ReturnType<typeof setTimeout> | undefined;

  const state = Cell.derived(() => (copied.get() ? 'copied' : 'rest'));
  const label = Cell.derived(() =>
    copied.get() ? 'Copied install command' : `Copy "${command}"`
  );

  const handleCopy = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(command).catch(() => {});
    }
    copied.set(true);
    if (resetTimer !== undefined) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      copied.set(false);
    }, 2000);
  };

  onSetup(() => {
    return () => {
      if (resetTimer !== undefined) clearTimeout(resetTimer);
    };
  });

  return (
    <button
      type="button"
      class="ib"
      data-state={state}
      aria-label={label}
      onClick={handleCopy}
    >
      <code>{command}</code>
      <CopyIcon />
      <CheckIcon />
    </button>
  );
}

interface MethodRowProps {
  name: string;
  note: string;
}

export function MethodRow({ name, note }: MethodRowProps) {
  return (
    <div class="mt">
      <code>{name}</code>
      <p>{note}</p>
    </div>
  );
}

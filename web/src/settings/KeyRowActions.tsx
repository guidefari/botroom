import { Button } from '@/components/ui/button';

export function KeyRowActions({
  saved,
  busy,
  addLabel,
  canAdd,
  targetLabel,
  onEdit,
  onRemove,
}: {
  saved: boolean;
  busy: boolean;
  addLabel: string;
  canAdd: boolean;
  targetLabel?: string;
  onEdit: () => void;
  onRemove: () => void;
}) {
  if (!saved)
    return (
      <Button
        disabled={busy || !canAdd}
        aria-label={targetLabel ? `${addLabel} for ${targetLabel}` : undefined}
        onClick={onEdit}
      >
        {addLabel}
      </Button>
    );
  return (
    <>
      <Button
        variant="outline"
        disabled={busy}
        aria-label={targetLabel ? `Replace ${targetLabel} key` : undefined}
        onClick={onEdit}
      >
        Replace
      </Button>
      <Button
        variant="destructive"
        disabled={busy}
        aria-label={targetLabel ? `Remove ${targetLabel} key` : undefined}
        onClick={onRemove}
      >
        Remove
      </Button>
    </>
  );
}

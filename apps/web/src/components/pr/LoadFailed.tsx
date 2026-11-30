import { Button, Notice } from '../ui/index.ts';

/** Something could not be loaded; it can be tried again. */
export function LoadFailed({ message, onRetry, className }: { message: string; onRetry: () => void; className?: string }) {
  return (
    <Notice
      tone="danger"
      role="alert"
      className={className}
      action={
        <Button variant="ghost" size="sm" className="-my-1 h-6" onClick={onRetry}>
          Retry
        </Button>
      }
    >
      <span className="[overflow-wrap:anywhere]">{message}</span>
    </Notice>
  );
}

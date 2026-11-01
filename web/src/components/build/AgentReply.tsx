// The owner's reply box to a top-level Build agent: under its transcript (Build › Agents) and in a ticket's decision bar
// when the agent waits for input. When it shows is one explicit rule (buildModel.replyBoxShown); refusals come back from
// the server as typed codes with a message and are shown as they are.
import { useState } from 'react';
import { api } from '../../api.ts';
import { toast } from '../../store.ts';
import type { AgentNode } from '../../types.ts';
import { Button, cx } from '../../ui/index.ts';
import { is } from '../../shortcuts.ts';
import { replyBoxShown } from '../../buildModel.ts';
import { nodeLabel } from './shared.tsx';

export function AgentReply({ node, running, className }: { node: AgentNode; running: readonly string[]; className?: string }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!replyBoxShown(node, running)) return <p className="hint tr-note">{nodeLabel(node)} is not running; messages reach running agents only.</p>;
  const send = async () => {
    if (!text.trim()) return;
    setBusy(true); setError(null);
    try { const r = await api.messageAgent(node.id, text.trim()); setText(''); toast(r.via === 'cto_chat' ? 'Sent to the CTO chat' : 'Sent', 'info'); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <form className={cx('tr-reply', className)} onSubmit={e => { e.preventDefault(); void send(); }}>
      <textarea className="control" rows={2} value={text} placeholder={`Message ${nodeLabel(node).toLowerCase()}…`} aria-label={`Message ${nodeLabel(node)}`}
        onChange={e => setText(e.target.value)} onKeyDown={e => { if (is('agent.reply', e)) { e.preventDefault(); void send(); } }} />
      <div className="row">
        {error && <span className="is-error tr-reply-error" role="alert">Not sent: {error}</span>}
        <span className="spacer" />
        <Button size="sm" type="submit" variant={node.state === 'waiting_input' ? 'primary' : undefined} loading={busy} disabled={!text.trim()}>Send</Button>
      </div>
      {node.kind === 'worker' && <p className="hint">Changes the worker makes after your message belong to its next output.</p>}
    </form>
  );
}

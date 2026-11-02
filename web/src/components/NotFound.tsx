// The not-found page: a URL that is none of the app's routes (routes.ts isKnownPath — a fixed list of patterns). It says
// so and offers the way back, instead of quietly opening another page. A known kind of URL whose object is missing (a
// ticket, an agent, a project) is not this page: it redirects to the nearest valid page with a toast (store.ts).
import { activeProject, openInbox, switchProject, toast, useStore } from '../store.ts';
import { Button, EmptyState, PageHeader } from '../ui/index.ts';

export function NotFoundPage() {
  const project = useStore(activeProject);
  const path = typeof location === 'undefined' ? '' : location.pathname;
  const back = () => { if (project) void switchProject(project.id, undefined, { history: 'push' }).catch(e => toast((e as Error).message)); };
  return (
    <main className="chat page-main" aria-label="Page not found">
      <PageHeader title="Page not found" />
      <div className="page-scroll">
        <EmptyState title="There is no page at this address" action={project ? (
          <span className="row">
            <Button size="sm" variant="primary" onClick={back}>Open {project.name}</Button>
            <Button size="sm" onClick={() => openInbox()}>Inbox</Button>
          </span>
        ) : undefined}>
          <code className="nf-path">{path}</code>
        </EmptyState>
      </div>
    </main>
  );
}

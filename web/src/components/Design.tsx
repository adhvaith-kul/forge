// Design: the stage between Define (requirements and specs) and Plan (the roadmap). Milestone S3 brings the UI/UX designer
// here: a living design document (flows, screens, components, accessibility) and HTML/CSS mockups in a sandboxed preview,
// approved by the owner. Until then the stage shows what it will hold.
import { openStage, useStore } from '../store.ts';
import { Card, EmptyState, LinkButton } from '../ui/index.ts';

export function DesignView() {
  const project = useStore(s => s.projects.find(p => p.id === s.activeProjectId));
  return (
    <main className="chat work-main design-main" aria-label="Design">
      <header className="chat-head">
        <div className="chat-title">
          <span className="group-title">Design</span>
          {project && <span className="usage-sub">{project.name}</span>}
        </div>
      </header>
      <div className="work-scroll">
        <div className="work-inner">
          <Card title="The UI/UX designer arrives here" label="Design stage">
            <EmptyState icon="doc" title="Not started">
              Once a spec is approved in <LinkButton size="sm" onClick={() => openStage('define')}>Define</LinkButton>, the designer turns it into user
              flows, screens, components and accessibility notes, with mockups you can click through. Approved designs then feed
              the roadmap in <LinkButton size="sm" onClick={() => openStage('plan')}>Plan</LinkButton>.
            </EmptyState>
          </Card>
        </div>
      </div>
    </main>
  );
}

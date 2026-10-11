import { Button } from '@openzeppelin/ui-components';
import { useEffect, useMemo, useState } from 'react';
import { Card } from '../../../ui/Card';
import { ErrorState } from '../../../ui/States';
import { usePageHeadingFocus } from '../../../ui/usePageHeadingFocus';
import { DOCS_HOME, flowHash, flowIdOf, isFlowsHash } from '../routes';
import { flows, type DamlFlow } from './catalog';
import { Diagram } from './Diagram';
import { parseFlow } from './source';

/** The flow the URL names, kept in step with hash changes; an unknown id shows the first flow. */
function useFlow(): DamlFlow {
  const [id, setId] = useState(() => flowIdOf(window.location.hash));
  useEffect(() => {
    const sync = () => {
      if (isFlowsHash(window.location.hash)) setId(flowIdOf(window.location.hash));
    };
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);
  const flow = flows.find((item) => item.id === id) ?? flows[0]!;
  // An unknown id shows the first flow, and the URL says so without adding a history entry.
  useEffect(() => {
    const { hash, pathname, search } = window.location;
    const named = flowIdOf(hash);
    if (isFlowsHash(hash) && named && named !== flow.id)
      window.history.replaceState(null, '', pathname + search + flowHash(flow.id));
  }, [flow.id, id]);
  return flow;
}

/** The Daml flow diagrams, rendered in the browser from `docs/flows/*.puml`. */
export function FlowsPage() {
  const heading = usePageHeadingFocus();
  const flow = useFlow();
  const parsed = useMemo(() => {
    try {
      return { document: parseFlow(flow) };
    } catch (error) {
      return { error: error instanceof Error ? error : new Error(String(error)) };
    }
  }, [flow]);
  return (
    <div className="daml-flows flex min-h-0 flex-1 flex-col">
      <header className="docs-diagram-header">
        <div className="docs-heading">
          <nav aria-label="Breadcrumb">
            <a href={DOCS_HOME} className="docs-back-link">
              Docs
            </a>
          </nav>
          <span className="text-muted-foreground" aria-hidden="true">
            /
          </span>
          <h1 ref={heading} tabIndex={-1}>
            Daml flows
          </h1>
        </div>
        <nav className="docs-diagram-nav" aria-label="Flows">
          {flows.map((item) => (
            <Button
              key={item.id}
              size="sm"
              variant={item.id === flow.id ? 'default' : 'ghost'}
              aria-current={item.id === flow.id ? 'page' : undefined}
              onClick={() => {
                window.location.hash = flowHash(item.id);
              }}
            >
              {item.title}
            </Button>
          ))}
        </nav>
      </header>
      {parsed.document ? (
        <Diagram key={flow.id} flow={flow} document={parsed.document} />
      ) : (
        <div className="p-4">
          <Card padded>
            <ErrorState error={parsed.error!} />
          </Card>
        </div>
      )}
    </div>
  );
}

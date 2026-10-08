import { DOCS_HOME } from '../routes';
import { Atlas } from './Atlas';
import './atlas.css';

/**
 * The Architecture Atlas docs page. Its breadcrumb shares the Atlas toolbar
 * row, so the diagram keeps the height.
 */
export function AtlasPage() {
  return (
    <Atlas
      heading={
        <div className="docs-heading">
          <nav aria-label="Breadcrumb">
            <a href={DOCS_HOME} className="docs-back-link">
              Docs
            </a>
          </nav>
          <span className="text-muted-foreground" aria-hidden="true">
            /
          </span>
          <h1>Architecture Atlas</h1>
        </div>
      }
    />
  );
}

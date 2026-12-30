import type { ReactNode } from "react";
import type { PaneId } from "@/lib/pane-store";
import { ChevronIcon } from "./choreo-icons";

interface PaneHeaderProps {
  pane: PaneId;
  label: string;
  summary?: string;
  action?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
}

export function PaneHeader(props: PaneHeaderProps) {
  const { pane, label, summary, action, expanded, onToggle } = props;
  return <div className="pane-header">
    <button
      type="button"
      className="pane-toggle"
      data-pane={pane}
      aria-expanded={expanded}
      aria-controls={`pane-${pane}-body`}
      onClick={onToggle}
    >
      <span className="pane-label">{label}</span>
      {summary ? <span className="pane-summary" title={summary}>{" · "}{summary}</span> : null}
      <ChevronIcon />
    </button>
    {action}
  </div>;
}

interface PaneBodyProps {
  pane: PaneId;
  expanded: boolean;
  children: ReactNode;
}

export function PaneBody(props: PaneBodyProps) {
  const { pane, expanded, children } = props;
  return <div
    id={`pane-${pane}-body`}
    className="pane-body"
    data-pane={pane}
    data-expanded={expanded}
    aria-hidden={expanded ? undefined : true}
    inert={!expanded}
  >
    <div className="pane-body-inner">
      <div className="pane-body-content">{children}</div>
    </div>
  </div>;
}

import type { ReactNode } from "react";
import type { PaneId } from "@/lib/pane-store";
import { ChevronIcon } from "./choreo-icons";

interface PaneHeaderProps {
  pane: PaneId;
  label: string;
  summary?: string;
  icon?: ReactNode;
  action?: ReactNode;
  expanded: boolean;
  controlsId: string;
  onToggle: () => void;
}

export function PaneHeader(props: PaneHeaderProps) {
  const { pane, label, summary, icon, action, expanded, controlsId, onToggle } = props;
  return <div className="pane-header">
    <button
      type="button"
      className="pane-toggle"
      data-pane={pane}
      aria-expanded={expanded}
      aria-controls={controlsId}
      onClick={onToggle}
    >
      {icon}
      <span className="pane-label">{label}</span>
      {summary ? <span className="pane-summary" title={summary}>{" · "}{summary}</span> : null}
      <ChevronIcon />
    </button>
    {action}
  </div>;
}

interface PaneBodyProps {
  pane: PaneId;
  id: string;
  expanded: boolean;
  children: ReactNode;
}

export function PaneBody(props: PaneBodyProps) {
  const { pane, id, expanded, children } = props;
  return <div
    id={id}
    className="pane-body"
    data-pane={pane}
    data-expanded={expanded}
    aria-hidden={!expanded}
    inert={!expanded}
  >
    <div className="pane-body-inner">
      <div className="pane-body-content">{children}</div>
    </div>
  </div>;
}

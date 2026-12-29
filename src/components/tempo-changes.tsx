import { useEffect, useState } from "react";
import type { TempoSegment } from "@/lib/types";
import { formatBpm, formatPreciseTime, parseTempoBpm } from "./choreo-format";

interface TempoChangesProps {
  segments: TempoSegment[];
  currentTime: number;
  currentBpm: number | null;
  disabled: boolean;
  onAdd: (time: number, bpm: number) => void;
  onEdit: (index: number, bpm: number) => void;
  onDelete: (index: number) => void;
}

interface TempoChangeAddFormProps {
  currentTime: number;
  initialBpm: number | null;
  onAdd: (time: number, bpm: number) => void;
  onCancel: () => void;
}

function TempoChangeAddForm(props: TempoChangeAddFormProps) {
  const { currentTime, initialBpm, onAdd, onCancel } = props;
  const [addBpmInput, setAddBpmInput] = useState(initialBpm ? formatBpm(initialBpm) : "");
  const submitAdd = () => {
    const bpm = parseTempoBpm(addBpmInput);
    if (bpm === null) return;
    onAdd(currentTime, bpm);
    onCancel();
  };
  return <div className="tempo-change-add">
    <label>
      <span>At {formatPreciseTime(currentTime)}</span>
      <input
        aria-label="BPM for new tempo change"
        type="number"
        inputMode="numeric"
        enterKeyHint="done"
        min="30"
        max="300"
        value={addBpmInput}
        placeholder="—"
        autoFocus
        onChange={(event) => setAddBpmInput(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") submitAdd(); }}
      />
    </label>
    <button className="primary" disabled={parseTempoBpm(addBpmInput) === null} onClick={submitAdd}>Add</button>
    <button onClick={onCancel}>Cancel</button>
  </div>;
}

export function TempoChanges(props: TempoChangesProps) {
  const { segments, currentTime, currentBpm, disabled, onAdd, onEdit, onDelete } = props;
  const [adding, setAdding] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editBpmInput, setEditBpmInput] = useState("");
  const [confirmDeleteIndex, setConfirmDeleteIndex] = useState<number | null>(null);

  useEffect(() => {
    if (editingIndex !== null && editingIndex >= segments.length) setEditingIndex(null);
    if (confirmDeleteIndex !== null && confirmDeleteIndex >= segments.length) setConfirmDeleteIndex(null);
  }, [confirmDeleteIndex, editingIndex, segments.length]);

  const beginAdd = () => {
    setEditingIndex(null);
    setConfirmDeleteIndex(null);
    setAdding(true);
  };

  const beginEdit = (index: number, bpm: number) => {
    setAdding(false);
    setConfirmDeleteIndex(null);
    setEditingIndex(index);
    setEditBpmInput(String(Math.round(bpm)));
  };

  const submitEdit = (index: number) => {
    const bpm = parseTempoBpm(editBpmInput);
    if (bpm === null) return;
    onEdit(index, bpm);
    setEditingIndex(null);
    setEditBpmInput("");
  };

  return <div className="tempo-changes">
    <div className="tempo-changes-heading">
      <span>TEMPO CHANGES</span>
      <button disabled={disabled || adding} onClick={beginAdd}>Add change here</button>
    </div>
    {adding && <TempoChangeAddForm currentTime={currentTime} initialBpm={currentBpm} onAdd={onAdd} onCancel={() => setAdding(false)} />}
    {segments.length === 0 ? <p className="tempo-changes-empty">No tempo yet — detect or enter a BPM.</p> : <ol>
      {segments.map((segment, index) => <li key={`${segment.startTime}-${index}`}>
        {editingIndex === index ? <div className="tempo-segment-edit">
          <span className="tempo-segment-time">{formatPreciseTime(segment.startTime)}</span>
          <input
            aria-label={`BPM from ${formatPreciseTime(segment.startTime)}`}
            type="number"
            inputMode="numeric"
            enterKeyHint="done"
            min="30"
            max="300"
            value={editBpmInput}
            autoFocus
            onChange={(event) => setEditBpmInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitEdit(index);
              if (event.key === "Escape") setEditingIndex(null);
            }}
          />
          <button className="primary" disabled={parseTempoBpm(editBpmInput) === null} onClick={() => submitEdit(index)}>Save</button>
          <button onClick={() => setEditingIndex(null)}>Cancel</button>
        </div> : <>
          <div className="tempo-segment-info">
            <span className="tempo-segment-time">{formatPreciseTime(segment.startTime)}</span>
            <strong className="tempo-segment-bpm">{formatBpm(segment.bpm)} BPM</strong>
          </div>
          {index > 0 && <button className="tempo-segment-edit-button" aria-label={`Edit tempo from ${formatPreciseTime(segment.startTime)}`} onClick={() => beginEdit(index, segment.bpm)}>Edit</button>}
          {index > 0 && <button
            className={`tempo-segment-delete ${confirmDeleteIndex === index ? "confirming" : ""}`}
            aria-label={confirmDeleteIndex === index ? `Confirm deleting tempo change at ${formatPreciseTime(segment.startTime)}` : `Delete tempo change at ${formatPreciseTime(segment.startTime)}`}
            onBlur={() => setConfirmDeleteIndex((current) => (current === index ? null : current))}
            onClick={() => {
              if (confirmDeleteIndex === index) {
                setConfirmDeleteIndex(null);
                onDelete(index);
              } else {
                setConfirmDeleteIndex(index);
              }
            }}
          >{confirmDeleteIndex === index ? "Delete?" : "×"}</button>}
        </>}
      </li>)}
    </ol>}
  </div>;
}

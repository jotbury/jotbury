import { useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type CsvImportDryRunResponse,
  type CsvImportResultResponse,
  type DatabaseProperty,
} from '../api.ts';
import { PROPERTY_TYPE_LABELS } from './utils.ts';
import './csv-import.css';

const MAX_BYTES = 5 * 1024 * 1024;
const IMPORTABLE_NEW_TYPES = [
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone',
] as const;

type Phase = 'pick' | 'mapping' | 'done';

export function CsvImportDialog({
  databaseId,
  properties,
  locked = false,
  onImported,
  onClose,
}: {
  databaseId: string;
  properties: DatabaseProperty[];
  /** The database takes new rows but no new properties: unmatched columns can only be ignored or mapped. */
  locked?: boolean;
  onImported: () => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<Phase>('pick');
  const [fileName, setFileName] = useState('');
  const [csvText, setCsvText] = useState('');
  const [dryRun, setDryRun] = useState<CsvImportDryRunResponse | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CsvImportResultResponse | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function handleFile(file: File) {
    setError(null);
    if (file.size > MAX_BYTES) {
      setError(`File is larger than 5 MB (${(file.size / 1024 / 1024).toFixed(1)} MB).`);
      return;
    }
    const text = await file.text();
    setFileName(file.name);
    setCsvText(text);
    setBusy(true);
    try {
      const res = await api.csvImportDryRun(databaseId, text);
      setDryRun(res);
      const init: Record<string, string> = {};
      for (const col of res.columns) {
        const match = properties.find((p) => p.name.toLowerCase() === col.toLowerCase());
        if (match) {
          init[col] = match.id;
        } else if (!locked) {
          const guess =
            res.suggestions.find((s) => s.column === col)?.suggestedType ?? 'text';
          init[col] = `new:${guess}:${col}`;
        }
      }
      setMapping(init);
      setPhase('mapping');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the CSV file.');
    } finally {
      setBusy(false);
    }
  }

  function mappingValue(col: string): string {
    return mapping[col] ?? '';
  }

  async function submit() {
    if (!dryRun) return;
    setBusy(true);
    setError(null);
    try {
      const mappingObj: Record<string, string | null> = {};
      for (const col of dryRun.columns) {
        const v = mapping[col];
        mappingObj[col] = v === undefined || v === '' ? null : v;
      }
      const res = await api.csvImport(databaseId, mappingObj, csvText);
      setResult(res);
      setPhase('done');
      if (res.imported > 0) onImported();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Import failed.';
      setError(msg);
      // The API returns row-level validation errors as a 400 with a JSON body.
      if (err instanceof ApiError && err.payload && typeof err.payload === 'object') {
        const p = err.payload as CsvImportResultResponse;
        if (Array.isArray(p.errors)) {
          setResult(p);
          setPhase('done');
          return;
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="db-csv-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        className="db-csv-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Import CSV"
      >
        <div className="db-csv-head">
          <span className="db-csv-title">Import CSV</span>
          <button type="button" className="db-btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        {phase === 'pick' && (
          <div className="db-csv-body">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv,text/plain"
              className="db-csv-file-input"
              aria-label="Choose a CSV file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
              }}
            />
            <p className="db-csv-hint">
              The first row is used as the header. Maximum 5 MB and 20,000 rows.
            </p>
            {error && (
              <div className="db-inline-error" role="alert">
                {error}
              </div>
            )}
            <div className="db-csv-footer">
              <button type="button" className="db-btn-sm" onClick={onClose}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {phase === 'mapping' && dryRun && (
          <div className="db-csv-body">
            <p className="db-csv-file-name">
              {fileName} · {dryRun.totalRows} row{dryRun.totalRows === 1 ? '' : 's'}
            </p>
            <div className="db-csv-mapping" role="table" aria-label="Column mapping">
              <div className="db-csv-mapping-row db-csv-mapping-head" role="row">
                <span role="columnheader">CSV column</span>
                <span role="columnheader">Import as</span>
              </div>
              {dryRun.columns.map((col) => (
                <div key={col} className="db-csv-mapping-row" role="row">
                  <span role="cell" className="db-csv-col-name">
                    {col || '(empty)'}
                  </span>
                  <select
                    role="cell"
                    className="db-select-sm"
                    aria-label={`Mapping for ${col}`}
                    value={mappingValue(col)}
                    onChange={(e) => setMapping((prev) => ({ ...prev, [col]: e.target.value }))}
                  >
                    <option value="">Ignore</option>
                    <optgroup label="Existing property">
                      {properties
                        .filter((p) => p.type !== 'title')
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({PROPERTY_TYPE_LABELS[p.type]})
                          </option>
                        ))}
                    </optgroup>
                    {!locked && (
                      <optgroup label="New property">
                        {IMPORTABLE_NEW_TYPES.map((t) => (
                          <option key={t} value={`new:${t}:${col}`}>
                            New {PROPERTY_TYPE_LABELS[t]}: {col}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>
              ))}
            </div>

            <div className="db-csv-preview" role="table" aria-label="Preview (first 20 rows)">
              <div className="db-csv-mapping-row db-csv-mapping-head" role="row">
                {dryRun.columns.map((c, i) => (
                  <span key={i} role="columnheader">
                    {c || '(empty)'}
                  </span>
                ))}
              </div>
              {dryRun.rows.map((row, i) => (
                <div key={i} className="db-csv-mapping-row" role="row">
                  {dryRun.columns.map((_, ci) => (
                    <span key={ci} role="cell">
                      {row[ci] ?? ''}
                    </span>
                  ))}
                </div>
              ))}
            </div>

            {error && (
              <div className="db-inline-error" role="alert">
                {error}
              </div>
            )}
            <div className="db-csv-footer">
              <button type="button" className="db-btn-sm" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="db-btn-sm db-btn-primary"
                disabled={busy}
                onClick={() => void submit()}
              >
                {busy ? 'Importing…' : `Import ${dryRun.totalRows} rows`}
              </button>
            </div>
          </div>
        )}

        {phase === 'done' && result && (
          <div className="db-csv-body">
            <p className="db-csv-summary-line">
              {result.imported > 0
                ? `Imported ${result.imported} row${result.imported === 1 ? '' : 's'}.`
                : 'No rows were imported.'}
              {result.newProperties > 0 && ` ${result.newProperties} new propert${result.newProperties === 1 ? 'y' : 'ies'}.`}
              {result.newOptions > 0 && ` ${result.newOptions} new options.`}
            </p>
            {result.errors.length > 0 && (
              <div className="db-csv-errors" role="alert">
                <p className="db-csv-errors-title">Row errors (nothing is imported for these lines):</p>
                <ul>
                  {result.errors.slice(0, 20).map((e, i) => (
                    <li key={i}>
                      Line {e.line}
                      {e.column ? ` · ${e.column}` : ''}: {e.error}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="db-csv-footer">
              <button type="button" className="db-btn-sm db-btn-primary" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

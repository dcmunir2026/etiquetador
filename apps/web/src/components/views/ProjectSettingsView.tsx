'use client';

import { useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import type { ProjectSettings } from '@/lib/queries';
import {
  updateProjectQualThreshold, updateProjectThreshold, type ActionResult,
} from '@/app/actions/projects';
import { pct } from './shared';

/**
 * Per-project settings: identity (read-only) and validation parameters.
 *
 * Each validation carries its own discrepancy threshold — the
 * quantitative one counts disagreements between annotators, the
 * qualitative one counts the labels the validator had to correct — and
 * each is edited by the roles that run that validation.
 */
export function ProjectSettingsView({
  settings,
  canEdit,
}: {
  settings: ProjectSettings;
  canEdit: boolean;
}) {
  return (
    <div className="page">
      <h1>Ajustes del proyecto</h1>
      <p className="lead">
        Parámetros que afectan a las validaciones de los paquetes del proyecto{' '}
        <b>{settings.name}</b>.
      </p>

      <div className="card" style={{ padding: '14px 16px', marginBottom: 18 }}>
        <h3>Identidad</h3>
        <dl style={{ display: 'grid', gridTemplateColumns: '140px 1fr', rowGap: 6, margin: 0 }}>
          <dt style={{ color: 'var(--ink-3)', fontSize: 12.5 }}>Nombre</dt>
          <dd style={{ margin: 0 }}>{settings.name}</dd>
          <dt style={{ color: 'var(--ink-3)', fontSize: 12.5 }}>Slug</dt>
          <dd style={{ margin: 0, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
            {settings.slug}
          </dd>
          <dt style={{ color: 'var(--ink-3)', fontSize: 12.5 }}>Descripción</dt>
          <dd style={{ margin: 0 }}>{settings.description ?? <em style={{ color: 'var(--ink-3)' }}>—</em>}</dd>
          <dt style={{ color: 'var(--ink-3)', fontSize: 12.5 }}>Estado</dt>
          <dd style={{ margin: 0 }}>{settings.status === 'active' ? 'Activo' : 'Archivado'}</dd>
        </dl>
      </div>

      <div className="card" style={{ padding: '14px 16px' }}>
        <h3>Validación</h3>

        <div style={{ marginTop: 12, paddingBottom: 16, borderBottom: '1px solid var(--line-soft)' }}>
          <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em',
                        color: 'var(--ink-3)', fontWeight: 600, marginBottom: 8 }}>
            Cuantitativa
          </div>
          <ThresholdField
            id="threshold-input"
            label="Umbral de discrepancia"
            hint={
              <>
                Porcentaje de valoraciones discrepantes a partir del cual un paquete se marca
                como <code>fail</code> y se devuelve al equipo de etiquetado.
                Valor por defecto: 12%.
              </>
            }
            value={settings.discrepancyThreshold}
            canEdit={canEdit}
            onSave={(percent) => updateProjectThreshold(settings.id, percent)}
          />
        </div>

        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em',
                        color: 'var(--ink-3)', fontWeight: 600, marginBottom: 8 }}>
            Cualitativa
          </div>
          <ThresholdField
            id="qual-threshold-input"
            label="Umbral de discrepancia"
            hint={
              <>
                Porcentaje de etiquetas del 10% revisado que el validador puede corregir sin
                pasarse. A partir de aquí el equipo queda marcado como por encima de lo admitido
                en la validación cualitativa.
                Valor por defecto: 12%.
              </>
            }
            value={settings.qualDiscrepancyThreshold}
            canEdit={canEdit}
            onSave={(percent) => updateProjectQualThreshold(settings.id, percent)}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * One threshold: the percentage box, its explanation and its own save
 * button.
 *
 * The threshold is shown as a percentage so the user types 12, not 0.12.
 * Internal storage is the fraction (numeric(4,3)) — see getProjectSettings.
 */
function ThresholdField({ id, label, hint, value, canEdit, onSave }: {
  id: string;
  label: string;
  hint: ReactNode;
  /** Current value, as a fraction (0.12 = 12%). */
  value: number;
  canEdit: boolean;
  onSave: (percent: number) => Promise<ActionResult>;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();

  const [percent, setPercent] = useState<string>(String(Math.round(value * 1000) / 10));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const numeric = Number(percent);
  const valid = Number.isFinite(numeric) && numeric > 0 && numeric < 100;
  // ±0.05% counts as "unchanged" so typing "12.0" doesn't disable save.
  const currentPct = Math.round(value * 1000) / 10;
  const dirty = valid && Math.abs(numeric - currentPct) >= 0.05;
  const disabled = !canEdit || busy || !dirty;

  async function submit() {
    if (!valid) {
      setError('Introduce un valor entre 1 y 99.');
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(false);
    const res = await onSave(numeric);
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setSaved(true);
    // Refresh the server tree so consumers (DiscrepanciasView, QuantValidationView,
    // ValidacionView, Reporte) pick up the new threshold on the next render —
    // the server action already revalidates the layout, but a refresh keeps
    // the local UI in sync.
    startTransition(() => router.refresh());
  }

  return (
    <div>
      <label htmlFor={id} style={{ fontSize: 12.5, fontWeight: 600 }}>
        {label}
      </label>
      <p style={{ fontSize: 12, color: 'var(--ink-3)', margin: '4px 0 8px' }}>{hint}</p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <input
          id={id}
          type="number"
          min={1}
          max={99}
          step={0.5}
          value={percent}
          disabled={!canEdit}
          onChange={(e) => { setPercent(e.target.value); setError(null); setSaved(false); }}
          style={{
            width: 90, padding: '6px 8px',
            border: `1px solid ${error ? 'var(--bad)' : 'var(--line)'}`,
            borderRadius: 4, fontSize: 14, fontVariantNumeric: 'tabular-nums',
            background: 'var(--surface-2)', color: 'var(--ink-1)',
          }}
        />
        <span style={{ fontSize: 13, color: 'var(--ink-2)' }}>%</span>
        <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
          (actual: {pct(value)})
        </span>
        {canEdit && (
          <button
            className="btn"
            type="button"
            onClick={submit}
            disabled={disabled}
            style={{ marginLeft: 'auto' }}>
            {busy ? 'Guardando…' : 'Guardar'}
          </button>
        )}
      </div>
      {!canEdit && (
        <p style={{ fontSize: 11.5, color: 'var(--ink-3)', marginTop: 8 }}>
          Tu rol en este proyecto no permite editar el umbral.
        </p>
      )}
      {error && (
        <p role="alert" style={{ fontSize: 12, color: 'var(--bad)', marginTop: 8 }}>
          {error}
        </p>
      )}
      {saved && !error && (
        <p role="status" style={{ fontSize: 12, color: 'var(--ok)', marginTop: 8 }}>
          Umbral actualizado. Los informes de discrepancia se recalcularán en la siguiente carga.
        </p>
      )}
    </div>
  );
}

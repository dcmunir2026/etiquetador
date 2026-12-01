import { describe, expect, it } from 'vitest';
import {
  canCloseQualValidation, computeQualBreakdown, exceedsQualThreshold,
} from '../qualDiscrepancy';

const review = (o: Partial<Parameters<typeof computeQualBreakdown>[0][number]> = {}) => ({
  reviewed: true,
  dimensionIds: ['d1', 'd2'],
  correctedDimensionIds: [],
  ...o,
});

describe('desglose de la validación cualitativa', () => {
  it('cuenta etiquetas revisadas y corregidas', () => {
    const b = computeQualBreakdown([
      review({ dimensionIds: ['d1', 'd2'], correctedDimensionIds: ['d2'] }),
      review({ dimensionIds: ['d1', 'd2'], correctedDimensionIds: [] }),
    ]);
    expect(b.sample).toBe(2);
    expect(b.reviewed).toBe(2);
    expect(b.reviewedLabels).toBe(4);
    expect(b.correctedLabels).toBe(1);
    expect(b.correctedFragments).toBe(1);
    expect(b.labelRate).toBe(0.25);
    expect(b.fragmentRate).toBe(0.5);
  });

  it('no cuenta los fragmentos pendientes en las tasas', () => {
    const b = computeQualBreakdown([
      review({ dimensionIds: ['d1'], correctedDimensionIds: ['d1'] }),
      review({ reviewed: false, dimensionIds: [] }),
    ]);
    expect(b.sample).toBe(2);
    expect(b.reviewed).toBe(1);
    expect(b.reviewedLabels).toBe(1);
    expect(b.labelRate).toBe(1);
  });

  it('desglosa por dimensión, de la más discrepante a la menos', () => {
    const b = computeQualBreakdown([
      review({ dimensionIds: ['d1', 'd2'], correctedDimensionIds: ['d2'] }),
      review({ dimensionIds: ['d1', 'd2'], correctedDimensionIds: ['d1', 'd2'] }),
    ]);
    expect(b.byDimension.map((d) => d.dimensionId)).toEqual(['d2', 'd1']);
    expect(b.byDimension[0]).toMatchObject({ comparable: 2, corrected: 2, pct: 1 });
    expect(b.byDimension[1]).toMatchObject({ comparable: 2, corrected: 1, pct: 0.5 });
  });

  it('devuelve null en las tasas cuando no hay nada que dividir', () => {
    const b = computeQualBreakdown([]);
    expect(b.labelRate).toBeNull();
    expect(b.fragmentRate).toBeNull();
    expect(b.byDimension).toEqual([]);
  });

  it('cuenta también una corrección de una dimensión que no se llegó a mostrar', () => {
    // La base incluye la dimensión corregida: corregir algo que no se
    // vio sigue siendo una discrepancia detectada.
    const b = computeQualBreakdown([
      review({ dimensionIds: ['d1'], correctedDimensionIds: ['d9'] }),
    ]);
    expect(b.reviewedLabels).toBe(1);
    expect(b.correctedLabels).toBe(1);
    expect(b.byDimension.map((d) => d.dimensionId).sort()).toEqual(['d1', 'd9']);
  });
});

describe('umbral de discrepancia cualitativa', () => {
  it('no marca un equipo que no tiene tasa calculada', () => {
    expect(exceedsQualThreshold(null, 0.12)).toBe(false);
  });

  it('no marca un equipo por debajo del umbral', () => {
    expect(exceedsQualThreshold(0.08, 0.12)).toBe(false);
  });

  it('marca un equipo en el umbral, como hace la validación cuantitativa', () => {
    expect(exceedsQualThreshold(0.12, 0.12)).toBe(true);
  });

  it('marca un equipo por encima del umbral', () => {
    expect(exceedsQualThreshold(0.31, 0.12)).toBe(true);
  });
});

describe('cierre de la validación cualitativa', () => {  it('no deja cerrar sin muestra', () => {
    const r = canCloseQualValidation({ sample: 0, reviewed: 0 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('muestra');
  });

  it('no deja cerrar con fragmentos pendientes', () => {
    const r = canCloseQualValidation({ sample: 10, reviewed: 7 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('3 fragmentos');
  });

  it('deja cerrar cuando la muestra está revisada entera', () => {
    expect(canCloseQualValidation({ sample: 10, reviewed: 10 })).toEqual({ ok: true });
  });
});

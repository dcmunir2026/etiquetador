import { describe, expect, it } from 'vitest';
import { isUploadDeletable, lockedUploadPackages } from '../uploads';

describe('regla de borrado de una carga de corpus', () => {
  it('permite borrar una carga que no está en ningún paquete', () => {
    expect(isUploadDeletable({ packages: [], annotations: 0 })).toBe(true);
  });

  it('bloquea la carga cuando el paquete tiene anotadores', () => {
    const held = [{ code: 'PK-A-001', status: 'assigned', assignments: 2 }];
    expect(isUploadDeletable({ packages: held, annotations: 0 })).toBe(false);
    expect(lockedUploadPackages(held).map((p) => p.code)).toEqual(['PK-A-001']);
  });

  it('bloquea la carga cuando el paquete ya salió de borrador, aunque nadie lo tenga', () => {
    // Un paquete sin equipo no tiene asignaciones, pero ya está en la
    // división: sus fragmentos dejaron de ser una carga pendiente.
    const held = [{ code: 'PK-B-002', status: 'assigned', assignments: 0 }];
    expect(isUploadDeletable({ packages: held, annotations: 0 })).toBe(false);
  });

  it('permite borrar mientras el paquete siga en borrador', () => {
    const held = [{ code: 'PK-C-003', status: 'draft', assignments: 0 }];
    expect(isUploadDeletable({ packages: held, annotations: 0 })).toBe(true);
  });

  it('devuelve todos los paquetes que bloquean, no sólo el primero', () => {
    const held = [
      { code: 'PK-A-001', status: 'draft', assignments: 0 },
      { code: 'PK-A-002', status: 'in_progress', assignments: 1 },
      { code: 'PK-B-001', status: 'assigned', assignments: 2 },
    ];
    expect(lockedUploadPackages(held).map((p) => p.code)).toEqual(['PK-A-002', 'PK-B-001']);
    expect(isUploadDeletable({ packages: held, annotations: 0 })).toBe(false);
  });

  it('bloquea la carga si sus fragmentos ya tienen anotaciones', () => {
    // Desasignar un paquete conserva sus anotaciones: borrarla después
    // tiraría ese trabajo por la borda.
    expect(isUploadDeletable({ packages: [], annotations: 12 })).toBe(false);
  });
});

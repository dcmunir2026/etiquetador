import { chromium } from '@playwright/test';

/**
 * Comprobación de la validación cualitativa.
 *
 * Entra como Marta R. (superadmin), se sitúa en el proyecto y mira cómo
 * está la validación cualitativa: qué equipos tienen muestra, cuántas
 * etiquetas ha corregido el validador y si la discrepancia detectada
 * pasa del umbral que admite el proyecto.
 *
 * NO revisa nada: la revisión es de una persona, y este script sólo
 * enseña el estado. Sirve para ejecutarlo antes de empezar (la muestra
 * aparece con 10 fragmentos pendientes) y después de revisar (la tasa,
 * la marca de «supera el umbral» y el botón de cerrar).
 *
 *   CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
 *     node apps/web/qual-check.mjs
 *
 * Variables opcionales: BASE, EMAIL, PASSWORD, PROJECT_ID.
 */

const BASE = process.env.BASE ?? 'http://127.0.0.1:3100';
const EMAIL = process.env.EMAIL ?? 'marta@etiquetador.local';
const PASSWORD = process.env.PASSWORD ?? 'etiquetador';
const PROJECT_ID = process.env.PROJECT_ID ?? 't_mv19xr68_v8c3'; // Eliminar

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
});
const ctx = await browser.newContext({ viewport: { width: 1680, height: 1050 } });
const page = await ctx.newPage();

await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.fill('#email', EMAIL);
await page.fill('#password', PASSWORD);
await page.click('button[type=submit]');
await page.waitForURL((u) => !new URL(u).pathname.startsWith('/login'), { timeout: 20000 })
  .catch(() => {});
await ctx.addCookies([{
  name: 'etq_active_project', value: PROJECT_ID, domain: '127.0.0.1',
  path: '/', httpOnly: true, sameSite: 'Lax',
}]);

await page.goto(`${BASE}/validacion`, { waitUntil: 'networkidle' });
await page.waitForSelector('table', { timeout: 15000 });

const umbral = await page.locator('text=/El umbral cualitativo del proyecto es/').count()
  ? (await page.locator('text=/El umbral cualitativo del proyecto es/').innerText()).trim()
  : '(sin muestra revisada)';
console.log(`\nUmbral cualitativo: ${umbral}`);

for (const tr of await page.locator('tbody tr').all()) {
  const celdas = (await tr.locator('td').allInnerTexts()).map((c) => c.replace(/\n/g, ' '));
  const acciones = await tr.locator('button').allInnerTexts();
  console.log(`\n${celdas[0]}  ·  paquete ${celdas[1]}`);
  console.log(`  muestra ${celdas[2]} · revisados ${celdas[3]} · pendientes ${celdas[4]}`);
  console.log(`  estado ${celdas[5]} · discrepancia ${celdas[6]} · ${celdas[7] ?? ''}`);
  console.log(`  acciones: ${acciones.join(' · ') || '(ninguna)'}`);
  if (celdas.some((c) => c.includes('Supera el umbral'))) {
    console.log('  ⚠ el equipo pasa del umbral admitido');
  }
}

await page.screenshot({ path: '/tmp/qual-check-1-tabla.png', fullPage: true });

// El desglose por dimensión, con lo que el validador haya corregido.
const desglose = page.getByRole('button', { name: 'Desglose' }).first();
if (await desglose.count()) {
  await desglose.click();
  await page.waitForSelector('text=Correcciones por dimensión', { timeout: 15000 });
  console.log('\n--- desglose ---');
  console.log((await page.locator('text=Correcciones por dimensión').locator('../..').innerText())
    .replace(/\n+/g, '\n').slice(0, 800));
  await page.screenshot({ path: '/tmp/qual-check-2-desglose.png' });
  await page.getByRole('button', { name: '← Volver' }).click();
  await page.waitForTimeout(400);
}

// El cierre sólo aparece cuando la muestra está entera revisada.
const cerrar = page.getByRole('button', { name: /Cerrar validación|Volver a cerrar/ }).first();
console.log(`\nbotón de cerrar la validación: ${await cerrar.count() ? 'disponible' : 'todavía no (quedan fragmentos por revisar)'}`);
if (await cerrar.count()) {
  await cerrar.click();
  await page.waitForSelector('text=Cerrar la validación', { timeout: 15000 });
  console.log((await page.locator('text=Discrepancia detectada:').locator('../..').innerText())
    .replace(/\n+/g, ' ').slice(0, 300));
  await page.screenshot({ path: '/tmp/qual-check-3-cerrar.png' });
}

await browser.close();
console.log('\nCapturas en /tmp/qual-check-*.png');

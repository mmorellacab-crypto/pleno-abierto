// Vigilancia de la actualización automática de datos.
// Lee docs/data/salud.json y docs/data/dataset.json y, si algo lleva tiempo sin funcionar, abre
// (o actualiza) una incidencia en GitHub, que GitHub notifica por correo. La cierra sola cuando
// todo vuelve a funcionar. Sin GITHUB_TOKEN solo muestra los avisos en el registro.
//
// Uso en el workflow: FALLO=1 si algún paso anterior ha fallado.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATOS = path.join(RAIZ, 'docs', 'data');
const ETIQUETA = 'vigilancia-datos';
const TITULO = '⚠️ Pleno Abierto: los datos no se están actualizando bien';
const HORAS_TOLERANCIA = 6; // un fallo puntual no avisa; uno que dura más de 6 h, sí
const NOMBRES = { congreso: 'Datos abiertos del Congreso (congreso.es)', ecetm: 'El Congreso en tu mano', boe: 'BOE (datos abiertos)' };

const leer = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null);
const horasDesde = (iso, ahora) => (ahora - new Date(iso).getTime()) / 3600000;
const diasDesde = (fecha, ahora) => (ahora - new Date(`${fecha}T12:00:00Z`).getTime()) / 86400000;

/** Lista de avisos (texto) a partir del estado de las fuentes. Vacía si todo va bien. */
export function calcularAlertas({ salud, dataset, fallo, ahora = Date.now(), ejecucion = '' }) {
  const alertas = [];
  if (fallo) alertas.push(`La última actualización automática ha fallado${ejecucion ? ` (${ejecucion})` : ''}.`);
  if (!salud) alertas.push('No existe docs/data/salud.json: no se puede comprobar el estado de las fuentes.');
  else {
    for (const [k, f] of Object.entries(salud.fuentes || {})) {
      if ((f.estado === 'error' || f.estado === 'parcial') && horasDesde(f.desde, ahora) >= HORAS_TOLERANCIA) {
        const desde = f.desde.slice(0, 16).replace('T', ' ');
        alertas.push(`${NOMBRES[k] || k}: ${f.estado === 'error' ? 'no responde' : 'falla en parte'} desde ${desde} UTC.${f.mensaje ? ` Último error: ${f.mensaje}` : ''}`);
      }
    }
    for (const p of salud.pendientesDeConvalidacion || []) {
      if (diasDesde(p.publicado, ahora) > 45)
        alertas.push(`El decreto-ley ${p.id} lleva más de 45 días «pendiente de convalidación»: revisa si el BOE ha publicado su convalidación o derogación.`);
    }
    if (!salud.cortesDisueltas && salud.ecetmDatosHasta && diasDesde(salud.ecetmDatosHasta, ahora) > 21)
      alertas.push(`El Congreso en tu mano no añade leyes desde el ${salud.ecetmDatosHasta} (más de 3 semanas con el Congreso en funcionamiento).`);
  }
  if (dataset && horasDesde(dataset.generado, ahora) > 12) alertas.push(`El fichero de datos publicado es del ${dataset.generado.slice(0, 16).replace('T', ' ')} UTC (más de 12 h).`);
  return alertas;
}

async function github(metodo, ruta, cuerpo) {
  const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${ruta}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  if (!r.ok && r.status !== 422) throw new Error(`GitHub ${metodo} ${ruta}: HTTP ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

function cuerpoIncidencia(alertas) {
  const aviso = process.env.AVISAR_A ? `@${process.env.AVISAR_A} ` : '';
  return [
    `${aviso}la vigilancia automática ha detectado problemas en la actualización de datos:`,
    '',
    ...alertas.map((a) => `- ${a}`),
    '',
    'La app sigue funcionando con los últimos datos buenos. Esta incidencia se actualiza en cada comprobación (cada 2 horas) y se cierra sola cuando todo vuelve a funcionar.',
    '',
    '<!-- vigilancia: ' + JSON.stringify(alertas.map((a) => a.replace(/ desde .*$/, ''))) + ' -->',
  ].join('\n');
}

export async function main() {
  const salud = leer(path.join(DATOS, 'salud.json'));
  const dataset = leer(path.join(DATOS, 'dataset.json'));
  const ejecucion = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
  const alertas = calcularAlertas({ salud, dataset, fallo: process.env.FALLO === '1', ejecucion });
  if (alertas.length) for (const a of alertas) console.log(`::warning::${a}`);
  else console.log('Vigilancia: todas las fuentes responden y los datos están al día.');
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) return;

  await github('POST', '/labels', { name: ETIQUETA, color: 'D93F0B', description: 'Avisos automáticos de la actualización de datos' });
  const abiertas = await github('GET', `/issues?state=open&labels=${ETIQUETA}&per_page=10`);
  const abierta = abiertas.find((i) => !i.pull_request);
  if (alertas.length && !abierta) {
    const i = await github('POST', '/issues', { title: TITULO, body: cuerpoIncidencia(alertas), labels: [ETIQUETA] });
    console.log(`Incidencia abierta: ${i.html_url}`);
  } else if (alertas.length && abierta) {
    const firma = (b) => (String(b).match(/<!-- vigilancia: (.*) -->/) || [])[1];
    const nuevo = cuerpoIncidencia(alertas);
    if (firma(abierta.body) !== firma(nuevo)) {
      await github('PATCH', `/issues/${abierta.number}`, { body: nuevo });
      await github('POST', `/issues/${abierta.number}/comments`, { body: `Han cambiado los avisos:\n\n${alertas.map((a) => `- ${a}`).join('\n')}` });
      console.log(`Incidencia #${abierta.number} actualizada.`);
    }
  } else if (!alertas.length && abierta) {
    await github('POST', `/issues/${abierta.number}/comments`, { body: '✅ Resuelto: todas las fuentes vuelven a responder y los datos están al día.' });
    await github('PATCH', `/issues/${abierta.number}`, { state: 'closed', state_reason: 'completed' });
    console.log(`Incidencia #${abierta.number} cerrada.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

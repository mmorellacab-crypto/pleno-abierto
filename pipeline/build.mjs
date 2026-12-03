#!/usr/bin/env node
// Genera docs/data/dataset.json a partir de:
//  1. Datos abiertos del Congreso de los Diputados (votos oficiales: totales y voto nominal).
//  2. API pública de El Congreso en tu mano (solo: lista de leyes y el TEMA asignado a cada una).
// Se ejecuta en GitHub Actions (ver .github/workflows/datos.yml). Requiere Node 20+.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GRUPOS, emparejar, fechaCongreso, fechaIso, recuentoPorGrupo, registroLey } from './lib.mjs';
import { construirDiputados, construirProximas, hoyMadrid } from './diputados.mjs';
import { agendaDesdeBOE, leerBOE, legislaturaDesdeBOE } from './boe.mjs';


const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = process.env.PLENO_CACHE || path.join(RAIZ, 'data', 'cache', 'oficial');
const SALIDA = process.env.PLENO_SALIDA || path.join(RAIZ, 'docs', 'data', 'dataset.json');

const ECETM = 'https://www.elcongresoentumano.es/api/public/v1';
const CONGRESO = 'https://www.congreso.es';
let LEGISLATURA = process.env.LEGISLATURA || '';
const REPO = process.env.GITHUB_REPOSITORY || 'pleno-abierto';
// congreso.es devuelve 403 a los agentes claramente automatizados desde GitHub Actions; se usan
// cabeceras de navegador para acceder al mismo contenido público que ve cualquier persona.
// Se puede cambiar con la variable CONGRESO_USER_AGENT.
const UA = process.env.CONGRESO_USER_AGENT || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
const CABECERAS = { 'Accept-Language': 'es-ES,es;q=0.9,en;q=0.7', 'Cache-Control': 'no-cache', Pragma: 'no-cache', DNT: '1' };
const PAUSA_MS = Number(process.env.PLENO_PAUSA_MS ?? 400); // uso diligente: peticiones espaciadas

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
// Correcciones verificadas de la agenda (ver pipeline/correcciones-proximas.json).
const FICHERO_CORRECCIONES = path.join(RAIZ, 'pipeline', 'correcciones-proximas.json');
const CORRECCIONES = existsSync(FICHERO_CORRECCIONES) ? JSON.parse(await readFile(FICHERO_CORRECCIONES, 'utf8')) : {};

// Estado de cada fuente en esta ejecución (para docs/data/salud.json y los avisos automáticos).
const FUENTES = { congreso: CONGRESO, ecetm: 'https://www.elcongresoentumano.es', boe: 'https://www.boe.es' };
const consultas = Object.fromEntries(Object.keys(FUENTES).map((k) => [k, { ok: 0, error: 0, ultimoError: '' }]));
const fuenteDe = (url) => Object.keys(FUENTES).find((k) => url.startsWith(FUENTES[k]));
function anotar(url, ok, mensaje = '') {
  const k = fuenteDe(url);
  if (!k) return;
  if (ok) consultas[k].ok += 1;
  else if (!/HTTP 404/.test(mensaje)) {
    consultas[k].error += 1;
    consultas[k].ultimoError = mensaje;
  }
}

async function pedir(url, tipo = 'json', intentos = 3) {
  try {
    const r = await pedirSinAnotar(url, tipo, intentos);
    anotar(url, true);
    return r;
  } catch (e) {
    anotar(url, false, e.message);
    throw e;
  }
}

async function pedirSinAnotar(url, tipo, intentos) {
  for (let i = 1; i <= intentos; i += 1) {
    try {
      const esCongreso = url.startsWith(CONGRESO);
      const r = await fetch(url, {
        headers: {
          'User-Agent': UA,
          ...CABECERAS,
          Accept: tipo === 'json' ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          ...(esCongreso ? { Referer: `${CONGRESO}/es/opendata/votaciones` } : {}),
        },
      });
      if (r.status === 429) throw new Error('429');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return tipo === 'json' ? await r.json() : await r.text();
    } catch (e) {
      if (i === intentos) throw new Error(`${url}: ${e.message}`);
      await dormir(2000 * i);
    }
  }
}

async function leyesECETM() {
  const leyes = [];
  for (let offset = 0; ; offset += 100) {
    const p = await pedir(`${ECETM}/votaciones?limit=100&offset=${offset}`);
    leyes.push(...p.items);
    if (leyes.length >= p.total || p.items.length === 0) break;
    await dormir(PAUSA_MS);
  }
  return leyes;
}

/**
 * Índice de las votaciones oficiales de un día, leído de la página de datos abiertos:
 * [{ url, si, no, abstencion }]. Se guarda en caché (los ficheros publicados no cambian).
 */
export function indiceDesdeHtml(html) {
  const out = [];
  const re = /Si:\s*(\d+)\s*<\/p>\s*<p>\s*No:\s*(\d+)\s*<\/p>\s*<p>\s*Abstenciones:\s*(\d+)\s*<\/p>[\s\S]*?href=["'](\/webpublica\/opendata\/votaciones\/[^"']+\.json)["']/gi;
  for (const m of html.matchAll(re)) out.push({ url: CONGRESO + m[4], si: +m[1], no: +m[2], abstencion: +m[3] });
  return out;
}

async function leerCache(fecha) {
  const f = path.join(CACHE, `${fecha}.json`);
  return existsSync(f) ? JSON.parse(await readFile(f, 'utf8')) : null;
}

async function guardarCache(fecha, dia) {
  await mkdir(CACHE, { recursive: true });
  await writeFile(path.join(CACHE, `${fecha}.json`), JSON.stringify(dia));
}

async function diaOficial(fecha) {
  const cache = await leerCache(fecha);
  if (cache) return cache;
  const pagina = `${CONGRESO}/es/opendata/votaciones?p_p_id=votaciones&p_p_lifecycle=0&p_p_state=normal&p_p_mode=view&targetLegislatura=${LEGISLATURA}&targetDate=${fechaCongreso(fecha)}`;
  const html = await pedir(pagina, 'html');
  const dias = (html.match(/var diasVotaciones = \[([^\]]*)\]/) || [])[1] || '';
  // Ese día no hubo votaciones de Pleno publicadas (p. ej. Diputación Permanente): no se cachea.
  if (!dias.includes(fecha.replaceAll('-', ''))) return { fecha, indice: [], votaciones: {} };
  const dia = { fecha, indice: indiceDesdeHtml(html), votaciones: {} };
  await guardarCache(fecha, dia);
  return dia;
}

/** Descarga (o lee de caché) las votaciones candidatas para una ley. */
async function candidatas(dia, ley) {
  const t = ley.totales || {};
  let elegidas = dia.indice.filter((x) => x.si === t.si && x.no === t.no && x.abstencion === t.abstencion);
  if (!elegidas.length) elegidas = dia.indice; // sin coincidencia exacta: se revisan todas las del día
  const lista = [];
  let cambios = false;
  for (const { url } of elegidas) {
    if (!dia.votaciones[url]) {
      await dormir(PAUSA_MS);
      const d = await pedir(url);
      dia.votaciones[url] = { url, informacion: d.informacion, totales: d.totales, recuento: recuentoPorGrupo(d.votaciones) };
      cambios = true;
    }
    lista.push(dia.votaciones[url]);
  }
  if (cambios) await guardarCache(dia.fecha, dia);
  return lista.filter((v) => fechaIso(v.informacion?.fecha) === dia.fecha);
}

/** Grupos conocidos + cualquier código nuevo que aparezca en los datos oficiales (p. ej. otra legislatura). */
function gruposPresentes(registros) {
  const out = { ...GRUPOS };
  for (const r of registros) for (const g of Object.keys(r.grupos || {})) out[g] ??= { corto: g, nombre: g };
  return out;
}

export async function main() {
  const previo = existsSync(SALIDA) ? JSON.parse(await readFile(SALIDA, 'utf8')) : null;
  const hoy = hoyMadrid();

  // El Congreso en tu mano: si no responde, se conservan las leyes ya publicadas y se sigue con el resto.
  let salud, cats, leyes;
  try {
    [salud, cats, leyes] = [await pedir(`${ECETM}/health`), await pedir(`${ECETM}/categorias`), await leyesECETM()];
  } catch (e) {
    if (!previo) throw e;
    console.warn(`::warning::El Congreso en tu mano no responde (${e.message}): se conservan las leyes publicadas.`);
    salud = { legislatura: previo.legislatura, version: previo.fuentes.ecetm.datosHasta };
    cats = { categorias: previo.temas.map((t) => ({ id: t.id, label: t.nombre })) };
    leyes = null;
  }
  LEGISLATURA ||= salud.legislatura || 'XV';
  console.log(`El Congreso en tu mano: ${leyes ? leyes.length : 'sin respuesta'}, legislatura ${LEGISLATURA} (datos hasta ${salud.version})`);

  // BOE: decretos-ley nuevos, convalidaciones (también de la Diputación Permanente) y disolución de las Cortes.
  const boe = await leerBOE({ pedir, dormir, pausa: Math.min(PAUSA_MS, 250), raiz: RAIZ, hoy, dias: Number(process.env.PLENO_BOE_DIAS ?? 120) });
  for (const e of boe.errores) console.warn(`::warning::BOE ${e}`);
  const estadoLegislatura = legislaturaDesdeBOE(boe.items, hoy) || CORRECCIONES.legislatura || null;

  const dias = {};
  const registros = [];
  const sinOficial = [];
  for (const ley of leyes || []) {
    let m = null;
    try {
      dias[ley.fecha] ??= await diaOficial(ley.fecha);
      m = emparejar(ley, await candidatas(dias[ley.fecha], ley));
    } catch (e) {
      console.warn(`  ${ley.fecha}: error al descargar (${e.message})`);
    }
    if (!m) sinOficial.push(`${ley.fecha} ${ley.tituloOficial.slice(0, 90)}`);
    registros.push(registroLey(ley, m));
  }
  if (!leyes) registros.push(...previo.leyes);
  registros.sort((a, b) => b.fecha.localeCompare(a.fecha));

  const dataset = {
    version: 1,
    generado: new Date().toISOString(),
    legislatura: LEGISLATURA,
    fuentes: {
      congreso: {
        nombre: 'Congreso de los Diputados — Datos abiertos',
        url: `${CONGRESO}/es/opendata/votaciones`,
        condiciones: `${CONGRESO}/es/cem/aviso-legal`,
        uso: 'Votos oficiales: totales y voto nominal de cada diputado (recontado por grupo).',
      },
      ecetm: {
        nombre: 'El Congreso en tu mano',
        url: 'https://www.elcongresoentumano.es',
        licencia: 'CC BY 4.0',
        licenciaUrl: 'https://creativecommons.org/licenses/by/4.0/deed.es',
        datosHasta: salud.version,
        uso: 'Lista de leyes y decretos seleccionados y el tema asignado a cada uno (asignado con IA, orientativo).',
      },
    },
    temas: cats.categorias.map((c) => ({ id: c.id, nombre: c.label })),
    ...(estadoLegislatura ? { estadoLegislatura } : {}),
    proximas: await construirProximas({ pedir, ecetm: ECETM, correcciones: CORRECCIONES.proximas || [], boe: agendaDesdeBOE(boe.items), hoy }),
    grupos: gruposPresentes(registros),
    leyes: registros,
  };

  // Salvaguarda: si el Congreso no responde, no se sustituyen datos buenos por otros peores.
  const conOficialNuevo = registros.filter((r) => r.fuenteVotos === 'congreso').length;
  if (previo) {
    const conOficialPrevio = previo.leyes.filter((r) => r.fuenteVotos === 'congreso').length;
    if (conOficialNuevo < conOficialPrevio * 0.9) {
      throw new Error(`Solo ${conOficialNuevo} leyes con voto oficial (antes ${conOficialPrevio}): no se guardan los datos.`);
    }
  }
  await mkdir(path.dirname(SALIDA), { recursive: true });
  await writeFile(SALIDA, JSON.stringify(dataset));

  if (process.env.PLENO_SIN_DIPUTADOS !== '1') {
    try {
      const { diputados, totalVotaciones } = await construirDiputados({ pedir, dormir, pausa: PAUSA_MS, raiz: RAIZ, legislatura: LEGISLATURA, leyes: registros });
      if (!diputados.length) throw new Error('lista de diputados vacía');
      const salidaDip = path.join(path.dirname(SALIDA), 'diputados.json');
      await writeFile(salidaDip, JSON.stringify({ version: 1, generado: dataset.generado, legislatura: LEGISLATURA, diasConVotaciones: totalVotaciones, leyes: registros.map((r) => r.id), diputados }));
      console.log(`Guardado ${path.relative(RAIZ, salidaDip)}: ${diputados.length} diputados.`);
    } catch (e) {
      // No impide actualizar el resto: se conserva el fichero de diputados anterior.
      console.warn(`::warning::No se pudieron actualizar los diputados: ${e.message}`);
    }
  }
  await guardarSalud({ hoy, ecetmHasta: salud.version, estadoLegislatura, proximas: dataset.proximas });
  const conOficial = registros.filter((r) => r.fuenteVotos === 'congreso').length;
  console.log(`\nGuardado ${path.relative(RAIZ, SALIDA)}: ${registros.length} leyes, ${conOficial} con voto oficial.`);
  if (sinOficial.length) console.log(`Sin votación oficial emparejada (${sinOficial.length}):\n  ${sinOficial.join('\n  ')}`);
}

/**
 * docs/data/salud.json: estado de cada fuente y desde cuándo. Solo cambia cuando cambia un estado
 * (o una vez al día), así el repositorio no se llena de commits pero se sabe si algo deja de responder.
 */
async function guardarSalud({ hoy, ecetmHasta, estadoLegislatura, proximas }) {
  const fichero = path.join(path.dirname(SALIDA), 'salud.json');
  const previa = existsSync(fichero) ? JSON.parse(await readFile(fichero, 'utf8')) : { fuentes: {} };
  const ahora = new Date().toISOString();
  const fuentes = {};
  for (const [k, c] of Object.entries(consultas)) {
    const antes = previa.fuentes?.[k];
    const estado = c.error === 0 ? (c.ok ? 'ok' : antes?.estado || 'sin-consultar') : c.ok ? 'parcial' : 'error';
    const mensaje = c.error ? c.ultimoError.slice(0, 300) : '';
    fuentes[k] = { estado, desde: antes && antes.estado === estado ? antes.desde : ahora, ...(mensaje ? { mensaje } : {}) };
  }
  const salud = {
    comprobado: hoy,
    fuentes,
    ecetmDatosHasta: ecetmHasta,
    cortesDisueltas: Boolean(estadoLegislatura?.disuelta),
    pendientesDeConvalidacion: proximas.filter((p) => p.estado === 'Pendiente de convalidación').map((p) => ({ id: p.id, publicado: p.publicado || p.fecha })),
  };
  await writeFile(fichero, JSON.stringify(salud, null, 1));
  for (const [k, f] of Object.entries(fuentes)) console.log(`Fuente ${k}: ${f.estado} desde ${f.desde}${f.mensaje ? ` (${f.mensaje})` : ''}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

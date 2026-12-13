// Fuente oficial complementaria: API de datos abiertos del BOE (https://www.boe.es/datosabiertos/).
// De cada sumario diario se guarda solo lo necesario para la agenda:
//  - Reales decretos-ley nuevos (Jefatura del Estado): son las normas que el Congreso tiene que votar.
//  - Resoluciones del Congreso que publican la convalidación o derogación de un decreto-ley,
//    también las de la Diputación Permanente (que no aparecen en los datos abiertos de votaciones).
//  - El real decreto de disolución de las Cortes (fecha de elecciones y de constitución de las nuevas Cámaras).
// Los sumarios ya publicados no cambian, así que cada día se descarga una sola vez (data/cache/boe/).

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const BOE = 'https://www.boe.es';
export const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const ESTADO_PENDIENTE_CONVALIDACION = 'Pendiente de convalidación';

const RE_RDL = /^Real Decreto-ley (\d+)\/(\d{4}), de (\d{1,2}) de ([a-záéíóú]+)/i;
const RE_RESOLUCION = /Acuerdo de (convalidación|derogación) del (Real Decreto-ley (\d+)\/(\d{4}),[^]*)$/i;
const RE_DISOLUCION = /de disolución del Congreso de los Diputados/i;

const quitarPunto = (t) => String(t).trim().replace(/\.$/, '');
const iso = (d) => d.toISOString().slice(0, 10);

/** «18 de noviembre de 2026» → 2026-11-18 (null si no se entiende). */
export function fechaTexto(dia, mes, anio) {
  const m = MESES.indexOf(String(mes).toLowerCase()) + 1;
  if (!m) return null;
  return `${anio}-${String(m).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

const textoPlano = (xml) => String(xml).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

/** Extrae del sumario JSON de un día los elementos que interesan a la agenda. */
// La API anida a veces los hijos dentro de «texto» (p. ej. en los BOE extraordinarios con una sola sección).
const hijos = (nodo, clave) => [].concat(nodo?.[clave] ?? nodo?.texto?.[clave] ?? []);

export function extraerSumario(json) {
  const out = [];
  const diarios = [].concat(json?.data?.sumario?.diario || []);
  for (const diario of diarios)
    for (const sec of hijos(diario, 'seccion')) {
      if (sec.codigo !== '1') continue; // I. Disposiciones generales
      for (const dep of hijos(sec, 'departamento'))
        for (const ep of hijos(dep, 'epigrafe'))
          for (const it of hijos(ep, 'item')) {
            const titulo = quitarPunto(it.titulo || '');
            const base = { id: it.identificador, titulo, html: it.url_html, pdf: it.url_pdf?.texto || it.url_pdf, xml: it.url_xml };
            if (dep.nombre === 'JEFATURA DEL ESTADO' && RE_RDL.test(titulo)) out.push({ tipo: 'rdl', ...base });
            else if (dep.nombre === 'JEFATURA DEL ESTADO' && RE_DISOLUCION.test(titulo)) out.push({ tipo: 'disolucion', ...base });
            else if (dep.nombre === 'CORTES GENERALES' && RE_RESOLUCION.test(titulo)) out.push({ tipo: 'resolucion', ...base });
          }
    }
  return out;
}

/** Datos que solo están en el texto: quién votó (Pleno o Diputación Permanente) o las fechas electorales. */
export function completarDesdeTexto(item, xml) {
  const t = textoPlano(xml);
  if (item.tipo === 'resolucion') {
    item.organo = /Diputación Permanente/i.test(t) ? 'Diputación Permanente' : 'Pleno';
  }
  if (item.tipo === 'disolucion') {
    const anio = Number((item.titulo.match(/\/(\d{4})/) || [])[1]);
    const el = t.match(/celebrar[aá]n el (?:\w+ )?(\d{1,2}) de ([a-záéíóú]+) de (\d{4})/i);
    item.elecciones = el ? fechaTexto(el[1], el[2], el[3]) : null;
    const c = t.match(/sesi[oó]n(?:es)? constitutivas?,? el día (\d{1,2}) de ([a-záéíóú]+)(?: de (\d{4}))?/i);
    if (c) {
      let a = c[3] ? Number(c[3]) : anio;
      const f = fechaTexto(c[1], c[2], a);
      // Si el mes de constitución es anterior al de las elecciones, es del año siguiente.
      if (!c[3] && f && item.elecciones && f < item.elecciones) a += 1;
      item.constitucion = fechaTexto(c[1], c[2], a);
    } else item.constitucion = null;
  }
  return item;
}

/**
 * Descarga (o lee de caché) los sumarios de los últimos `dias` días hasta `hoy` (AAAA-MM-DD).
 * Devuelve { items, errores }: los elementos extraídos (con la fecha de publicación) y los días que fallaron.
 */
export async function leerBOE({ pedir, dormir, pausa, raiz, hoy, dias = 120 }) {
  const dir = path.join(raiz, 'data', 'cache', 'boe');
  await mkdir(dir, { recursive: true });
  const items = [];
  const errores = [];
  const fin = new Date(`${hoy}T12:00:00Z`);
  for (let i = dias; i >= 0; i -= 1) {
    const fecha = iso(new Date(fin.getTime() - i * 86400000));
    const fichero = path.join(dir, `${fecha}.json`);
    let dia = existsSync(fichero) ? JSON.parse(await readFile(fichero, 'utf8')) : null;
    if (!dia) {
      try {
        await dormir(pausa);
        const json = await pedir(`${BOE}/datosabiertos/api/boe/sumario/${fecha.replaceAll('-', '')}`, 'json', 2);
        const elementos = extraerSumario(json);
        for (const it of elementos) {
          if (it.tipo === 'rdl' || !it.xml) continue;
          try {
            completarDesdeTexto(it, await pedir(it.xml, 'html', 2));
          } catch (e) {
            throw new Error(`texto de ${it.id}: ${e.message}`);
          }
        }
        dia = { fecha, elementos };
      } catch (e) {
        // 404: ese día no hubo BOE (o aún no se ha publicado el de hoy).
        if (/HTTP 404/.test(e.message)) {
          if (fecha < hoy) dia = { fecha, elementos: [], sinBoletin: true };
        } else errores.push(`${fecha}: ${e.message}`);
      }
      if (dia) await writeFile(fichero, JSON.stringify(dia));
    }
    if (dia) for (const it of dia.elementos) items.push({ ...it, publicado: fecha });
  }
  return { items, errores };
}

/** Clave común de un decreto-ley: «31/2026». */
const claveRdl = (titulo) => {
  const m = String(titulo).match(/Real Decreto-ley (\d+)\/(\d{4})/i);
  return m ? `${m[1]}/${m[2]}` : null;
};

/**
 * Convierte lo leído del BOE en entradas de la agenda (mismo formato que la de El Congreso en tu mano):
 *  - decreto-ley publicado sin resolución todavía → estado «Pendiente de convalidación»;
 *  - decreto-ley con resolución → «votada», con su resultado, el órgano y la fecha del acuerdo.
 */
export function agendaDesdeBOE(items) {
  const porClave = new Map();
  for (const it of items.filter((x) => x.tipo === 'rdl')) {
    const k = claveRdl(it.titulo);
    porClave.set(k, {
      id: `rdl-${k.replace('/', '-')}`,
      fecha: it.publicado,
      publicado: it.publicado,
      titulo: it.titulo,
      estado: ESTADO_PENDIENTE_CONVALIDACION,
      fuente: it.html,
      aprobada: null,
    });
  }
  for (const it of items.filter((x) => x.tipo === 'resolucion')) {
    const m = it.titulo.match(RE_RESOLUCION);
    const k = claveRdl(m[2]);
    const r = it.titulo.match(/^Resolución de (\d{1,2}) de ([a-záéíóú]+) de (\d{4})/i);
    const previo = porClave.get(k) || { id: `rdl-${k.replace('/', '-')}`, titulo: quitarPunto(m[2]) };
    porClave.set(k, {
      ...previo,
      fecha: r ? fechaTexto(r[1], r[2], r[3]) : it.publicado,
      estado: 'votada',
      aprobada: m[1].toLowerCase() === 'convalidación',
      organo: it.organo || null,
      fuente: it.pdf || it.html,
    });
  }
  return [...porClave.values()];
}

/** Situación de las Cortes según el último real decreto de disolución publicado. */
export function legislaturaDesdeBOE(items, hoy) {
  const d = items.filter((x) => x.tipo === 'disolucion' && x.constitucion).sort((a, b) => b.publicado.localeCompare(a.publicado))[0];
  if (!d || hoy >= d.constitucion) return null;
  const larga = (f) => {
    const [a, m, dd] = f.split('-');
    return `${Number(dd)} de ${MESES[Number(m) - 1]}${a !== hoy.slice(0, 4) ? ` de ${a}` : ''}`;
  };
  return {
    disuelta: true,
    desde: d.publicado,
    elecciones: d.elecciones,
    constitucion: d.constitucion,
    aviso:
      `Las Cortes están disueltas desde el ${larga(d.publicado)}` +
      (d.elecciones ? (hoy > d.elecciones ? `; las elecciones generales se celebraron el ${larga(d.elecciones)}` : ` y hay elecciones generales el ${larga(d.elecciones)}`) : '') +
      `. El nuevo Congreso se constituye el ${larga(d.constitucion)}. Hasta entonces no hay Plenos: los decretos-ley los convalida o deroga la Diputación Permanente.`,
    fuente: d.html,
  };
}

import type { Dataset } from './tipos';

export interface EstadoAvisos {
  proximas: string[]; // ids ya avisados como «se va a votar» (formato antiguo, se sigue escribiendo)
  leyes: string[]; // ids de resultados ya conocidos
  /** Avisos ya dados de la agenda: «id:decreto», «id:agenda», «id:resultado». Ausente en el formato antiguo. */
  claves?: string[];
}

export interface Aviso {
  titulo: string;
  cuerpo: string;
  leyId: string | null;
}

export const PENDIENTE_CONVALIDACION = 'Pendiente de convalidación';

function corto(t: string, n = 110) {
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

const fechaEs = (f: string) => f.split('-').reverse().join('/');

/** Claves de aviso de cada entrada de la agenda según su estado actual. */
function clavesAgenda(datos: Dataset, hoy: string): { clave: string; aviso: Aviso }[] {
  const out: { clave: string; aviso: Aviso }[] = [];
  for (const p of datos.proximas ?? []) {
    if (p.estado === PENDIENTE_CONVALIDACION) {
      out.push({
        clave: `${p.id}:decreto`,
        aviso: { titulo: '📜 Nuevo decreto-ley del Gobierno', cuerpo: `${corto(p.titulo, 90)} · El Congreso tiene que convalidarlo o derogarlo.`, leyId: null },
      });
    } else if ((p.estado === 'prevista' || p.estado === 'pendiente') && p.fecha >= hoy) {
      out.push({ clave: `${p.id}:agenda`, aviso: { titulo: `🗳️ Se votará el ${fechaEs(p.fecha)}`, cuerpo: corto(p.titulo), leyId: null } });
    } else if (p.estado === 'votada' && p.aprobada != null) {
      const decreto = /Decreto-ley/i.test(p.titulo);
      const verbo = decreto ? (p.aprobada ? '✅ Convalidado' : '❌ Derogado') : p.aprobada ? '✅ Aprobada' : '❌ Rechazada';
      const quien = p.organo === 'Diputación Permanente' ? ' por la Diputación Permanente' : '';
      out.push({ clave: `${p.id}:resultado`, aviso: { titulo: `${verbo}${quien}`, cuerpo: corto(p.titulo), leyId: null } });
    }
  }
  return out;
}

/**
 * Compara los datos nuevos con lo ya avisado y devuelve los avisos pendientes.
 * La primera vez (estado vacío) no avisa de nada: solo memoriza lo existente.
 * Avisa de: decretos-ley nuevos del Gobierno (propuestas que el Congreso tiene que votar), votaciones
 * anunciadas, resultados de la agenda (también de la Diputación Permanente) y resultados de leyes nuevas.
 */
export function calcularAvisos(datos: Dataset, estado: EstadoAvisos | null, hoy = new Date().toISOString().slice(0, 10)): { avisos: Aviso[]; estado: EstadoAvisos } {
  const agenda = clavesAgenda(datos, hoy);
  const anunciadas = (datos.proximas ?? []).filter((p) => (p.estado === 'prevista' || p.estado === 'pendiente') && p.fecha >= hoy);
  const nuevo: EstadoAvisos = { proximas: anunciadas.map((p) => p.id), leyes: datos.leyes.map((l) => l.id), claves: agenda.map((a) => a.clave) };
  if (!estado) return { avisos: [], estado: nuevo };
  const avisos: Aviso[] = [];
  // Estado guardado por una versión anterior (sin claves): se memoriza la agenda actual sin avisar.
  if (estado.claves) {
    for (const a of agenda) if (!estado.claves.includes(a.clave)) avisos.push(a.aviso);
    nuevo.claves = [...new Set([...estado.claves, ...nuevo.claves!])].slice(-500);
  }
  for (const l of datos.leyes) {
    if (estado.leyes.includes(l.id)) continue;
    const t = l.totales;
    avisos.push({
      titulo: `${l.aprobada ? '✅ Aprobada' : '❌ Rechazada'}: resultado de la votación`,
      cuerpo: `${corto(l.titulo, 90)} · Sí ${t.si} · No ${t.no} · Abst. ${t.abstencion}`,
      leyId: l.id,
    });
  }
  return { avisos: avisos.slice(0, 5), estado: nuevo };
}

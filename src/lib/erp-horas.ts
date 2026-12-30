import { prisma } from "@/lib/prisma"
import { fechaARG, fechaHoraLocalARG, hoyARG, inicioDiaARG, finDiaARG } from "@/lib/utils"
import { HORAS_TURNO_ABIERTO } from "@/lib/turno-abierto"

// ── Envío de horas fichadas al ERP de Ohlimpia (grilla de horas) ─────────────────────────────
// Cada turno cerrado (ENTRADA → SALIDA) se manda con ref fija "turno_<id de la entrada>": el ERP
// actualiza por ref, así que reenviar no duplica. Se envía al cerrar un turno o cargar una fichada
// manual, y todas las noches se reenvía la última semana (respaldo) con los "no fichó".
// Solo la empresa Ohlimpia y solo los puntos con código ERP. Sin FICHAR_ERP_SECRET no se envía nada.

export const ERP_EMPRESA_SLUG = "olimpia"
const ERP_URL = process.env.FICHAR_ERP_URL ?? "https://ohlimpiaerp.vercel.app/api/fichar-horas"
const MAX_POR_ENVIO = 3000
const DIAS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"] as const
// Novedades que justifican no fichar: con estas no se manda "no fichó"
const NOVEDADES_QUE_NO_JUSTIFICAN = new Set(["AU", "P", "PT"])

export const empresaIntegraErp = (slug: string | null | undefined) => slug === ERP_EMPRESA_SLUG

export type PlanErp = "dentro" | "fuera" | "sin_plan" | "no_ficho"

export interface FichadaErp {
  ref: string
  dni: string
  servicio: string
  fecha: string
  entrada?: string
  salida?: string
  horas: number
  horasPlan?: number
  plan?: PlanErp
  anulada?: boolean
}

export interface ResultadoEnvioErp {
  enviadas: number
  guardadas: number
  rechazadas: number
  serviciosDesconocidos: string[]
  error?: string
}

interface FichadaBase {
  id: string
  colaborador_id: string
  punto_fichaje_id: string | null
  tipo: "ENTRADA" | "SALIDA"
  timestamp: Date
  es_valida: boolean
}

interface JornadaPlan {
  punto_fichaje_id: string
  hora_inicio: string
  hora_fin: string
  activo: boolean
  [k: string]: unknown
}

interface AsignacionPlan {
  fecha_desde: Date
  fecha_hasta: Date | null
  dias_franco: string[]
  jornada: JornadaPlan
}

const horaMin = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + (m || 0) }
const redondear2 = (n: number) => Math.round(n * 100) / 100
const horaHHMM = (d: Date) => fechaHoraLocalARG(d).slice(11, 16)
const normalizarDni = (v: string | null | undefined) => (v ?? "").replace(/\D/g, "")

function sumarDias(fecha: string, n: number): string {
  const d = new Date(fecha + "T12:00:00.000Z")
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

// Cada ENTRADA abre un turno y la SALIDA siguiente lo cierra (misma regla que el Listado).
// Solo fichadas válidas, ordenadas por hora. Un turno sin salida dentro de HORAS_TURNO_ABIERTO queda abierto.
export function emparejarTurnos<T extends FichadaBase>(fichadas: T[]): { entrada: T; salida: T | null }[] {
  const turnos: { entrada: T; salida: T | null }[] = []
  let abierto: { entrada: T; salida: T | null } | null = null
  for (const f of fichadas) {
    if (!f.es_valida) continue
    if (f.tipo === "ENTRADA") {
      abierto = { entrada: f, salida: null }
      turnos.push(abierto)
    } else if (abierto && !abierto.salida) {
      const horas = (f.timestamp.getTime() - abierto.entrada.timestamp.getTime()) / 3_600_000
      if (horas <= HORAS_TURNO_ABIERTO) abierto.salida = f
      abierto = null
    }
  }
  return turnos
}

// Asignaciones que valen ese día (por vigencia), trabajando presencial ese día de la semana y sin franco
function asignacionesDelDia(asignaciones: AsignacionPlan[], fecha: string): { vigentes: AsignacionPlan[]; trabajan: AsignacionPlan[] } {
  const ini = inicioDiaARG(fecha), fin = finDiaARG(fecha)
  const dia = DIAS[new Date(fecha + "T12:00:00.000Z").getUTCDay()]
  const vigentes = asignaciones.filter((a) =>
    a.fecha_desde <= fin && (a.fecha_hasta === null || a.fecha_hasta >= ini) &&
    // Una jornada desactivada solo cuenta si la asignación ya estaba cerrada (historial)
    (a.jornada.activo || a.fecha_hasta !== null))
  const trabajan = vigentes.filter((a) => Boolean(a.jornada[`${dia}_presencial`]) && !a.dias_franco.includes(dia))
  return { vigentes, trabajan }
}

function horasDeJornada(j: JornadaPlan): number {
  let min = horaMin(j.hora_fin) - horaMin(j.hora_inicio)
  if (min <= 0) min += 24 * 60   // turno nocturno
  return min / 60
}

export function planDelDia(asignaciones: AsignacionPlan[], puntoId: string, fecha: string): { plan: PlanErp; horasPlan: number } {
  const { vigentes, trabajan } = asignacionesDelDia(asignaciones, fecha)
  const aca = trabajan.filter((a) => a.jornada.punto_fichaje_id === puntoId)
  if (aca.length > 0) return { plan: "dentro", horasPlan: redondear2(aca.reduce((s, a) => s + horasDeJornada(a.jornada), 0)) }
  return { plan: vigentes.length > 0 ? "fuera" : "sin_plan", horasPlan: 0 }
}

/**
 * Arma lo que hay que mandar al ERP para una empresa en un rango de días ARG (inclusive).
 *   · turnos cerrados cuya entrada cae en el rango (y entradas anuladas → anulada: true)
 *   · "no fichó" de los días ya terminados: plan ese día en un servicio con código y sin entrada ahí.
 *     Si fichó o tiene una novedad que lo justifica, se manda la misma ref con anulada: true (limpia un aviso viejo).
 * Con colaboradorId arma solo los de esa persona (envío al cerrar un turno).
 */
export async function armarFichadasErp(opts: { empresaId: string; desde: string; hasta: string; colaboradorId?: string }): Promise<FichadaErp[]> {
  const { empresaId, desde, hasta, colaboradorId } = opts
  const puntos = await prisma.puntoFichaje.findMany({
    where: { empresa_id: empresaId, codigo_erp: { not: null } },
    select: { id: true, codigo_erp: true },
  })
  const codigoDe = new Map(puntos.filter((p) => p.codigo_erp?.trim()).map((p) => [p.id, p.codigo_erp!.trim()]))
  if (codigoDe.size === 0) return []

  const ahora = new Date()
  const iniRango = inicioDiaARG(desde)
  const finRango = finDiaARG(hasta)
  const finBusqueda = new Date(Math.min(ahora.getTime(), finRango.getTime() + HORAS_TURNO_ABIERTO * 3_600_000))

  const colaboradores = await prisma.colaborador.findMany({
    where: { empresa_id: empresaId, deleted_at: null, ...(colaboradorId ? { id: colaboradorId } : {}) },
    select: {
      id: true, identificacion: true, estado: true,
      jornadas: {
        where: { fecha_desde: { lte: finRango }, OR: [{ fecha_hasta: null }, { fecha_hasta: { gte: iniRango } }] },
        select: { fecha_desde: true, fecha_hasta: true, dias_franco: true, jornada: true },
      },
    },
  })
  const colabDe = new Map(colaboradores.map((c) => [c.id, c]))

  const fichadas = await prisma.fichada.findMany({
    where: {
      empresa_id: empresaId,
      timestamp: { gte: iniRango, lte: finBusqueda },
      ...(colaboradorId ? { colaborador_id: colaboradorId } : {}),
    },
    select: { id: true, colaborador_id: true, punto_fichaje_id: true, tipo: true, timestamp: true, es_valida: true },
    orderBy: { timestamp: "asc" },
  })

  const salida: FichadaErp[] = []
  const porColab = new Map<string, typeof fichadas>()
  for (const f of fichadas) {
    if (!porColab.has(f.colaborador_id)) porColab.set(f.colaborador_id, [])
    porColab.get(f.colaborador_id)!.push(f)
  }

  // 1) Turnos cerrados y entradas anuladas
  for (const [colabId, lista] of porColab) {
    const colab = colabDe.get(colabId)
    const dni = normalizarDni(colab?.identificacion)
    if (!colab || !dni) continue
    for (const { entrada, salida: sal } of emparejarTurnos(lista)) {
      const fecha = fechaARG(entrada.timestamp)
      if (!sal || fecha < desde || fecha > hasta) continue
      // Las fichadas cargadas a mano no guardan punto: se usa el de la salida o, si no, el único servicio planificado ese día
      const puntosPlan = [...new Set(asignacionesDelDia(colab.jornadas, fecha).trabajan.map((a) => a.jornada.punto_fichaje_id))]
      const puntoId = entrada.punto_fichaje_id ?? sal.punto_fichaje_id ?? (puntosPlan.length === 1 ? puntosPlan[0] : null)
      const servicio = puntoId ? codigoDe.get(puntoId) : undefined
      if (!puntoId || !servicio) continue
      const { plan, horasPlan } = planDelDia(colab.jornadas, puntoId, fecha)
      salida.push({
        ref: `turno_${entrada.id}`, dni, servicio, fecha,
        entrada: horaHHMM(entrada.timestamp), salida: horaHHMM(sal.timestamp),
        horas: redondear2(Math.max(0, sal.timestamp.getTime() - entrada.timestamp.getTime()) / 3_600_000),
        horasPlan, plan, anulada: false,
      })
    }
    for (const f of lista) {
      if (f.es_valida || f.tipo !== "ENTRADA" || !f.punto_fichaje_id) continue
      const servicio = codigoDe.get(f.punto_fichaje_id)
      const fecha = fechaARG(f.timestamp)
      if (!servicio || fecha < desde || fecha > hasta) continue
      salida.push({ ref: `turno_${f.id}`, dni, servicio, fecha, horas: 0, anulada: true })
    }
  }

  // 2) "No fichó" de los días ya terminados
  const hoy = hoyARG()
  const novedades = await prisma.novedad.findMany({
    where: {
      empresa_id: empresaId,
      fecha: { gte: new Date(desde + "T00:00:00.000Z"), lte: new Date(hasta + "T23:59:59.999Z") },
      ...(colaboradorId ? { colaborador_id: colaboradorId } : {}),
    },
    select: { colaborador_id: true, fecha: true, tipo: true },
  })
  const justificado = new Set(novedades.filter((n) => !NOVEDADES_QUE_NO_JUSTIFICAN.has(n.tipo))
    .map((n) => `${n.colaborador_id}|${n.fecha.toISOString().slice(0, 10)}`))
  const entradasValidas = new Set(fichadas.filter((f) => f.es_valida && f.tipo === "ENTRADA")
    .map((f) => `${f.colaborador_id}|${f.punto_fichaje_id}|${fechaARG(f.timestamp)}`))

  for (let fecha = desde; fecha <= hasta && fecha < hoy; fecha = sumarDias(fecha, 1)) {
    for (const colab of colaboradores) {
      const dni = normalizarDni(colab.identificacion)
      if (!dni || colab.estado !== "ACTIVO") continue
      const { trabajan } = asignacionesDelDia(colab.jornadas, fecha)
      const puntosPlan = new Set(trabajan.map((a) => a.jornada.punto_fichaje_id).filter((p) => codigoDe.has(p)))
      for (const puntoId of puntosPlan) {
        const servicio = codigoDe.get(puntoId)!
        const { horasPlan } = planDelDia(colab.jornadas, puntoId, fecha)
        const ref = `noficho_${dni}_${servicio}_${fecha}`
        // Una entrada manual (sin punto) cuenta para cualquier servicio de ese día
        const fichoAca = entradasValidas.has(`${colab.id}|${puntoId}|${fecha}`) || entradasValidas.has(`${colab.id}|null|${fecha}`)
        const noFicho = !fichoAca && !justificado.has(`${colab.id}|${fecha}`)
        salida.push(noFicho
          ? { ref, dni, servicio, fecha, horas: 0, horasPlan, plan: "no_ficho", anulada: false }
          : { ref, dni, servicio, fecha, horas: 0, horasPlan, plan: "no_ficho", anulada: true })
      }
    }
  }
  return salida
}

async function postErp(lote: FichadaErp[], secret: string): Promise<Response> {
  return fetch(ERP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-fichar-secret": secret },
    body: JSON.stringify({ fichadas: lote }),
    signal: AbortSignal.timeout(30_000),
  })
}

interface RespuestaErp {
  guardadas?: number
  rechazadas?: { i: number; ref: string; error: string }[]
  serviciosDesconocidos?: string[]
}

/** Manda al ERP en lotes de 3000. Reintenta una vez ante error de red o 5xx (lo demás lo cubre el respaldo de la noche). */
export async function enviarAlErp(fichadas: FichadaErp[]): Promise<ResultadoEnvioErp> {
  const res: ResultadoEnvioErp = { enviadas: 0, guardadas: 0, rechazadas: 0, serviciosDesconocidos: [] }
  const secret = process.env.FICHAR_ERP_SECRET
  if (!secret) { res.error = "Falta FICHAR_ERP_SECRET"; return res }
  if (fichadas.length === 0) return res

  for (let i = 0; i < fichadas.length; i += MAX_POR_ENVIO) {
    const lote = fichadas.slice(i, i + MAX_POR_ENVIO)
    let r: Response | null = null
    for (let intento = 0; intento < 2; intento++) {
      try {
        r = await postErp(lote, secret)
        if (r.status < 500) break
      } catch (e) {
        r = null
        if (intento === 1) { res.error = `Error de red: ${e instanceof Error ? e.message : String(e)}`; return res }
      }
      await new Promise((ok) => setTimeout(ok, 2000))
    }
    if (!r) return res
    res.enviadas += lote.length
    const cuerpo = (await r.json().catch(() => ({}))) as RespuestaErp
    if (!r.ok && r.status !== 422) { res.error = `ERP respondió ${r.status}`; return res }
    res.guardadas += cuerpo.guardadas ?? 0
    res.rechazadas += cuerpo.rechazadas?.length ?? 0
    for (const s of cuerpo.serviciosDesconocidos ?? []) if (!res.serviciosDesconocidos.includes(s)) res.serviciosDesconocidos.push(s)
    if (cuerpo.rechazadas?.length) console.error("[erp-horas] rechazadas por el ERP:", JSON.stringify(cuerpo.rechazadas.slice(0, 50)))
  }
  if (res.serviciosDesconocidos.length) console.error("[erp-horas] códigos ERP que el ERP no conoce:", res.serviciosDesconocidos.join(", "))
  return res
}

/**
 * Envío al cerrar un turno o cargar una fichada: manda los turnos de esa persona del día de la fichada
 * y del anterior (turnos nocturnos). No tira errores: si falla, lo cubre el respaldo de la noche.
 */
export async function sincronizarErpColaborador(empresaId: string, colaboradorId: string, cuando: Date): Promise<void> {
  try {
    if (!process.env.FICHAR_ERP_SECRET) return
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { slug: true } })
    if (!empresaIntegraErp(empresa?.slug)) return
    const fecha = fechaARG(cuando)
    const items = await armarFichadasErp({ empresaId, colaboradorId, desde: sumarDias(fecha, -1), hasta: fecha })
    const r = await enviarAlErp(items)
    if (r.error) console.error("[erp-horas] envío al cerrar turno:", r.error)
  } catch (e) {
    console.error("[erp-horas] envío al cerrar turno falló:", e)
  }
}

/** Respaldo de la noche: los últimos `dias` días (hasta hoy) de la empresa Ohlimpia. */
export async function sincronizarErpRango(desde: string, hasta: string): Promise<ResultadoEnvioErp & { empresa?: string }> {
  const empresa = await prisma.empresa.findUnique({ where: { slug: ERP_EMPRESA_SLUG }, select: { id: true, slug: true } })
  if (!empresa) return { enviadas: 0, guardadas: 0, rechazadas: 0, serviciosDesconocidos: [], error: "No existe la empresa" }
  const items = await armarFichadasErp({ empresaId: empresa.id, desde, hasta })
  return { ...(await enviarAlErp(items)), empresa: empresa.slug }
}

export { sumarDias as sumarDiasErp }

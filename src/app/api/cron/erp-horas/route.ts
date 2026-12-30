import { NextResponse } from "next/server"
import { hoyARG } from "@/lib/utils"
import { sincronizarErpRango, sumarDiasErp } from "@/lib/erp-horas"

export const maxDuration = 120

// Vercel Cron — 06:30 UTC = 03:30 ARG. Respaldo: reenvía al ERP de Ohlimpia los últimos 7 días
// (turnos cerrados + "no fichó"). Reenviar no duplica: el ERP actualiza por ref.
// Prueba manual: GET /api/cron/erp-horas?desde=AAAA-MM-DD&hasta=AAAA-MM-DD con el mismo Bearer.
export async function GET(req: Request) {
  if (req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 })
  }
  const { searchParams } = new URL(req.url)
  const esFecha = (v: string | null): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v)
  const hoy = hoyARG()
  const hasta = esFecha(searchParams.get("hasta")) ? searchParams.get("hasta")! : hoy
  const desde = esFecha(searchParams.get("desde")) ? searchParams.get("desde")! : sumarDiasErp(hoy, -7)
  if (desde > hasta) return NextResponse.json({ error: "desde > hasta" }, { status: 400 })

  const r = await sincronizarErpRango(desde, hasta)
  if (r.error) console.error("[erp-horas] respaldo nocturno:", r.error)
  return NextResponse.json({ ok: !r.error, desde, hasta, ...r }, { status: r.error ? 502 : 200 })
}

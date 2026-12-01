import { revalidateTag } from "next/cache"
import { prisma } from "./prisma"

// Filtro "asignación activa": sin fecha de fin O fecha de fin en el futuro
export function jornadaActivaFiltro() {
  return {
    OR: [
      { fecha_hasta: null },
      { fecha_hasta: { gte: new Date() } },
    ],
  }
}

// Tags por empresa — se siguen invalidando al guardar desde el panel
export const tags = {
  colaboradores: (id: string) => `col-${id}`,
  jornadas: (id: string) => `jornadas-${id}`,
  puntos: (id: string) => `puntos-${id}`,
}

// Wrapper necesario porque Next.js 16 requiere segundo argumento en revalidateTag
export function invalidateTag(tag: string) {
  revalidateTag(tag, "default")
}

// Estas consultas van siempre directo a la base, sin unstable_cache:
// con el caché de datos de Vercel, Puntos QR siguió mostrando la lista vieja
// (sin un servicio recién creado) mucho después de los 60 s de revalidate.
// Son consultas chicas por empresa; preferimos datos frescos.

export function getColaboradoresActivos(empresaId: string) {
  return prisma.colaborador.findMany({
    where: { empresa_id: empresaId, deleted_at: null },
    include: {
      jornadas: {
        where: jornadaActivaFiltro(),
        include: { jornada: { include: { punto_fichaje: true } } },
        orderBy: { fecha_desde: "desc" },
        take: 1,
      },
    },
    orderBy: [{ apellido: "asc" }, { nombre: "asc" }],
  })
}

export function getJornadas(empresaId: string) {
  return prisma.jornada.findMany({
    where: { empresa_id: empresaId, activo: true },
    include: { punto_fichaje: true },
  })
}

export function getPuntos(empresaId: string) {
  return prisma.puntoFichaje.findMany({
    where: { empresa_id: empresaId, activo: true },
    include: {
      jornadas: {
        where: { activo: true },
        include: {
          colaboradores: {
            where: jornadaActivaFiltro(),
            include: { colaborador: { select: { id: true, nombre: true, apellido: true } } },
            orderBy: { fecha_desde: "desc" },
          },
        },
      },
    },
    orderBy: { created_at: "asc" },
  })
}

export function getColaboradoresSoloActivos(empresaId: string) {
  return prisma.colaborador.findMany({
    where: { empresa_id: empresaId, deleted_at: null, estado: "ACTIVO" },
    orderBy: [{ apellido: "asc" }, { nombre: "asc" }],
  })
}

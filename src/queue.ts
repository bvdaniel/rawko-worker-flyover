import { supabase } from './supabase.js'
import type { FlyoverJob, OwnerData, RouteData } from './types.js'
import { computeFocusProfile } from './terrain-focus.js'
import { elevationCurvesByDistance } from './elevation.js'

/**
 * Trae los datos públicos del dueño de la ruta para el watermark
 * de atribución del video. Solo lo que se renderiza en pantalla —
 * no exponemos email/phone/etc.
 *
 * Devuelve null si no hay owner (caso borde: ruta huérfana, owner
 * borrado). El render skip-ea el watermark si owner es null.
 */
async function fetchOwner(userId: string | null): Promise<OwnerData | null> {
  if (!userId) return null
  const { data, error } = await supabase
    .from('users')
    .select('id, full_name, avatar_url, gender')
    .eq('id', userId)
    .maybeSingle()
  if (error) {
    console.error(`[queue] fetchOwner error for ${userId}`, error)
    return null
  }
  return (data as OwnerData | null) ?? null
}

/**
 * True si el error es de red/transporte a Supabase (no un error lógico
 * de la RPC). Estos hay que propagarlos para que main() haga backoff,
 * no tratarlos como "no hay jobs" (que es un estado normal e idle).
 */
function isNetworkError(e: unknown): boolean {
  const s = `${(e as any)?.message ?? ''} ${(e as any)?.details ?? ''} ${(e as any)?.code ?? ''}`.toLowerCase()
  return /econnreset|connect timeout|fetch failed|und_err|headers timeout|enotfound|econnrefused|network error|socket hang up/.test(s)
}

/**
 * Reclama un job pending con SKIP LOCKED. Devuelve null si no hay
 * trabajo. El job queda marcado como processing hasta que llamemos
 * a markDone() o markFailed().
 *
 * Si falla la red a Supabase, re-throw para que main() haga backoff en
 * lugar de loopear a 30s tratándolo como idle.
 */
export async function claimJob(): Promise<FlyoverJob | null> {
  try {
    const { data, error } = await supabase.rpc('claim_flyover_jobs', {
      batch_size: 1,
    })
    if (error) {
      if (isNetworkError(error)) throw error
      console.error('[queue] claim_flyover_jobs error', error)
      return null
    }
    const rows = data as FlyoverJob[] | null
    if (!rows || rows.length === 0) return null
    return rows[0]
  } catch (e) {
    if (isNetworkError(e)) throw e
    console.error('[queue] claim_flyover_jobs unexpected error', e)
    return null
  }
}

/**
 * Carga la data necesaria para renderear el video: geojson de la ruta,
 * waypoints (ordenados cronológicamente), metadata de la ruta/experience.
 * Soporta jobs tanto por experience_id como por route_id directo.
 */
export async function loadRouteData(job: FlyoverJob): Promise<RouteData | null> {
  const { experience_id, route_id } = job

  let route: any = null
  let title: string | null = null
  let date: string | null = null
  let location: string | null = null
  let activityFamily: string | null = null
  let ownerId: string | null = null

  if (route_id) {
    // Ruta standalone (grabación directa, sin experience).
    const { data: r, error: rErr } = await supabase
      .from('routes')
      .select(
        'id, source, title, location, recorded_at, route_geojson, route_distance_km, ' +
        'route_elevation_gain_m, duration_seconds, max_altitude_m, activity_family, owner_id',
      )
      .eq('id', route_id)
      .maybeSingle()
    if (rErr) {
      console.error(`[queue] loadRouteData route error for ${route_id}`, rErr)
      return null
    }
    if (!(r as any)?.route_geojson) {
      console.error(`[queue] loadRouteData: route ${route_id} not found or has no geojson`)
      return null
    }
    route = r
    title = (r as any).title
    location = (r as any).location
    date = (r as any).recorded_at
    activityFamily = (r as any).activity_family ?? null
    ownerId = (r as any).owner_id ?? null
  } else if (experience_id) {
    // Ruta vinculada a una experience (flujo existente).
    const { data: exp, error: expErr } = await supabase
      .from('experiences')
      .select('id, title, date, location, activity_family')
      .eq('id', experience_id)
      .maybeSingle()
    if (expErr) {
      console.error(`[queue] loadRouteData experiences error for ${experience_id}`, expErr)
      return null
    }
    if (!exp) {
      console.error(`[queue] loadRouteData: experience ${experience_id} not found`)
      return null
    }
    title = (exp as any).title
    date = (exp as any).date
    location = (exp as any).location
    ownerId = (exp as any).organizer_id ?? null

    const { data: routes, error: routesErr } = await supabase
      .from('routes')
      .select(
        'id, source, route_geojson, route_distance_km, route_elevation_gain_m, ' +
        'duration_seconds, max_altitude_m, activity_family, owner_id',
      )
      .eq('experience_id', experience_id)
    if (routesErr) {
      console.error(`[queue] loadRouteData routes error for ${experience_id}`, routesErr)
      return null
    }
    if (!routes || routes.length === 0) {
      console.error(`[queue] loadRouteData: no routes for experience ${experience_id}`)
      return null
    }
    route =
      (routes.find(r => (r as any).source === 'recorded') as any) ??
      (routes.find(r => (r as any).source === 'planned') as any)
    if (!route?.route_geojson) {
      console.error(
        `[queue] loadRouteData: no recorded/planned geojson for ${experience_id}, ` +
        `sources=${routes.map(r => (r as any).source).join(',')}`,
      )
      return null
    }
    activityFamily =
      (route as any).activity_family ?? (exp as any).activity_family ?? null
    // Preferir el owner_id de la ruta grabada (es el autor real del recorrido)
    // sobre el organizer_id de la experience (puede ser un guía distinto).
    if ((route as any).owner_id) ownerId = (route as any).owner_id
  } else {
    console.error(`[queue] loadRouteData: job ${job.id} has neither experience_id nor route_id`)
    return null
  }

  const { data: waypointRows } = await supabase
    .from('route_waypoints')
    .select('id, kind, lat, lon, altitude_m, title, photo_url, taken_at')
    .eq('route_id', route.id)
    .order('taken_at', { ascending: true })

  const owner = await fetchOwner(ownerId)

  // Perfil del relieve de interés (para apuntar la cámara al macizo).
  const geojsonCoords = (route.route_geojson as any)?.coordinates
  const focus_profile = Array.isArray(geojsonCoords)
    ? await computeFocusProfile(geojsonCoords as [number, number, number?][])
    : null

  // Curvas canónicas de D+/D− (remuestreo por distancia + mediana + cap +
  // histéresis). El browser las consume tal cual y no recalcula.
  const curves = Array.isArray(geojsonCoords)
    ? elevationCurvesByDistance(geojsonCoords as [number, number, number?][])
    : null
  if (curves) {
    const totalGain = Math.round(curves.gainCum[curves.gainCum.length - 1] ?? 0)
    const dbGain = route.route_elevation_gain_m
    // Cross-check: el D+ derivado del geojson debería coincidir con el
    // guardado en DB (mismo algoritmo). En rutas planned el D+ viene de la
    // fuente (no del geojson) → la divergencia es esperable, solo info.
    const source = (route as any).source
    if (dbGain != null && dbGain > 0) {
      const diff = Math.abs(totalGain - dbGain)
      if (diff > Math.max(50, dbGain * 0.1)) {
        const msg = `[queue] D+ geojson (${totalGain}) ≠ D+ DB (${dbGain}) para ${route.id}`
        if (source === 'planned') console.info(msg)
        else console.warn(msg)
      }
    }
  }

  return {
    route_id: route.id,
    experience_id: experience_id,
    title: title ?? 'Ruta sin título',
    date,
    location,
    geojson: route.route_geojson,
    distance_km: route.route_distance_km,
    elevation_gain_m: route.route_elevation_gain_m,
    elevation_curves: curves
      ? { gain_cum: curves.gainCum, loss_cum: curves.lossCum }
      : null,
    duration_seconds: route.duration_seconds,
    max_altitude_m: route.max_altitude_m,
    activity_family: activityFamily,
    source: route.source,
    emoji_override: flyoverCursorEmoji(activityFamily, owner?.gender ?? null),
    owner,
    focus_profile,
    waypoints: (waypointRows ?? []).map((w: any) => ({
      id: w.id,
      kind: w.kind,
      lat: Number(w.lat),
      lon: Number(w.lon),
      altitude_m: w.altitude_m,
      title: w.title,
      photo_url: w.photo_url,
      taken_at: w.taken_at,
    })),
  }
}

/**
 * Marca el job como done con la URL pública del MP4 + metricas.
 */
export async function markDone(
  jobId: string,
  outputUrl: string,
  framesCount: number,
  durationSeconds: number,
): Promise<void> {
  const { error } = await supabase.rpc('complete_flyover_job', {
    job_id: jobId,
    success: true,
    out_url: outputUrl,
    frames: framesCount,
    duration_sec: durationSeconds,
  })
  if (error) {
    console.error('[queue] complete (success) error', error)
  }
}

/**
 * Marca el job como failed. Si quedan retries, la RPC reagenda
 * automáticamente con backoff exponencial.
 */
export async function markFailed(jobId: string, errorMessage: string): Promise<void> {
  const { error } = await supabase.rpc('complete_flyover_job', {
    job_id: jobId,
    success: false,
    error_msg: errorMessage.slice(0, 500), // truncamos para no llenar la DB con stack traces
  })
  if (error) {
    console.error('[queue] complete (failed) error', error)
  }
}

/**
 * Devuelve un job ya reclamado (status='processing') a la cola con un
 * next_attempt_at futuro, SIN consumir reintentos. Para errores de
 * infraestructura (Chrome faltante, red caída): el job quedó en
 * processing al reclamarlo, pero nunca lo vamos a volver a reclamar
 * porque claim_flyover_jobs solo toma jobs pending. Sin esto, el job
 * quedaba colgado en processing para siempre.
 */
export async function rescheduleJob(jobId: string, delayMs: number): Promise<void> {
  const { error } = await supabase
    .from('flyover_jobs')
    .update({
      status: 'pending',
      next_attempt_at: new Date(Date.now() + delayMs).toISOString(),
      started_at: null,
      error_message: null,
    })
    .eq('id', jobId)
  if (error) {
    console.error('[queue] reschedule error', error)
  }
}

/**
 * Emoji del cursor guía del flyover. Sólo agua (kayak/remo) tiene variante
 * femenina en Unicode (🚣‍♀️); parapente es 🪂 (sin variante de género).
 * Para el resto, null → el front usa el default por familia (círculo ámbar).
 */
export function flyoverCursorEmoji(family: string | null, gender: string | null): string | null {
  if (family === 'agua' && gender === 'female') return '🚣‍♀️'
  return null
}

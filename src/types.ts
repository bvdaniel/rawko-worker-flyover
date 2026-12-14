// Tipos compartidos entre el worker y la página de animación.

export interface FlyoverJob {
  id: string
  experience_id: string | null
  route_id: string | null
  requested_by: string | null
  status: 'pending' | 'processing' | 'done' | 'failed'
  output_url: string | null
  error_message: string | null
  retries: number
  next_attempt_at: string
  started_at: string | null
  completed_at: string | null
  created_at: string
  updated_at: string
}

export interface OwnerData {
  id: string
  full_name: string | null
  avatar_url: string | null
  gender: string | null
}

export interface RouteData {
  route_id: string
  experience_id: string | null
  title: string
  date: string | null
  location: string | null
  // GeoJSON LineString — coords son [lon, lat, alt?]
  geojson: {
    type: string
    coordinates: Array<[number, number, number?]>
  }
  distance_km: number | null
  elevation_gain_m: number | null
  // Curvas acumuladas de D+/D− (m) alineadas con los índices del geojson.
  // Calculadas en el worker (src/elevation.ts, canónico) — el browser ya
  // no calcula el desnivel. Ausente solo si el geojson no tiene altitud.
  elevation_curves?: { gain_cum: number[]; loss_cum: number[] } | null
  duration_seconds: number | null
  max_altitude_m: number | null
  activity_family: string | null
  // 'planned' | 'recorded' — para distinguir duración estimada de medida.
  source: string | null
  // Emoji del cursor guía en el flyover (override por género del dueño).
  // Si null/undefined, el front usa el default por familia.
  emoji_override?: string | null
  waypoints: WaypointData[]
  // Dueño de la ruta (para watermark de atribución en redes sociales).
  // Si no hay avatar_url, el render skip-ea el watermark completamente.
  owner: OwnerData | null
  // Perfil del relieve de interés cercano al trail (para que la cámara
  // apunte al macizo en vez de solo al valle). Null si no hay relieve
  // relevante (rutas cortas/planas) → cámara default.
  focus_profile?: Array<{ km: number; bearing: number; dist_m: number; elev_m: number }> | null
}

export interface WaypointData {
  id: string
  kind: string
  lat: number
  lon: number
  altitude_m: number | null
  title: string | null
  photo_url: string | null
  taken_at: string | null
}

export interface RenderResult {
  success: boolean
  output_path?: string
  frames_count?: number
  duration_seconds?: number
  error?: string
}

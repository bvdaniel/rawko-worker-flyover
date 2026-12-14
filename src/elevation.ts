// ============================================================
// Desnivel canónico (D+ / D−) — espejo de rawko/lib/elevation-stats.ts.
//
// Fuente única de verdad del worker de flyover. El browser (animation.js)
// ya NO calcula el desnivel: recibe las curvas acumuladas desde acá.
//
// (1) Re-muestreo por DISTANCIA (paso 25 m): las muestras se toman
//     equiespaciadas en metros, no una por punto GPS. Sin esto, el
//     micro-ruido del altímetro se acumula muestra a muestra y el D+
//     se infla cuanto más densa es la grabación (una ruta de 21 km con
//     3932 muestras pasaba de 2772 m a 9297 m).
// (2) REPARACIÓN de glitches de altitud (espejo de rawko/lib/elevation-repair.ts):
//     el altímetro a veces se congela en un valor falso (típicamente la
//     altitud de partida) y se reconecta con rampas de pasos iguales. Esos
//     tramos se interpola; si no, inflan el D+ (una ruta pasaba de 2772 m
//     a ~1570 m reales).
// (3) Filtro de mediana (ventana 5) descarta spikes del altímetro GPS.
// (4) Cap por paso (100 m) ignora saltos físicamente imposibles.
// (5) Histéresis (3 m) evita doble-contar el ruido sin subcontar
//     subidas/bajadas suaves.
//
// IMPORTANTE: cualquier cambio al algoritmo canónico en el repo rawko
// (lib/elevation-stats.ts) debe replicarse acá + actualizar el test
// golden (src/elevation.test.ts).
// ============================================================

export const ELE_SMOOTH_WINDOW = 5
export const ELE_HYSTERESIS_M = 3
export const ELE_MAX_STEP_M = 100
export const ELE_DISTANCE_STEP_M = 25

const R_EARTH_M = 6_371_000

export type LonLatEle = [number, number, number?]

function haversineMeters(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180
  const dLon = ((b.lon - a.lon) * Math.PI) / 180
  const φ1 = (a.lat * Math.PI) / 180
  const φ2 = (b.lat * Math.PI) / 180
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(dLon / 2) ** 2
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(x)))
}

export function medianFilter(values: number[], window: number = ELE_SMOOTH_WINDOW): number[] {
  if (window <= 1 || values.length === 0) return values.slice()
  const half = Math.floor(window / 2)
  const out: number[] = []
  for (let i = 0; i < values.length; i++) {
    const lo = Math.max(0, i - half)
    const hi = Math.min(values.length - 1, i + half)
    const win = values.slice(lo, hi + 1).sort((a, b) => a - b)
    out.push(win[Math.floor(win.length / 2)])
  }
  return out
}

// ============================================================
// Reparación de glitches de altitud (espejo de rawko/lib/elevation-repair.ts).
// ============================================================

const FROZEN_RUN_MIN = 5
const FROZEN_EPS_M = 0.05
const RAMP_MIN_STEP_M = 30
const RAMP_EQUAL_TOL = 0.05
const RAMP_MIN_STEPS = 3
const GLITCH_MIN_DEV_M = 40

function markGlitches(coords: ReadonlyArray<LonLatEle>): boolean[] {
  const n = coords.length
  const ele = coords.map(c => (isFiniteEle(c[2]) ? c[2] : null))
  const susp = new Array<boolean>(n).fill(false)

  for (let i = 0; i < n; ) {
    let j = i
    while (j + 1 < n && ele[j + 1] != null && ele[i] != null && Math.abs(ele[j + 1]! - ele[i]!) < FROZEN_EPS_M) j++
    if (j - i + 1 >= FROZEN_RUN_MIN) for (let k = i; k <= j; k++) susp[k] = true
    i = j + 1
  }

  for (let i = 1; i + RAMP_MIN_STEPS - 1 < n; i++) {
    const d1 = ele[i] != null && ele[i - 1] != null ? ele[i]! - ele[i - 1]! : 0
    const d2 = ele[i + 1] != null && ele[i] != null ? ele[i + 1]! - ele[i]! : 0
    const d3 = ele[i + 2] != null && ele[i + 1] != null ? ele[i + 2]! - ele[i + 1]! : 0
    const a1 = Math.abs(d1), a2 = Math.abs(d2), a3 = Math.abs(d3)
    if (a1 > RAMP_MIN_STEP_M && a2 > RAMP_MIN_STEP_M && a3 > RAMP_MIN_STEP_M) {
      if (Math.abs(a1 - a2) < a1 * RAMP_EQUAL_TOL && Math.abs(a2 - a3) < a2 * RAMP_EQUAL_TOL) {
        susp[i - 1] = susp[i] = susp[i + 1] = susp[i + 2] = true
      }
    }
  }
  return susp
}

// Reemplaza las alturas de los tramos con glitch por la interpolación entre
// las muestras buenas circundantes. No altera lon/lat. Itera hasta converger
// (reparar un glitch puede exponer otro).
export function repairAltitudeGlitches(coords: ReadonlyArray<LonLatEle>): LonLatEle[] {
  const n = coords.length
  let cur = coords.map(c => [...c] as LonLatEle)
  if (n < 2) return cur

  let pass = 0
  do {
    const susp = markGlitches(cur)
    const dist: number[] = [0]
    for (let i = 1; i < n; i++) {
      dist.push(dist[i - 1] + haversineMeters(
        { lat: cur[i - 1][1], lon: cur[i - 1][0] },
        { lat: cur[i][1], lon: cur[i][0] },
      ))
    }
    let changedThisPass = 0

    let i = 0
    while (i < n) {
      if (!susp[i]) { i++; continue }
      let j = i
      while (j + 1 < n && susp[j + 1]) j++
      const lo = i - 1
      const hi = Math.min(n - 1, j + 1)
      if (lo >= 0 && hi < n && hi > lo && dist[hi] > dist[lo]) {
        const eLo = cur[lo][2]
        const eHi = cur[hi][2]
        if (isFiniteEle(eLo) && isFiniteEle(eHi)) {
          let maxDev = 0
          for (let k = lo + 1; k < hi; k++) {
            const t = (dist[k] - dist[lo]) / (dist[hi] - dist[lo])
            const v = eLo + (eHi - eLo) * t
            if (isFiniteEle(cur[k][2])) maxDev = Math.max(maxDev, Math.abs(cur[k][2]! - v))
          }
          if (maxDev > GLITCH_MIN_DEV_M) {
            for (let k = lo + 1; k < hi; k++) {
              const t = (dist[k] - dist[lo]) / (dist[hi] - dist[lo])
              const rv = Math.round((eLo + (eHi - eLo) * t) * 10) / 10
              if (cur[k][2] == null || Math.abs((cur[k][2] as number) - rv) > 0.05) {
                cur[k][2] = rv
                changedThisPass++
              }
            }
          }
        }
      }
      i = j + 1
    }
    pass++
    if (changedThisPass === 0) break
  } while (pass < 4)

  return cur
}

function isFiniteEle(e: number | null | undefined): e is number {
  return typeof e === 'number' && Number.isFinite(e)
}

export interface ElevationTotals {
  gain: number
  loss: number
}

interface Anchor {
  idx: number
  ele: number
}

// Núcleo compartido: mediana + cap por paso + histéresis sobre una serie
// densa de elevaciones ya filtrada de nulls.
function totalsFromDense(dense: number[]): ElevationTotals {
  if (dense.length < 2) return { gain: 0, loss: 0 }
  const s = dense.length >= ELE_SMOOTH_WINDOW ? medianFilter(dense, ELE_SMOOTH_WINDOW) : dense
  let gain = 0
  let loss = 0
  let ref = s[0]
  for (let i = 1; i < s.length; i++) {
    const e = s[i]
    // Salto imposible respecto al punto anterior → glitch, no mover ref ni
    // contar (bridgea el glitch: al volver, ref sigue en el valor pre-glitch).
    if (Math.abs(e - s[i - 1]) > ELE_MAX_STEP_M) continue
    if (e > ref) {
      gain += e - ref
      ref = e
    } else if (ref - e >= ELE_HYSTERESIS_M) {
      loss += ref - e
      ref = e
    }
  }
  return { gain, loss }
}

// Totales canónicos de desnivel sobre coordenadas, re-muestreando la
// altitud por DISTANCIA (paso `stepM`, default 25 m). El re-muestreo es
// por DECIMACIÓN (se conserva el punto real que cruza cada marca, no se
// interpola) para no re-introducir ruido entre muestras.
export function elevationTotalsByDistance(
  coords: ReadonlyArray<LonLatEle>,
  stepM: number = ELE_DISTANCE_STEP_M,
): ElevationTotals {
  const c = repairAltitudeGlitches(coords)
  if (c.length < 2) return { gain: 0, loss: 0 }
  const picked: number[] = []
  let acc = 0
  let emitted = false
  for (let i = 0; i < c.length; i++) {
    if (i > 0) {
      acc += haversineMeters(
        { lon: c[i - 1][0], lat: c[i - 1][1] },
        { lon: c[i][0], lat: c[i][1] },
      )
    }
    if (!emitted || acc >= stepM || i === c.length - 1) {
      const e = c[i][2]
      if (isFiniteEle(e)) picked.push(e)
      acc = 0
      emitted = true
    }
  }
  return totalsFromDense(picked)
}

// Curvas acumuladas (D+/D− hasta cada punto) alineadas con los índices
// del geojson. Mismo algoritmo canónico, proyectado de vuelta a los
// índices originales (cada índice arrastra el valor del último ancla ≤ i).
export function elevationCurvesByDistance(
  coords: ReadonlyArray<LonLatEle>,
  stepM: number = ELE_DISTANCE_STEP_M,
): { gainCum: number[]; lossCum: number[] } {
  const c = repairAltitudeGlitches(coords)
  const n = c.length
  const gainCum = new Array(n).fill(0)
  const lossCum = new Array(n).fill(0)

  const anchors: Anchor[] = []
  let acc = 0
  let emitted = false
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      acc += haversineMeters(
        { lon: c[i - 1][0], lat: c[i - 1][1] },
        { lon: c[i][0], lat: c[i][1] },
      )
    }
    if (!emitted || acc >= stepM || i === n - 1) {
      const e = c[i][2]
      if (isFiniteEle(e)) anchors.push({ idx: i, ele: e })
      acc = 0
      emitted = true
    }
  }

  const at = new Map<number, { g: number; l: number }>()
  if (anchors.length >= 2) {
    const dense = anchors.map(a => a.ele)
    const s = dense.length >= ELE_SMOOTH_WINDOW ? medianFilter(dense, ELE_SMOOTH_WINDOW) : dense
    let g = 0
    let l = 0
    let ref = s[0]
    at.set(anchors[0].idx, { g: 0, l: 0 })
    for (let j = 1; j < s.length; j++) {
      const e = s[j]
      if (Math.abs(e - s[j - 1]) > ELE_MAX_STEP_M) {
        at.set(anchors[j].idx, { g, l })
        continue
      }
      if (e > ref) {
        g += e - ref
        ref = e
      } else if (ref - e >= ELE_HYSTERESIS_M) {
        l += ref - e
        ref = e
      }
      at.set(anchors[j].idx, { g, l })
    }
  }

  let lg = 0
  let ll = 0
  for (let i = 0; i < n; i++) {
    const v = at.get(i)
    if (v) {
      lg = v.g
      ll = v.l
    }
    gainCum[i] = lg
    lossCum[i] = ll
  }

  return { gainCum, lossCum }
}

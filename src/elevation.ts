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
// (2) Filtro de mediana (ventana 5) descarta spikes del altímetro GPS.
// (3) Cap por paso (100 m) ignora saltos físicamente imposibles.
// (4) Histéresis (3 m) evita doble-contar el ruido sin subcontar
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
  if (coords.length < 2) return { gain: 0, loss: 0 }
  const picked: number[] = []
  let acc = 0
  let emitted = false
  for (let i = 0; i < coords.length; i++) {
    if (i > 0) {
      acc += haversineMeters(
        { lon: coords[i - 1][0], lat: coords[i - 1][1] },
        { lon: coords[i][0], lat: coords[i][1] },
      )
    }
    if (!emitted || acc >= stepM || i === coords.length - 1) {
      const e = coords[i][2]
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
  const n = coords.length
  const gainCum = new Array(n).fill(0)
  const lossCum = new Array(n).fill(0)

  const anchors: Anchor[] = []
  let acc = 0
  let emitted = false
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      acc += haversineMeters(
        { lon: coords[i - 1][0], lat: coords[i - 1][1] },
        { lon: coords[i][0], lat: coords[i][1] },
      )
    }
    if (!emitted || acc >= stepM || i === n - 1) {
      const e = coords[i][2]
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

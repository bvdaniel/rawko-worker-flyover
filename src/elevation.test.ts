// Test golden del desnivel canónico (src/elevation.ts).
//
// Los valores esperados del fixture real provienen del algoritmo canónico
// del repo rawko (lib/elevation-stats.ts + lib/elevation-repair.ts) aplicado
// sobre la misma ruta:
//   "Cerro las chivas, puerto sanchez" (f2f4cc3a-c641-433b-a87c-1cf8a70a381f)
//   → D+ 1573 m, D− 1276 m (tras reparar los glitches de altitud).
// Si el algoritmo canónico cambia en rawko, estos números cambian y este
// test falla → obliga a re-sincronizar el worker.
//
// Correr: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  elevationTotalsByDistance,
  elevationCurvesByDistance,
} from './elevation.js'

type LonLatEle = [number, number, number?]

interface Fixture {
  route_id: string
  title: string
  expected: { gain_m: number; loss_m: number }
  coordinates: LonLatEle[]
}

const fixture: Fixture = JSON.parse(
  readFileSync(new URL('./fixtures/cerro-las-chivas.json', import.meta.url), 'utf8'),
)

// Traza recta hacia el este (lat 0 → 1° = 111320 m) con altitud lineal.
// Espejo de rawko/lib/elevation-stats.test.ts (mismos golden values).
function climbTrack(n: number, totalM: number, climbM: number, wiggle = 0): LonLatEle[] {
  const coords: LonLatEle[] = []
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1)
    const lon = (f * totalM) / 111320
    const ele = f * climbM + (wiggle ? Math.sin(i * 0.9) * wiggle : 0)
    coords.push([lon, 0, ele])
  }
  return coords
}

test('subida monótona → D+ ≈ el desnivel total, D− ≈ 0', () => {
  const { gain, loss } = elevationTotalsByDistance(climbTrack(200, 2000, 100))
  assert.ok(gain > 90 && gain < 110, `gain=${gain}`)
  assert.ok(loss < 10, `loss=${loss}`)
})

test('el micro-ruido del altímetro (±3 m) no infla el D+', () => {
  const { gain } = elevationTotalsByDistance(climbTrack(400, 4000, 100, 3))
  assert.ok(gain < 140, `gain=${gain}`)
})

test('es independiente de la tasa de muestreo (denso vs espaciado)', () => {
  const a = elevationTotalsByDistance(climbTrack(400, 2000, 100)).gain
  const b = elevationTotalsByDistance(climbTrack(40, 2000, 100)).gain
  assert.ok(Math.abs(a - b) < 15, `a=${a} b=${b}`)
})

test('fixture real: D+/D− canónicos (1573 / 1276, tras reparar glitches)', () => {
  const { gain, loss } = elevationTotalsByDistance(fixture.coordinates)
  assert.equal(Math.round(gain), fixture.expected.gain_m)
  assert.equal(Math.round(loss), fixture.expected.loss_m)
})

test('fixture real: la curva por índice termina en el mismo total', () => {
  const { gainCum, lossCum } = elevationCurvesByDistance(fixture.coordinates)
  assert.equal(gainCum.length, fixture.coordinates.length)
  assert.equal(lossCum.length, fixture.coordinates.length)
  assert.equal(Math.round(gainCum[gainCum.length - 1]), fixture.expected.gain_m)
  assert.equal(Math.round(lossCum[lossCum.length - 1]), fixture.expected.loss_m)
})

test('fixture real: la curva es monótona no decreciente', () => {
  const { gainCum, lossCum } = elevationCurvesByDistance(fixture.coordinates)
  for (let i = 1; i < gainCum.length; i++) {
    assert.ok(gainCum[i] >= gainCum[i - 1], `gainCum no monotono en ${i}`)
    assert.ok(lossCum[i] >= lossCum[i - 1], `lossCum no monotono en ${i}`)
  }
})

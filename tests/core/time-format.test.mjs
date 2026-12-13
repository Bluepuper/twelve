import assert from 'node:assert/strict'
import test from 'node:test'
import { formatTimestamp, utcOffsetLabel } from '../../dist/chart.js'
import { ChartTime } from '../../dist/browser/time.js'

test('offsets affect presentation only and keep the same instant in ISO titles', () => {
  const t = Date.parse('2025-12-31T20:01:02.345Z')
  const dubai = new ChartTime(240)
  const west = new ChartTime(-210)
  assert.equal(formatTimestamp(t), '2025-12-31 · 20:01:02 UTC')
  assert.equal(formatTimestamp(t, 240), '2026-01-01 · 00:01:02 UTC+04:00')
  assert.equal(west.clock(t, true, true), '16:31:02.345')
  assert.equal(dubai.iso(t), '2026-01-01T00:01:02.345+04:00')
  assert.equal(west.iso(t), '2025-12-31T16:31:02.345-03:30')
  for (const zone of [dubai, west, new ChartTime()]) assert.equal(Date.parse(zone.iso(t)), t)
})

test('display dates and half-open frontier comparisons roll over at fractional midnight', () => {
  const zone = new ChartTime(345)
  const midnight = Date.parse('2024-02-29T18:15:00Z')
  const start = midnight - 60_000
  assert.equal(zone.dayLabel(start), '29 Feb')
  assert.equal(zone.dayLabel(midnight), '1 Mar')
  assert.equal(zone.earlierDay(start, midnight), false)
  assert.equal(zone.earlierDay(start, midnight + 1), true)
  assert.equal(zone.interval(start, midnight), '2024-02-29 23:59–2024-03-01 00:00 UTC+05:45')
  assert.equal(zone.interval(start, start + 1000, midnight), '23:59:00–23:59:01 UTC+05:45')
  assert.equal(zone.interval(start, start + 1000, midnight + 1), '29 Feb 23:59:00–23:59:01 UTC+05:45')
  assert.equal(new ChartTime().interval(start, midnight), '18:14–18:15 UTC')
})

test('local resolves to the current offset, with UTC as the fallback for invalid choices', () => {
  assert.equal(utcOffsetLabel('local'), utcOffsetLabel(-new Date().getTimezoneOffset()))
  assert.equal(utcOffsetLabel(525), 'UTC+08:45')
  assert.equal(utcOffsetLabel(-30), 'UTC-00:30')
  for (const value of [-721, 841, 1.5, Infinity, NaN, '240', null]) {
    assert.equal(utcOffsetLabel(value), 'UTC')
    assert.equal(formatTimestamp(0, value), '1970-01-01 · 00:00:00 UTC')
  }
})

test('negative instants and both Date boundaries remain representable after a shift', () => {
  assert.equal(formatTimestamp(0, -210), '1969-12-31 · 20:30:00 UTC-03:30')
  assert.equal(formatTimestamp(-8.64e15, -720), '-271821-04-19 · 12:00:00 UTC-12:00')
  assert.equal(formatTimestamp(8.64e15, 840), '+275760-09-13 · 14:00:00 UTC+14:00')
})

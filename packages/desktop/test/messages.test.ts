// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { splashHtml, splashUrl } from '#messages'
import { FRAME } from '#theme-bg'

describe('splashHtml', () => {
  it('is the empty frame a server\'s page opens on, in its colors', () => {
    const html = splashHtml()
    for (const [light, dark] of Object.values(FRAME)) expect(html).toContain(`light-dark(${light}, ${dark})`)
    const page = new DOMParser().parseFromString(html, 'text/html')
    expect(page.body.textContent?.trim()).toBe('Connecting…')
  })
})

describe('splashUrl', () => {
  it('produces a data: URL wrapping the html', () => {
    const url = splashUrl()
    expect(url.startsWith('data:text/html;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(url.slice(url.indexOf(',') + 1))).toBe(splashHtml())
  })
})

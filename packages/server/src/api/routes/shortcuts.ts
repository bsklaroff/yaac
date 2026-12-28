import { Hono } from 'hono'
import { zv } from '#routes/validator'
import { personOnly, type IdentityEnv } from '#api/http/web-auth'
import { z } from 'zod'
import { clearShortcutOverrides, setShortcutOverride } from '#db'
import { personId } from '#domain/access'

/** The wire's `Chord`. */
const chordSchema = z.object({
  code: z.string().min(1),
  alt: z.boolean(),
  ctrl: z.boolean(),
  meta: z.boolean(),
  shift: z.boolean(),
})

/** The caller's shortcut rebinds, which `GET /whoami` answers with. */
export const shortcutsApp = new Hono<IdentityEnv>()
  .use(personOnly)
  .post(
    '/set',
    zv('json', z.object({ id: z.string().min(1), chord: chordSchema })),
    async (c) => {
      const { id, chord } = c.req.valid('json')
      await setShortcutOverride(personId(c.get('principal')), id, chord)
      return c.json({ ok: true })
    },
  )
  .post('/reset', async (c) => {
    await clearShortcutOverrides(personId(c.get('principal')))
    return c.json({ ok: true })
  })

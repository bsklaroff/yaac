import { useState, type FormEvent, type JSX } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '#lib/api'
import { CheckIcon, CopyIcon } from '#lib/icons'
import { relativeAge } from '#lib/time'
import type { ProjectWebhookResponse, ProjectWebhookSet, WebhookDelivery } from '@yaac/shared/types'
import { YButton, YConfirm, YInput, YSettingRow } from '#ui'

const webhook = api.project[':projectId'].webhook

/**
 * A project's webhook (docs/plans/webhooks.md): the URL the server posts
 * its chat agents' signed events to, and how the last delivery went. Only
 * the owner sets it or rotates its secret; an admin looking at a
 * teammate's project may see and remove it (`readOnly` then marks the
 * teammate's view). The secret is answered only by the call that made it,
 * so it is shown here once and lost when the page is left.
 */
export function ProjectWebhook({ projectId, readOnly }: { projectId: string; readOnly: boolean }): JSX.Element {
  const queryClient = useQueryClient()
  const queryKey = ['project-webhook', projectId]
  const { data, error: loadError } = useQuery({
    queryKey,
    queryFn: () => webhook.$get({ param: { projectId } }),
    staleTime: 0,
  })
  const current = data?.webhook ?? null
  const [draft, setDraft] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<'rotate' | 'remove' | null>(null)
  const url = draft ?? current?.url ?? ''

  // Each action gets its own mutation, so one's error shows only where that
  // action was taken. A failure refetches, since it often means the webhook
  // changed elsewhere. The answers carry the secret, so none is kept cached.
  const refetch = (): Promise<void> => queryClient.invalidateQueries({ queryKey })
  const put = (change: { url?: string; rotateSecret?: boolean }): Promise<ProjectWebhookSet> =>
    webhook.$put({ param: { projectId }, json: change })
  const answered = (answer: ProjectWebhookSet): void => {
    queryClient.setQueryData<ProjectWebhookResponse>(queryKey, { webhook: answer.webhook })
    setConfirming(null)
    if (answer.secret !== undefined) setSecret(answer.secret)
  }
  const save = useMutation({
    mutationFn: put,
    onSuccess: (answer) => { answered(answer); setDraft(null) },
    onError: refetch,
    gcTime: 0,
  })
  const rotate = useMutation({ mutationFn: put, onSuccess: answered, onError: refetch, gcTime: 0 })
  const remove = useMutation({
    mutationFn: () => webhook.$delete({ param: { projectId } }),
    onSuccess: () => {
      queryClient.setQueryData<ProjectWebhookResponse>(queryKey, { webhook: null })
      setDraft(null)
      setSecret(null)
      setConfirming(null)
    },
    onError: refetch,
  })
  const busy = save.isPending || rotate.isPending || remove.isPending

  /** Clear every action's last error before another starts. */
  const resetAll = (): void => {
    save.reset()
    rotate.reset()
    remove.reset()
  }
  const ask = (action: 'rotate' | 'remove'): void => {
    resetAll()
    setConfirming(action)
  }
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    resetAll()
    save.mutate({ url: url.trim() })
  }

  return (
    <YSettingRow
      stacked
      label="Webhook"
      hint={'When a chat agent in this project ends a turn or hits an error, the server posts a signed JSON event '
        + 'to this URL. It must be https, or http to localhost. Terminal agents send nothing.'}
    >
      {current !== null && <dl className="mb-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-md">
        {readOnly && <>
          <dt className="text-subtle">URL</dt>
          <dd className="min-w-0 break-all font-mono text-text">{current.url}</dd>
        </>}
        <dt className="text-subtle">Last delivery</dt>
        <dd><DeliveryOutcome delivery={current.lastDelivery} /></dd>
      </dl>}

      {readOnly && data !== undefined && current === null && <p className="text-md text-subtle">None set.</p>}

      {!readOnly && <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
        <YInput
          value={url}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="https://example.com/yaac-events"
          aria-label="Webhook URL"
          disabled={data === undefined}
          className="min-w-64 flex-1 font-mono"
        />
        <YButton type="submit" size="sm" disabled={busy || data === undefined || url.trim() === '' || url.trim() === current?.url}>
          {current === null ? 'Set URL' : 'Save URL'}
        </YButton>
        {current !== null && (
          <YButton variant="secondary" size="sm" onClick={() => ask('rotate')} disabled={busy}>
            Rotate secret
          </YButton>
        )}
      </form>}

      {current !== null && (
        <YButton variant="danger" size="sm" className="mt-2" onClick={() => ask('remove')} disabled={busy}>
          Remove webhook
        </YButton>
      )}

      {secret !== null && <OnceSecret secret={secret} onDismiss={() => setSecret(null)} />}

      {(save.error ?? loadError) && (
        <p className="mt-2 text-md text-danger">{(save.error ?? loadError)?.message}</p>
      )}

      <YConfirm
        open={confirming === 'rotate'}
        onOpenChange={(open) => { if (!open) setConfirming(null) }}
        title="Rotate the signing secret?"
        description={'Events are signed with the new secret from now on, so a receiver still checking the old one '
          + 'rejects them until you give it the new one. Events not yet sent are dropped.'}
        confirmLabel="Rotate"
        busy={rotate.isPending}
        error={rotate.error?.message}
        onConfirm={() => rotate.mutate({ rotateSecret: true })}
      />
      <YConfirm
        open={confirming === 'remove'}
        onOpenChange={(open) => { if (!open) setConfirming(null) }}
        title="Remove this project's webhook?"
        description="No more events are sent, those not yet sent included. Setting a URL again makes a new secret."
        confirmLabel="Remove"
        busy={remove.isPending}
        error={remove.error?.message}
        onConfirm={() => remove.mutate()}
      />
    </YSettingRow>
  )
}

/** How the last delivery went: the receiver's status, or why none came. */
function DeliveryOutcome({ delivery }: { delivery: WebhookDelivery | null }): JSX.Element {
  if (delivery === null) return <span className="text-subtle">None since the server started</span>
  const age = relativeAge(new Date(delivery.at).toISOString())
  if ('error' in delivery) return <span className="text-danger">Failed: {delivery.error} · {age}</span>
  const ok = delivery.status >= 200 && delivery.status < 300
  return <span className={ok ? 'text-text' : 'text-danger'}>HTTP {delivery.status} · {age}</span>
}

/** A signing secret just made, which no later read answers. The button
 *  says Copied only once the clipboard took it, since this is the one
 *  value that cannot be fetched again. */
function OnceSecret({ secret, onDismiss }: { secret: string; onDismiss: () => void }): JSX.Element {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle')
  const write = (): void => {
    const done = navigator.clipboard?.writeText(secret) ?? Promise.reject(new Error('no clipboard'))
    done.then(() => setCopy('copied'), () => setCopy('failed'))
  }
  return (
    <div role="status" className="mt-3 rounded-md border border-line bg-sunken p-3">
      <p className="text-md font-medium text-text">Signing secret</p>
      <p className="mt-0.5 text-sm text-muted">
        Copy it now: it will not be shown again. A receiver checks each event&apos;s <code>X-Yaac-Signature</code> with it.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all break-all font-mono text-md text-text">{secret}</code>
        <YButton variant="secondary" size="sm" icon={copy === 'copied' ? CheckIcon : CopyIcon} onClick={write}>
          {copy === 'copied' ? 'Copied' : 'Copy'}
        </YButton>
        <YButton variant="ghost" size="sm" onClick={onDismiss}>Done</YButton>
      </div>
      {copy === 'failed' && (
        <p className="mt-2 text-sm text-danger">Could not copy it here. Select the secret and copy it yourself before you leave.</p>
      )}
    </div>
  )
}

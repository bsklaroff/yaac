import type { JSX } from 'react'
import { SettingsIcon } from '#lib/icons'
import { useUiStore } from '#lib/store'
import { YButton } from '#ui'

/** The mobile project screen's Settings row, which opens `SettingsDialog`. */
export function SettingsButton(): JSX.Element {
  const openSettings = useUiStore((s) => s.openSettings)
  return (
    <YButton
      variant="bare"
      onClick={() => openSettings()}
      title="Settings"
      className="flex w-full items-center gap-3 px-3 py-3 text-left text-base text-muted active:bg-selected"
    >
      <SettingsIcon size={18} aria-hidden />
      <span>Settings</span>
    </YButton>
  )
}

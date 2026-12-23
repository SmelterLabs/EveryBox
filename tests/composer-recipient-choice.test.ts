// @vitest-environment jsdom
import React, { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RecipientChipInput } from '../src/renderer/src/components/Composer'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement
let chips: string[] = []

const Field = (): React.ReactElement => {
  const [list, setList] = useState<string[]>([])
  const [input, setInput] = useState('')
  chips = list
  return React.createElement(RecipientChipInput, { label: 'To', chips: list, input, onChipsChange: setList, onInputChange: setInput })
}

beforeEach(async () => {
  vi.useFakeTimers()
  const contact = { email: 'jane@cornpany.com', name: 'Jane', sentCount: 0, receivedCount: 1, lastContactedAt: 1 }
  vi.stubGlobal('glassmail', { searchContacts: async () => [contact] })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root.render(React.createElement(Field)))
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const type = async (text: string): Promise<void> => {
  const input = host.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => vi.advanceTimersByTimeAsync(100))
  expect(host.querySelector('[role=listbox]')).not.toBeNull()
}
const press = (key: string): Promise<void> =>
  act(async () => void host.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))

it.each(['Enter', 'Tab'])('%s keeps a complete address as typed, whatever is suggested', async (key) => {
  await type('jane@company.com')
  await press(key)
  expect(chips).toEqual(['jane@company.com'])
})

it('takes the suggestion for part of a name, or when it was moved to', async () => {
  await type('jan')
  await press('Enter')
  expect(chips).toEqual(['jane@cornpany.com'])
})

it('takes the suggestion after an arrow key', async () => {
  await type('jane@company.com')
  await press('ArrowDown')
  await press('Enter')
  expect(chips).toEqual(['jane@cornpany.com'])
})

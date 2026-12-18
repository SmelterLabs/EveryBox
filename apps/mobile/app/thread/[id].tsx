import React from 'react'
import { useLocalSearchParams } from 'expo-router'
import { ThreadReaderView } from '../../src/components/ThreadReaderView'

/** The full-screen conversation reader. Tablet layouts show the same reader as a pane beside the list. */
export default function ThreadReaderScreen() {
  const { id, from } = useLocalSearchParams<{ id: string; from?: string }>()
  return <ThreadReaderView threadId={id} spansFolders={from === 'search' || from === 'brief'} />
}

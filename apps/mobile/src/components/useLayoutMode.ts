import { useWindowDimensions } from 'react-native'
import { layoutModeForWidth, type LayoutMode } from '../data/folderLogic'

/**
 * The pane layout for the window's current width. It follows rotation, split screen and foldables,
 * because it is read from the live window size rather than from the kind of device.
 */
export function useLayoutMode(): { mode: LayoutMode; width: number; height: number } {
  const { width, height } = useWindowDimensions()
  return { mode: layoutModeForWidth(width), width, height }
}

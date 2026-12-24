declare module 'tr46' {
  /** The domain in its ASCII form by the rules of UTS #46, or null when it is not a valid one. */
  export function toASCII(domain: string, options?: { checkBidi?: boolean; checkJoiners?: boolean }): string | null
}
